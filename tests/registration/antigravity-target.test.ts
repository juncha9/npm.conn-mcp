import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listConfigTargets as listSharedTargets } from "@/modules/registration/targets";
import { createAntigravityTarget, toAntigravityAddArguments } from "@/modules/registration/targets/antigravity";
import { listConfigTargets as listDbTargets } from "@db/modules/manage/targets";
import { listConfigTargets as listSshTargets } from "@ssh/modules/manage/targets";
import { listConfigTargets as listWslTargets } from "@wsl/modules/manage/targets";
import { listConfigTargets as listS3Targets } from "@s3/modules/manage/targets";
import { Registry } from "@/modules/registration/registry";
import { registrationMenu } from "@/modules/registration/menu";
import { Prompter } from "@/modules/registration/prompter";
import type { McpServerEntry } from "@/modules/registration/types";
import { removeTempDirectory } from "../support/remove-temp-directory";

let directory: string;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "conn-mcp-antigravity-"));
    vi.spyOn(os, "homedir").mockReturnValue(directory);
    vi.stubEnv("CONN_MCP_HOME", directory);
    vi.stubEnv("PATH", "");
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTempDirectory(directory, "conn-mcp-antigravity-");
}, 15_000);

function createFakeAgyCli(baseDirectory: string): { executable: string; callsPath: string } {
    const binDir = path.join(baseDirectory, "fake-agy-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const callsPath = path.join(baseDirectory, "agy-calls.jsonl");
    const scriptPath = path.join(binDir, "fake-agy.mjs");
    fs.writeFileSync(scriptPath, `
import fs from "node:fs";
import path from "node:path";

const callsPath = ${JSON.stringify(callsPath)};
const args = process.argv.slice(2);
const home = process.platform === "win32" ? (process.env.USERPROFILE || process.env.HOME) : process.env.HOME;
fs.appendFileSync(callsPath, JSON.stringify({ args, home }) + "\\n");

if (process.env.FAKE_AGY_FAIL === "1") {
    process.stderr.write("simulated agy failure\\n");
    process.exit(2);
}

const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
const doc = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8") || "{}") : {};
doc.mcpServers = doc.mcpServers || {};

if (args[0] === "mcp" && args[1] === "add") {
    const env = {};
    let index = 2;
    while (index < args.length && args[index].startsWith("-")) {
        if (args[index] === "-t" || args[index] === "--type") { index += 2; continue; }
        if (args[index] === "-e" || args[index] === "--env") {
            const pair = args[index + 1];
            const eq = pair.indexOf("=");
            env[pair.slice(0, eq)] = pair.slice(eq + 1);
            index += 2;
            continue;
        }
        index += 1;
    }
    const name = args[index];
    const dashIndex = args.indexOf("--", index + 1);
    const command = args[dashIndex + 1];
    const commandArgs = args.slice(dashIndex + 2);
    const entry = { command, args: commandArgs, disabled: false };
    if (Object.keys(env).length > 0) entry.env = env;
    doc.mcpServers[name] = entry;
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(doc, null, 2) + "\\n");
    process.exit(0);
}

if (args[0] === "mcp" && args[1] === "remove") {
    const name = args[2];
    if (!Object.hasOwn(doc.mcpServers, name)) {
        process.stderr.write(\`Error: MCP server "\${name}" not found\\n\`);
        process.exit(1);
    }
    delete doc.mcpServers[name];
    fs.writeFileSync(configPath, JSON.stringify(doc, null, 2) + "\\n");
    process.exit(0);
}

process.exit(1);
`, "utf8");

    if(process.platform === "win32") {
        const cmdPath = path.join(binDir, "agy.cmd");
        fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
        return { executable: cmdPath, callsPath: callsPath };
    }

    const shPath = path.join(binDir, "agy");
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    return { executable: shPath, callsPath: callsPath };
}

describe("Antigravity target registration", () => {
    it.each([
        ["shared", listSharedTargets],
        ["db", listDbTargets],
        ["ssh", listSshTargets],
        ["wsl", listWslTargets],
        ["s3", listS3Targets],
    ])("exposes Antigravity at ~/.gemini/config/mcp_config.json in %s targets", (_scope, listTargets) => {
        const expectedPath = path.join(directory, ".gemini", "config", "mcp_config.json");
        const target = listTargets().find((item) => item.id === "antigravity");
        expect(target).toBeDefined();
        expect(target?.label).toBe("Antigravity");
        expect(target?.location).toBe(expectedPath);
        expect(target?.detected).toBe(false);
    });

    it("detects Antigravity from mcp_config.json, ~/.gemini/config directory, or agy on PATH", () => {
        const configDir = path.join(directory, ".gemini", "config");
        const configPath = path.join(configDir, "mcp_config.json");

        expect(listSharedTargets().find((item) => item.id === "antigravity")?.detected).toBe(false);

        const binDir = path.join(directory, "bin");
        fs.mkdirSync(binDir, { recursive: true });
        const binaryName = process.platform === "win32" ? "agy.exe" : "agy";
        fs.writeFileSync(path.join(binDir, binaryName), "");
        vi.stubEnv("PATH", binDir);
        expect(listSharedTargets().find((item) => item.id === "antigravity")?.detected).toBe(true);

        vi.stubEnv("PATH", "");
        fs.mkdirSync(configDir, { recursive: true });
        expect(listSharedTargets().find((item) => item.id === "antigravity")?.detected).toBe(true);

        fs.writeFileSync(configPath, JSON.stringify({ mcpServers: {} }));
        expect(listSharedTargets().find((item) => item.id === "antigravity")?.detected).toBe(true);
    });

    it("builds agy mcp add arguments with -t stdio, -e pairs and -- separator", () => {
        const args = toAntigravityAddArguments("connmcp_db", {
            command: "C:\\Program Files\\nodejs\\node.exe",
            args: ["C:\\runtime\\lib\\db.js", "--catalog"],
            env: { CONN_MCP_HOME: "C:\\custom home", EMPTY: "" },
        });
        expect(args).toEqual([
            "mcp", "add", "-t", "stdio",
            "-e", "CONN_MCP_HOME=C:\\custom home",
            "-e", "EMPTY=",
            "connmcp_db", "--",
            "C:\\Program Files\\nodejs\\node.exe",
            "C:\\runtime\\lib\\db.js", "--catalog",
        ]);
    });

    it("prefers agy mcp add and agy mcp remove when agy CLI is available", () => {
        const { executable, callsPath } = createFakeAgyCli(directory);
        const target = createAntigravityTarget({ executable: executable, homeDirectory: directory });
        const runtimeEntry = (kind: string) => ({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", `${kind}.js`)],
            version: "0.6.1",
            linked: false,
        });
        const registry = new Registry([target], path.join(directory, "registry.json"), { find: runtimeEntry });

        registry.register(["antigravity"]);
        const dbEntry: McpServerEntry = {
            command: runtimeEntry("db").command,
            args: runtimeEntry("db").args,
            env: { DB_DRIVER: "postgres", DB_HOST: "db.invalid", DB_NAME: "app", DB_USER: "tester", DB_PASSWORD: "fixture-password" },
        };
        const writeResults = registry.write("db", "app_db", dbEntry);
        expect(writeResults.some((item) => item.client === "antigravity" && item.name === "connmcp_db" && item.status === "synced")).toBe(true);

        // Removing an absent entry is idempotent and does not invoke agy mcp remove.
        expect(target.removeEntry("non_existent").status).toBe("written");

        // Unregister removes connmcp_db through agy mcp remove.
        registry.register([]);
        expect(target.readEntries()).toEqual({});

        const calls = fs.readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; home: string });
        expect(calls).toHaveLength(2);
        expect(calls[0].home).toBe(directory);
        expect(calls[0].args.slice(0, 4)).toEqual(["mcp", "add", "-t", "stdio"]);
        expect(calls[0].args).toContain("connmcp_db");
        expect(calls[0].args).toContain("--");
        expect(calls[1].home).toBe(directory);
        expect(calls[1].args).toEqual(["mcp", "remove", "connmcp_db"]);
    });

    it("reports agy CLI failures and rejects invalid env names without clobbering config", () => {
        const { executable } = createFakeAgyCli(directory);
        const target = createAntigravityTarget({ executable: executable, homeDirectory: directory });

        const invalidEnv = target.writeEntry("connmcp_db", { command: "node", args: ["db.js"], env: { "BAD=KEY": "1" } });
        expect(invalidEnv.status).toBe("unavailable");

        vi.stubEnv("FAKE_AGY_FAIL", "1");
        const failed = target.writeEntry("connmcp_db", { command: "node", args: ["db.js"], env: {} });
        expect(failed.status).toBe("unavailable");
        expect(failed.detail).toContain("agy exited with 2");
        expect(failed.detail).toContain("simulated agy failure");
    });

    it("falls back to direct JSON editing when agy is unavailable, preserving HTTP servers and disabled flags", () => {
        const configDir = path.join(directory, ".gemini", "config");
        const configPath = path.join(configDir, "mcp_config.json");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({
            mcpServers: {
                unrelated_tool: { command: "other-mcp", args: ["--flag"], env: {} },
                remote_http: { url: "https://mcp.example.invalid/mcp" },
            },
        }, null, 2));

        const target = createAntigravityTarget({ executable: null, homeDirectory: directory });
        const runtimeEntry = (kind: string) => ({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", `${kind}.js`)],
            version: "0.6.1",
            linked: false,
        });
        const registry = new Registry([target], path.join(directory, "registry.json"), { find: runtimeEntry });

        registry.register(["antigravity"]);
        const dbEntry: McpServerEntry = {
            command: runtimeEntry("db").command,
            args: runtimeEntry("db").args,
            env: { DB_DRIVER: "postgres", DB_HOST: "db.invalid", DB_NAME: "app", DB_USER: "tester", DB_PASSWORD: "fixture-password" },
        };
        const writeResults = registry.write("db", "app_db", dbEntry);
        expect(writeResults.some((item) => item.client === "antigravity" && item.name === "connmcp_db" && item.status === "synced")).toBe(true);

        const afterWrite = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
        expect(afterWrite.mcpServers.unrelated_tool).toEqual({ command: "other-mcp", args: ["--flag"], env: {} });
        expect(afterWrite.mcpServers.remote_http).toEqual({ url: "https://mcp.example.invalid/mcp" });
        expect(afterWrite.mcpServers.connmcp_db).toMatchObject({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", "db.js"), "--catalog"],
        });

        // Client-owned options like Antigravity's `disabled: true` survive fallback JSON updates unless replaced.
        afterWrite.mcpServers.connmcp_db.disabled = true;
        fs.writeFileSync(configPath, JSON.stringify(afterWrite, null, 2));
        target.writeEntry("connmcp_db", {
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", "db.js"), "--catalog"],
            env: { CONN_MCP_HOME: directory },
        });
        const afterUpdate = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
        expect(afterUpdate.mcpServers.connmcp_db.disabled).toBe(true);
        expect(afterUpdate.mcpServers.connmcp_db.env).toEqual({ CONN_MCP_HOME: directory });

        // Replace discards client-owned options.
        target.writeEntry("connmcp_db", {
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", "db.js"), "--catalog"],
            env: { CONN_MCP_HOME: directory },
        }, { replace: true });
        const afterReplace = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
        expect(afterReplace.mcpServers.connmcp_db.disabled).toBeUndefined();

        // Unregister removes conn-mcp entries while keeping unrelated stdio and HTTP servers.
        registry.register([]);
        const afterUnregister = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
        expect(afterUnregister.mcpServers.connmcp_db).toBeUndefined();
        expect(afterUnregister.mcpServers.unrelated_tool).toEqual({ command: "other-mcp", args: ["--flag"], env: {} });
        expect(afterUnregister.mcpServers.remote_http).toEqual({ url: "https://mcp.example.invalid/mcp" });
    });

    it("refuses to overwrite a conflicting Antigravity HTTP server with the same name", () => {
        const configDir = path.join(directory, ".gemini", "config");
        const configPath = path.join(configDir, "mcp_config.json");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({
            mcpServers: {
                connmcp_db: { serverUrl: "https://mcp.example.invalid/mcp", disabled: false },
            },
        }, null, 2));

        const target = createAntigravityTarget({ executable: null, homeDirectory: directory });
        const runtimeEntry = (kind: string) => ({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", `${kind}.js`)],
            version: "0.6.1",
            linked: false,
        });
        const registry = new Registry([target], path.join(directory, "registry.json"), { find: runtimeEntry });
        registry.register(["antigravity"]);

        const writeResults = registry.write("db", "app_db", {
            command: runtimeEntry("db").command,
            args: runtimeEntry("db").args,
            env: { DB_DRIVER: "postgres", DB_HOST: "db.invalid", DB_NAME: "app", DB_USER: "tester", DB_PASSWORD: "fixture-password" },
        });
        expect(writeResults.find((item) => item.client === "antigravity" && item.name === "connmcp_db")?.status).toBe("conflict");
        const afterConflict = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
        expect(afterConflict.mcpServers.connmcp_db.serverUrl).toBe("https://mcp.example.invalid/mcp");
    });

    it("preselects Antigravity in Register menu when --target antigravity is passed", async () => {
        const targets = listSharedTargets();
        const registry = new Registry(targets, path.join(directory, "registry.json"));
        const input = new PassThrough();
        const output = new PassThrough();
        let text = "";
        output.on("data", (chunk) => { text += String(chunk); });
        input.end("a\ny\n");
        const prompter = new Prompter(input, output);
        try {
            const saved = await registrationMenu(prompter, registry, "antigravity");
            expect(saved).toBe(true);
        }
        finally {
            prompter.close();
        }
        expect(registry.read().clients).toEqual(["antigravity"]);
        expect(text).toContain("Antigravity");
        expect(text).toContain("Registration saved.");
    });
});
