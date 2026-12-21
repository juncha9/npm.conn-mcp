import fs from "node:fs";
import { removeTempDirectory } from "../support/remove-temp-directory";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry, entryKind } from "@/modules/registration/registry";
import { findGlobalRuntime, findNpmGlobalInstall, installGlobalRuntime, standardLaunch, runtimePrefix, runtimeRoot, runtimeIsOlder, npmCli } from "@/modules/registration/runtime";
import type { GlobalRuntime } from "@/modules/registration/runtime";
import { prepareRuntime, runtimeMenu } from "@/modules/registration/runtime-menu";
// Runtime screens open from the conn-mcp menu, which draws them with the shared prompter.
import { Prompter } from "@/modules/registration/prompter";
import { createJsonFileTarget } from "@db/modules/manage/targets/json-file";

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "conn runtime ")); vi.stubEnv("CONN_MCP_HOME", directory); fs.writeFileSync(path.join(directory, "registry.json"), JSON.stringify({ version: 1, clients: [], connections: {} })); });
afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await removeTempDirectory(directory, "conn runtime ");
}, 15_000);
const legacy = () => ({ command: "cmd", args: ["/c", "npx", "-y", "conn-mcp-db@0.2.1"], env: { DB_HOST: "db.local", DB_PASSWORD: "test-secret", CUSTOM: "keep" } });
function fixture() {
    const root = path.join(directory, "node_modules");
    const folder = path.join(root, "conn-mcp");
    fs.mkdirSync(path.join(folder, "lib"), { recursive: true });
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "conn-mcp", version: "1.2.3", bin: { "conn-mcp": "lib/cli.js", "conn-mcp-db": "lib/db.js" } }));
    fs.writeFileSync(path.join(folder, "lib", "db.js"), "process.stdin.resume();");
    const targets = ["cursor", "claude-desktop"].map((id) => createJsonFileTarget({ id: id as "cursor" | "claude-desktop", label: id, filePath: path.join(directory, id + ".json") }));
    const runtime = findGlobalRuntime("db", root)!;
    const registry = new Registry(targets, path.join(directory, "registry.json"), { find: () => runtime, check: vi.fn(async () => ({ ok: true, server: "fixture", version: "1.2.3", tools: 1, exitCode: 0, stderr: [] })) });
    return { root, folder, runtime, targets, registry };
}
async function screen(lines: string[], run: (prompter: Prompter) => Promise<unknown>) {
    const input = new PassThrough(), output = new PassThrough();
    let text = ""; output.on("data", (chunk) => { text += chunk; });
    const prompter = new Prompter(input, output); input.end(lines.join("\n") + "\n");
    try { await run(prompter); } finally { prompter.close(); }
    return text;
}

