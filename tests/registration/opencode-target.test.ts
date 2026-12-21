import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "jsonc-parser";
import { findExecutable } from "@/modules/registration/paths";
import { Registry } from "@/modules/registration/registry";
import { listConfigTargets as listSharedTargets } from "@/modules/registration/targets";
import {
    createOpenCodeTarget,
    opencodeConfigDir,
    opencodeConfigPath,
    toOpenCodeMcpEntry,
} from "@/modules/registration/targets/opencode";
import type { McpServerEntry } from "@/modules/registration/types";
import { listConfigTargets as listDbTargets } from "@db/modules/manage/targets";
import { listConfigTargets as listS3Targets } from "@s3/modules/manage/targets";
import { listConfigTargets as listSshTargets } from "@ssh/modules/manage/targets";
import { listConfigTargets as listWslTargets } from "@wsl/modules/manage/targets";
import { removeTempDirectory } from "../support/remove-temp-directory";

let directory: string;
const realPath = process.env.PATH ?? "";

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "conn-mcp-opencode-"));
    vi.spyOn(os, "homedir").mockReturnValue(directory);
    vi.stubEnv("CONN_MCP_HOME", directory);
    vi.stubEnv("OPENCODE_CONFIG_DIR", "");
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("PATH", "");
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTempDirectory(directory, "conn-mcp-opencode-");
}, 15_000);

