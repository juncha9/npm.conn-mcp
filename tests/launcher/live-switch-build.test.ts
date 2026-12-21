import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

/**
 * The version switch the way users get it: the built server runs from an installed package, and a
 * newer build is installed over it while the client keeps its session. The install sits under the
 * repository's ignored .tmp/ so the bundles resolve their dependencies from its node_modules.
 */
const repo = path.resolve(".");
const current = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version as string;
let base = "";
let client: Client | undefined;

afterEach(async () => {
    await client?.close().catch(() => {});
    client = undefined;
    if(path.dirname(base) === path.join(repo, ".tmp") && path.basename(base).startsWith("live-switch-")) fs.rmSync(base, { recursive: true, force: true });
});

/** Like npm install over a running server: lib and package.json replaced in place, version literals rewritten. */
function installBuild(install: string, version: string, breakTakeover = false) {
    fs.mkdirSync(path.join(install, "lib"), { recursive: true });
    for(const file of fs.readdirSync(path.join(repo, "lib")).filter(name => name.endsWith(".js"))) {
        let text = fs.readFileSync(path.join(repo, "lib", file), "utf8").split(`"${current}"`).join(`"${version}"`);
        if(breakTakeover && file === "db-takeover.js") text = `throw new Error("broken build");\n${text}`;
        fs.writeFileSync(path.join(install, "lib", file), text);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
    fs.writeFileSync(path.join(install, "package.json"), JSON.stringify({ ...manifest, version }));
}

describe("installed build switching in place", () => {
    it("answers every request across a switch, says so once, and skips a broken build", async () => {
        fs.mkdirSync(path.join(repo, ".tmp"), { recursive: true });
        base = fs.mkdtempSync(path.join(repo, ".tmp", "live-switch-"));
        const install = path.join(base, "node_modules", "conn-mcp");
        const home = path.join(base, "home");
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ version: 2, clients: [], connections: {
            alpha: { kind: "db", entry: { command: "node", args: [], env: { DB_DRIVER: "postgres", DB_HOST: "alpha.invalid", DB_NAME: "alpha", DB_USER: "fixture" } }, applied: {} } } }));
        installBuild(install, "1.0.0");

        let stderr = "";
        const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(install, "lib", "db.js"), "--catalog"],
            env: { ...process.env, CONN_MCP_HOME: home } as Record<string, string>, stderr: "pipe" });
        transport.stderr?.on("data", chunk => { stderr += chunk; });
        client = new Client({ name: "live-switch", version: "1.0.0" });
        let listChanged = 0;
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => { listChanged += 1; });
        await client.connect(transport);
        const pid = transport.pid;
        const status = () => client!.callTool({ name: "db_catalog_status" });
        const texts = (result: Awaited<ReturnType<typeof status>>) => (result.content as Array<{ text: string }>).map(item => item.text);

        installBuild(install, "2.0.0");
        const during = await Promise.all([status(), status(), status()]);
        expect(during.every(result => result.isError !== true)).toBe(true);
        expect(during.flatMap(texts).filter(text => text.startsWith("The conn-mcp DB server was updated from 1.0.0 to 2.0.0"))).toHaveLength(1);
        await expect.poll(() => listChanged).toBeGreaterThan(0);
        expect(texts(await status())).toHaveLength(1);
        expect(transport.pid).toBe(pid);
        expect(stderr).toContain("switched to the installed version");

        installBuild(install, "3.0.0", true);
        expect((await status()).isError).not.toBe(true);
        await expect.poll(() => stderr).toContain("version switch skipped");
        expect((await status()).isError).not.toBe(true);
    }, 60_000);
});