describe("globally installed direct runtime", () => {
    it("discovers a validated global package and recognizes its saved path after removal", () => {
        const { root, folder, runtime } = fixture();
        expect(runtime.command).toBe(process.execPath);
        expect(runtime.args).toEqual([path.join(folder, "lib", "db.js")]);
        expect(entryKind({ ...runtime, env: {} })).toBe("db");
        // One package: a kind whose entry file is missing is not installed.
        expect(findGlobalRuntime("ssh", root)).toBeNull();
        expect(entryKind({ command: process.execPath, args: [path.join(root, "conn-mcp", "lib", "db.js")], env: {} })).toBe("db");
        fs.unlinkSync(runtime.args[0]);
        expect(findGlobalRuntime("db", root)).toBeNull();
        expect(entryKind({ ...runtime, env: {} })).toBe("db");
    });

    it("offers Update launch commands only when a grouped entry no longer starts the installed runtime", async () => {
        const { registry, targets, runtime } = fixture();
        fs.writeFileSync(registry.file, JSON.stringify({ version: 2, defaultMode: "catalog", clients: [], connections: {}, sessions: {} }));
        registry.register(["cursor", "claude-desktop"]);
        // Not a 0.3 launch, so no migration is pending and only the moved Node matters.
        registry.write("db", "first", { command: "conn-mcp-db", args: [], env: legacy().env });
        expect(targets[0].readEntries().connmcp_db.command).toBe(runtime.command);
        expect(await screen(["b"], (prompter) => runtimeMenu(prompter, registry))).not.toContain("Update launch commands");
        // Node moved: the saved connmcp_db entry still names the old executable.
        const moved = { ...runtime, command: path.join(directory, "new-node", "node.exe") };
        registry.runtimeOptions.find = () => moved;
        registry.runtimeOptions.check = vi.fn(async () => ({ ok: true, server: "fixture", version: "1.2.3", tools: 2, toolNames: ["first__db_query", "db_catalog_status"], exitCode: 0, stderr: [] }));
        const text = await screen(["relaunch", "y", "b"], (prompter) => runtimeMenu(prompter, registry));
        expect(text).toContain("Update launch commands  connmcp_db  out of date");
        expect(text).toContain("Update these entries? (Y/n)");
        expect(text).toContain("OK connmcp_db: fixture@1.2.3");
        expect(text).not.toContain("test-secret");
        for(const target of targets) expect(target.readEntries().connmcp_db).toMatchObject({ command: moved.command, args: [...runtime.args, "--catalog"] });
        expect(await screen(["b"], (prompter) => runtimeMenu(prompter, registry))).not.toContain("Update launch commands");
    });

    it("installs only when missing and never silently falls back to npx", async () => {
        fs.writeFileSync(path.join(directory, "other.json"), JSON.stringify({ version: 1, clients: [], connections: {} }));
        const { runtime, targets } = fixture();
        let installed: GlobalRuntime | null = null, calls = 0;
        const registry = new Registry(targets, path.join(directory, "other.json"), {
            find: () => installed,
            install: async () => { calls++; installed = runtime; },
        });
        registry.register(["cursor"]);
        await screen([], async (prompter) => {
            expect(await prepareRuntime(prompter, registry, "db")).toBe(true);
            expect(await prepareRuntime(prompter, registry, "db")).toBe(true);
        });
        expect(calls).toBe(1);
        const form = registry.target("db"); form.readEntries();
        form.writeEntry("new", legacy());
        expect(targets[0].readEntries().new.command).toBe(process.execPath);
        installed = null;
        expect(() => form.writeEntry("another", legacy())).toThrow(/Install the conn-mcp runtime first/);
        expect(targets[0].readEntries().another).toBeUndefined();
    });

    it("does not replace npm-linked development packages with published releases", async () => {
        const { targets, runtime } = fixture();
        const install = vi.fn();
        const registry = new Registry(targets, path.join(directory, "other.json"), { find: () => ({ ...runtime, linked: true }), install });
        await expect(registry.installRuntime()).rejects.toThrow(/linked development/);
        expect(install).not.toHaveBeenCalled();
    });

    it("does not rewrite extra flags or arbitrary node scripts as standard launches", () => {
        expect(standardLaunch({ ...legacy(), args: [...legacy().args, "--check"] }, "db")).toBe(false);
        expect(standardLaunch({ command: "node", args: ["conn-mcp-db"], env: {} }, "db")).toBe(false);
        expect(standardLaunch(legacy(), "db")).toBe(true);
    });

    it("invokes npm with a global latest install once, using an isolated fake npm CLI", async () => {
        const npm = path.join(directory, "npm-cli.js"), record = path.join(directory, "arguments.json");
        fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ type: "commonjs" }));
        fs.writeFileSync(npm, `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));`);
        vi.stubEnv("npm_execpath", npm);
        await installGlobalRuntime();
        expect(JSON.parse(fs.readFileSync(record, "utf8"))).toEqual(["install", "--global", "--prefix", path.join(directory, "runtime"), "--prefer-online", "--no-fund", "--no-audit", "conn-mcp@latest"]);
    });

    it("finds a linked dedicated runtime without npm and preserves Node's version-switching alias", () => {
        const { folder } = fixture();
        const alias = path.join(runtimeRoot(), "conn-mcp");
        fs.mkdirSync(path.dirname(alias), { recursive: true });
        fs.symlinkSync(folder, alias, process.platform === "win32" ? "junction" : "dir");
        const nodeAlias = path.join(directory, "node-switch", "node.exe");
        vi.stubGlobal("process", { ...process, execPath: nodeAlias, env: { CONN_MCP_HOME: directory, PATH: "" } });
        expect(runtimePrefix()).toBe(path.join(directory, "runtime"));
        expect(findGlobalRuntime("db")).toEqual({ command: nodeAlias, args: [path.join(alias, "lib", "db.js")], version: "1.2.3", linked: true, source: "managed", prefix: runtimePrefix() });
        expect(runtimeRoot(runtimePrefix(), "linux")).toBe(path.join(directory, "runtime", "lib", "node_modules"));
        expect(runtimeRoot(runtimePrefix(), "win32")).toBe(path.join(directory, "runtime", "node_modules"));
        // The old Node-version-specific path remains eligible for migration.
        expect(standardLaunch({ command: nodeAlias, args: [path.join(directory, "old-node", "node_modules", "conn-mcp", "lib", "db.js")], env: {} }, "db")).toBe(true);
        fs.unlinkSync(alias);
    });

    it.each([
        ["1.2.9", "1.2.10", true], ["1.9.0", "2.0.0", true], ["2.0.0", "1.9.9", false],
        ["1.0.0-rc.9", "1.0.0-rc.10", true], ["1.0.0-rc.1", "1.0.0", true],
        ["1.0.0", "1.0.0-rc.1", false], ["1.0.0+build.1", "1.0.0+build.2", false],
        ["linked", "1.0.0", false],
    ])("compares runtime %s with setup %s", (installed, version, older) => {
        expect(runtimeIsOlder(installed, version)).toBe(older);
    });

    it.each([true, false])("offers an older runtime update before continuing (accept=%s)", async (accept) => {
        const { targets, runtime } = fixture();
        let installed = { ...runtime, version: "0.1.0" };
        const install = vi.fn(async () => { installed = { ...runtime, version: "0.2.1" }; });
        const registry = new Registry(targets, path.join(directory, "versioned.json"), { find: () => installed, install });
        const text = await screen([accept ? "" : "n"], async (prompter) => {
            expect(await prepareRuntime(prompter, registry, "db", "0.2.1")).toBe(true);
        });
        expect(text).toContain("Installed runtime: 0.1.0. This setup: 0.2.1.");
        expect(install).toHaveBeenCalledTimes(accept ? 1 : 0);
    });

    it("skips version prompts for linked installs and hides Update in the runtime menu", async () => {
        const { targets, runtime } = fixture();
        const install = vi.fn();
        const registry = new Registry(targets, path.join(directory, "linked.json"), { find: () => ({ ...runtime, version: "0.0.1", linked: true }), install });
        const text = await screen(["b"], async (prompter) => {
            expect(await prepareRuntime(prompter, registry, "db", "0.2.1")).toBe(true);
            await runtimeMenu(prompter, registry);
        });
        expect(text).toContain("development link");
        expect(text).not.toContain("Check for updates");
        expect(text).not.toContain("Update");
        expect(install).not.toHaveBeenCalled();
    });

    it.each(["available", "removed", "missing"])("handles failed installation when the runtime is %s", async (state) => {
        const { targets, runtime } = fixture();
        let installed: GlobalRuntime | null = state === "missing" ? null : { ...runtime, version: "0.1.0" };
        const registry = new Registry(targets, path.join(directory, "failed-update.json"), {
            find: () => installed,
            install: async () => { if(state === "removed") installed = null; throw new Error("offline npm failure"); },
        });
        const text = await screen(["y"], async (prompter) => {
            expect(await prepareRuntime(prompter, registry, "db", "0.2.1")).toBe(state === "available");
        });
        expect(text).toContain("offline npm failure");
        if(state === "available") expect(text).toContain("Continuing with installed runtime 0.1.0");
        else expect(text).not.toContain("Continuing with installed runtime");
    });

    it("reports the last npm error lines without terminal control sequences", async () => {
        const npm = path.join(directory, "npm-cli.js");
        fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ type: "commonjs" }));
        fs.writeFileSync(npm, `process.stderr.write('discard-one\\ndiscard-two\\n3\\n4\\n5\\n6\\n\\x1b[31mEACCES permission denied\\x1b[0m\\n8\\n'); process.exit(1);`);
        vi.stubEnv("npm_execpath", npm);
        let error: unknown;
        try { await installGlobalRuntime(); } catch(value) { error = value; }
        expect(String(error)).toContain("EACCES permission denied");
        expect(String(error)).toContain("--prefix");
        expect(String(error)).not.toContain("discard");
        expect(String(error)).not.toContain("\x1b");
    });

    it("finds Unix prefix npm and skips non-JavaScript PATH shims", () => {
        const prefix = path.join(directory, "node-version");
        const bundled = path.join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
        fs.mkdirSync(path.dirname(bundled), { recursive: true }); fs.writeFileSync(bundled, "// npm");
        const shim = path.join(directory, "shim"), actual = path.join(directory, "actual");
        fs.mkdirSync(shim); fs.mkdirSync(actual);
        fs.writeFileSync(path.join(shim, "npm"), "#!/bin/sh\nexit 1");
        const realCli = path.join(actual, "npm-cli.js"); fs.writeFileSync(realCli, "// npm");
        vi.stubGlobal("process", { ...process, platform: "linux", execPath: path.join(prefix, "bin", "node"), env: { PATH: [shim, actual].join(path.delimiter) } });
        const realpath = fs.realpathSync.bind(fs);
        vi.spyOn(fs, "realpathSync").mockImplementation(((file: fs.PathLike) => String(file) === path.join(actual, "npm") ? realCli : realpath(file)) as typeof fs.realpathSync);
        expect(npmCli()).toBe(realpath(bundled));
        fs.unlinkSync(bundled);
        expect(npmCli()).toBe(realCli);
    });

    it("uses a global npm install directly as the runtime without a separate managed copy", () => {
        const prefix = path.join(directory, "global-npm");
        const pkgDir = path.join(prefix, "node_modules", "conn-mcp");
        fs.mkdirSync(path.join(pkgDir, "lib"), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "conn-mcp", version: "0.1.2" }));
        fs.writeFileSync(path.join(pkgDir, "lib", "cli.js"), "// cli");
        fs.writeFileSync(path.join(pkgDir, "lib", "db.js"), "// db");
        fs.writeFileSync(path.join(prefix, "connmcp.cmd"), "@echo off\n");

        const detected = findGlobalRuntime("db", undefined, path.join(pkgDir, "lib", "cli.js"));
        expect(detected).toMatchObject({
            version: "0.1.2",
            linked: false,
            source: "global",
            prefix: fs.realpathSync(prefix),
            args: [path.join(fs.realpathSync(pkgDir), "lib", "db.js")],
        });
        expect(standardLaunch({ command: detected!.command, args: detected!.args, env: {} }, "db")).toBe(true);

        // POSIX layout: <prefix>/lib/node_modules/conn-mcp + <prefix>/bin/conn-mcp
        const posixPrefix = path.join(directory, "usr-local");
        const posixPkg = path.join(posixPrefix, "lib", "node_modules", "conn-mcp");
        fs.mkdirSync(path.join(posixPkg, "lib"), { recursive: true });
        fs.mkdirSync(path.join(posixPrefix, "bin"), { recursive: true });
        fs.writeFileSync(path.join(posixPkg, "package.json"), JSON.stringify({ name: "conn-mcp", version: "0.1.2" }));
        fs.writeFileSync(path.join(posixPkg, "lib", "cli.js"), "// cli");
        fs.writeFileSync(path.join(posixPrefix, "bin", "conn-mcp"), "#!/bin/sh\n");
        expect(findNpmGlobalInstall(path.join(posixPkg, "lib", "cli.js"))).toEqual({
            directory: fs.realpathSync(posixPkg),
            prefix: fs.realpathSync(posixPrefix),
        });
    });

    it("rejects npx caches and local node_modules from global runtime detection", () => {
        const npxPrefix = path.join(directory, "_npx", "hash123");
        const npxPkg = path.join(npxPrefix, "node_modules", "conn-mcp");
        fs.mkdirSync(path.join(npxPkg, "lib"), { recursive: true });
        fs.writeFileSync(path.join(npxPkg, "lib", "cli.js"), "// cli");
        fs.writeFileSync(path.join(npxPrefix, "connmcp.cmd"), "@echo off\n");
        expect(findNpmGlobalInstall(path.join(npxPkg, "lib", "cli.js"))).toBeNull();

        const localProject = path.join(directory, "my-app");
        const localPkg = path.join(localProject, "node_modules", "conn-mcp");
        fs.mkdirSync(path.join(localPkg, "lib"), { recursive: true });
        fs.writeFileSync(path.join(localPkg, "lib", "cli.js"), "// cli");
        expect(findNpmGlobalInstall(path.join(localPkg, "lib", "cli.js"))).toBeNull();
    });

    it("shows global npm install details and updates that prefix in Runtime", async () => {
        const globalPrefix = path.join(directory, "global-npm");
        const npm = path.join(directory, "npm-cli.js");
        const log = path.join(directory, "npm-args.json");
        fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ type: "commonjs" }));
        fs.writeFileSync(npm, `require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));`);
        vi.stubEnv("npm_execpath", npm);

        await installGlobalRuntime({ source: "global", prefix: globalPrefix });
        const args = JSON.parse(fs.readFileSync(log, "utf8")) as string[];
        expect(args).toEqual(["install", "--global", "--prefix", globalPrefix, "--prefer-online", "--no-fund", "--no-audit", "conn-mcp@latest"]);

        const registry = new Registry([], path.join(directory, "global-screen.json"), {
            find: () => ({ command: process.execPath, args: [path.join(globalPrefix, "node_modules", "conn-mcp", "lib", "db.js")], version: "0.1.2", linked: false, source: "global", prefix: globalPrefix }),
        });
        const text = await screen(["b"], (prompter) => runtimeMenu(prompter, registry));
        expect(text).toContain("global npm install");
        expect(text).toContain(globalPrefix);
    });
});