describe("OpenCode target registration", () => {
    it.each([
        ["shared", listSharedTargets],
        ["db", listDbTargets],
        ["ssh", listSshTargets],
        ["wsl", listWslTargets],
        ["s3", listS3Targets],
    ])("exposes OpenCode at ~/.config/opencode/opencode.json in %s targets", (_scope, listTargets) => {
        const expectedPath = path.join(directory, ".config", "opencode", "opencode.json");
        const target = listTargets().find((item) => item.id === "opencode");
        expect(target).toBeDefined();
        expect(target?.label).toBe("OpenCode");
        expect(target?.location).toBe(expectedPath);
        expect(target?.detected).toBe(false);
    });

    it("resolves config directory in order OPENCODE_CONFIG_DIR > XDG_CONFIG_HOME/opencode > ~/.config/opencode", () => {
        const customDir = path.join(directory, "custom-opencode");
        const xdgDir = path.join(directory, "xdg-home");

        expect(opencodeConfigDir()).toBe(path.join(directory, ".config", "opencode"));

        vi.stubEnv("XDG_CONFIG_HOME", xdgDir);
        expect(opencodeConfigDir()).toBe(path.join(xdgDir, "opencode"));

        vi.stubEnv("OPENCODE_CONFIG_DIR", customDir);
        expect(opencodeConfigDir()).toBe(customDir);

        expect(opencodeConfigDir({ homeDirectory: directory })).toBe(path.join(directory, ".config", "opencode"));
        expect(opencodeConfigDir({ configDir: xdgDir })).toBe(xdgDir);
    });

    it("prefers opencode.jsonc over opencode.json when both exist", () => {
        const configDir = path.join(directory, ".config", "opencode");
        fs.mkdirSync(configDir, { recursive: true });
        const jsonPath = path.join(configDir, "opencode.json");
        const jsoncPath = path.join(configDir, "opencode.jsonc");

        expect(opencodeConfigPath({ configDir })).toBe(jsonPath);
        fs.writeFileSync(jsonPath, "{}");
        expect(opencodeConfigPath({ configDir })).toBe(jsonPath);
        fs.writeFileSync(jsoncPath, "{ /* prefer jsonc */ }");
        expect(opencodeConfigPath({ configDir })).toBe(jsoncPath);
    });

    it("detects OpenCode from PATH, config dir, or config file", () => {
        expect(listSharedTargets().find((item) => item.id === "opencode")?.detected).toBe(false);

        const binDir = path.join(directory, "bin");
        fs.mkdirSync(binDir, { recursive: true });
        const binaryName = process.platform === "win32" ? "opencode.exe" : "opencode";
        fs.writeFileSync(path.join(binDir, binaryName), "");
        vi.stubEnv("PATH", binDir);
        expect(listSharedTargets().find((item) => item.id === "opencode")?.detected).toBe(true);

        vi.stubEnv("PATH", "");
        const configDir = path.join(directory, ".config", "opencode");
        fs.mkdirSync(configDir, { recursive: true });
        expect(listSharedTargets().find((item) => item.id === "opencode")?.detected).toBe(true);
    });

    it("round-trips local entries, omits empty env, preserves client fields, and honors replace", () => {
        const target = createOpenCodeTarget({ executable: null, homeDirectory: directory });
        const configPath = target.location;

        // Removing from a missing file must not create an empty file.
        expect(target.removeEntry("connmcp_db").status).toBe("written");
        expect(fs.existsSync(configPath)).toBe(false);

        // First write creates opencode.json with flat mcp.<name> and omits empty environment.
        const initial: McpServerEntry = {
            command: process.execPath,
            args: ["/runtime/lib/db.js", "--catalog"],
            env: {},
        };
        expect(target.writeEntry("connmcp_db", initial).status).toBe("written");
        const created = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcp: Record<string, Record<string, unknown>> };
        expect(created.mcp.connmcp_db).toEqual({
            type: "local",
            command: [process.execPath, "/runtime/lib/db.js", "--catalog"],
        });
        expect(Object.hasOwn(created.mcp.connmcp_db, "environment")).toBe(false);
        expect(target.readEntries()).toEqual({ connmcp_db: initial });

        // Add client-owned fields and verify non-replace update preserves them and adds environment.
        created.mcp.connmcp_db.enabled = false;
        created.mcp.connmcp_db.timeout = 15_000;
        created.mcp.connmcp_db.cwd = directory;
        fs.writeFileSync(configPath, JSON.stringify(created, null, 2) + "\n");

        target.writeEntry("connmcp_db", {
            command: process.execPath,
            args: ["/runtime/lib/db.js", "--catalog"],
            env: { CONN_MCP_HOME: directory },
        });
        const updated = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcp: Record<string, Record<string, unknown>> };
        expect(updated.mcp.connmcp_db).toEqual({
            type: "local",
            command: [process.execPath, "/runtime/lib/db.js", "--catalog"],
            environment: { CONN_MCP_HOME: directory },
            enabled: false,
            timeout: 15_000,
            cwd: directory,
        });

        // Emptying env removes the environment key while still preserving client fields.
        target.writeEntry("connmcp_db", initial);
        const envCleared = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcp: Record<string, Record<string, unknown>> };
        expect(Object.hasOwn(envCleared.mcp.connmcp_db, "environment")).toBe(false);
        expect(envCleared.mcp.connmcp_db.enabled).toBe(false);
        expect(envCleared.mcp.connmcp_db.timeout).toBe(15_000);
        expect(envCleared.mcp.connmcp_db.cwd).toBe(directory);

        // replace: true drops client-owned fields.
        target.writeEntry("connmcp_db", initial, { replace: true });
        const replaced = JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcp: Record<string, Record<string, unknown>> };
        expect(replaced.mcp.connmcp_db).toEqual({
            type: "local",
            command: [process.execPath, "/runtime/lib/db.js", "--catalog"],
        });

        expect(toOpenCodeMcpEntry({ type: "remote", url: "https://example.invalid" })).toBeNull();
        expect(toOpenCodeMcpEntry({ type: "local", command: [] })).toBeNull();
    });

    it("preserves comments, trailing commas, and unrelated servers in opencode.jsonc", () => {
        const configDir = path.join(directory, ".config", "opencode");
        const jsoncPath = path.join(configDir, "opencode.jsonc");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(jsoncPath, [
            "{",
            "  // top-level comment",
            '  "$schema": "https://opencode.ai/config.json",',
            '  "mcp": {',
            "    // keep this remote server comment",
            '    "remote_srv": {',
            '      "type": "remote",',
            '      "url": "https://mcp.example.invalid",',
            "    },",
            "  },",
            "}",
            "",
        ].join("\n"));

        const target = createOpenCodeTarget({ executable: null, homeDirectory: directory });
        expect(target.location).toBe(jsoncPath);
        expect(target.hasEntry?.("remote_srv")).toBe(true);
        expect(target.readEntries()).toEqual({});

        target.writeEntry("connmcp_db", {
            command: process.execPath,
            args: ["db.js", "--catalog"],
            env: { CONN_MCP_HOME: directory },
        });
        const afterWrite = fs.readFileSync(jsoncPath, "utf8");
        expect(afterWrite).toContain("// top-level comment");
        expect(afterWrite).toContain("// keep this remote server comment");
        const parsedAfterWrite = parse(afterWrite) as { mcp: Record<string, unknown> };
        expect(parsedAfterWrite.mcp.remote_srv).toEqual({
            type: "remote",
            url: "https://mcp.example.invalid",
        });
        expect(parsedAfterWrite.mcp.connmcp_db).toEqual({
            type: "local",
            command: [process.execPath, "db.js", "--catalog"],
            environment: { CONN_MCP_HOME: directory },
        });

        target.removeEntry("connmcp_db");
        const afterRemove = fs.readFileSync(jsoncPath, "utf8");
        expect(afterRemove).toContain("// top-level comment");
        expect(afterRemove).toContain("// keep this remote server comment");
        const parsedAfterRemove = parse(afterRemove) as { mcp: Record<string, unknown> };
        expect(parsedAfterRemove.mcp.connmcp_db).toBeUndefined();
        expect(parsedAfterRemove.mcp.remote_srv).toEqual({
            type: "remote",
            url: "https://mcp.example.invalid",
        });
    });

    it("detects remote name conflicts and rejects invalid JSONC or duplicate keys", () => {
        const configDir = path.join(directory, ".config", "opencode");
        const configPath = path.join(configDir, "opencode.json");
        fs.mkdirSync(configDir, { recursive: true });
        fs.writeFileSync(configPath, JSON.stringify({
            mcp: {
                connmcp_db: { type: "remote", url: "https://mcp.example.invalid" },
            },
        }, null, 2));

        const target = createOpenCodeTarget({ executable: null, homeDirectory: directory });
        const runtimeEntry = (kind: string) => ({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", `${kind}.js`)],
            version: "0.1.2",
            linked: false,
        });
        const registry = new Registry([target], path.join(directory, "registry.json"), { find: runtimeEntry });
        registry.register(["opencode"]);
        const results = registry.write("db", "app_db", {
            command: runtimeEntry("db").command,
            args: runtimeEntry("db").args,
            env: { DB_DRIVER: "postgres", DB_HOST: "db.invalid", DB_NAME: "app", DB_USER: "tester", DB_PASSWORD: "pw" },
        });
        expect(results.find((item) => item.client === "opencode" && item.name === "connmcp_db")?.status).toBe("conflict");

        // Invalid syntax
        fs.writeFileSync(configPath, "{ broken json");
        expect(() => target.readEntries()).toThrow(/not valid JSONC/);
        expect(() => target.writeEntry("connmcp_db", { command: "node", args: [], env: {} })).toThrow(/not valid JSONC/);
        expect(fs.readFileSync(configPath, "utf8")).toBe("{ broken json");

        // Non-object root
        fs.writeFileSync(configPath, "[]");
        expect(() => target.readEntries()).toThrow(/not a JSON object/);

        // Duplicate keys
        const duplicateText = '{\n  "mcp": {\n    "a": { "type": "local", "command": ["x"] },\n    "a": { "type": "local", "command": ["y"] }\n  }\n}\n';
        fs.writeFileSync(configPath, duplicateText);
        expect(() => target.readEntries()).toThrow(/duplicate key/);
        expect(() => target.writeEntry("b", { command: "node", args: [], env: {} })).toThrow(/duplicate key/);
        expect(fs.readFileSync(configPath, "utf8")).toBe(duplicateText);
    });

    it("supports full Registry register -> write -> sync -> remove flow", () => {
        const target = createOpenCodeTarget({ executable: null, homeDirectory: directory });
        const runtimeEntry = (kind: string) => ({
            command: process.execPath,
            args: [path.join(directory, "runtime", "node_modules", "conn-mcp", "lib", `${kind}.js`)],
            version: "0.1.2",
            linked: false,
        });
        const registry = new Registry([target], path.join(directory, "registry.json"), { find: runtimeEntry });

        registry.register(["opencode"]);
        const written = registry.write("db", "app_db", {
            command: runtimeEntry("db").command,
            args: runtimeEntry("db").args,
            env: { DB_DRIVER: "postgres", DB_HOST: "db.invalid", DB_NAME: "app", DB_USER: "tester", DB_PASSWORD: "pw" },
        });
        expect(written.some((item) => item.client === "opencode" && item.name === "connmcp_db" && item.status === "synced")).toBe(true);

        const synced = registry.sync();
        expect(synced.some((item) => item.client === "opencode" && item.name === "connmcp_db" && item.status === "synced")).toBe(true);

        registry.register([]);
        expect(target.readEntries()).toEqual({});
    });

    it("passes local opencode debug config validation when opencode CLI is installed", () => {
        vi.stubEnv("PATH", realPath);
        const opencodeBin = findExecutable("opencode");
        if(opencodeBin == null) {
            return;
        }
        const configDir = path.join(directory, "opencode-live");
        const target = createOpenCodeTarget({ configDir, executable: opencodeBin });
        target.writeEntry("connmcp_db", {
            command: process.execPath,
            args: [path.join(directory, "lib", "db.js"), "--catalog"],
            env: { CONN_MCP_HOME: directory },
        });

        const isWindowsShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(opencodeBin);
        const command = isWindowsShim ? (process.env.COMSPEC || "cmd.exe") : opencodeBin;
        const commandArgs = isWindowsShim ? ["/d", "/s", "/c", opencodeBin, "debug", "config"] : ["debug", "config"];
        const result = spawnSync(command, commandArgs, {
            encoding: "utf8",
            env: {
                ...process.env,
                OPENCODE_CONFIG_DIR: configDir,
                XDG_CONFIG_HOME: path.join(directory, "xdg"),
                HOME: directory,
                USERPROFILE: directory,
            },
            windowsHide: true,
        });
        expect(result.status, `stderr=${result.stderr}\nstdout=${result.stdout}`).toBe(0);
        const debugConfig = JSON.parse(result.stdout) as { mcp?: Record<string, unknown> };
        expect(debugConfig.mcp?.connmcp_db).toMatchObject({
            type: "local",
            command: [process.execPath, path.join(directory, "lib", "db.js"), "--catalog"],
            environment: { CONN_MCP_HOME: directory },
        });
    });
});
