import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexTarget, toCodexAddArguments } from "@/modules/registration/targets/codex";

/**
 * A stand-in `codex` that records each call (arguments and CODEX_HOME) as one JSON line and exits
 * with FAKE_CODEX_EXIT. On Windows it is a .cmd shim, as npm installs, so argument quoting through
 * cmd.exe is exercised too.
 */
let directory: string;
let log: string;
let executable: string;
beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "conn-mcp-codex-cli-"));
    log = path.join(directory, "calls.jsonl");
    const script = path.join(directory, "fake-codex.cjs");
    fs.writeFileSync(script, `require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME }) + "\\n");\nprocess.exit(Number(process.env.FAKE_CODEX_EXIT ?? 0));\n`);
    if(process.platform === "win32") {
        executable = path.join(directory, "codex.cmd");
        fs.writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`);
    }
    else {
        executable = path.join(directory, "codex");
        fs.writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    }
    vi.stubEnv("CODEX_HOME", path.join(directory, "home"));
});
afterEach(() => {
    vi.unstubAllEnvs();
    expect(path.basename(directory)).toMatch(/^conn-mcp-codex-cli-/);
    fs.rmSync(directory, { recursive: true, force: true });
});

const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; home: string });
const entry = { command: "node", args: ["C:/Program Files/conn-mcp/lib/db.js", "--catalog"], env: { CONN_MCP_HOME: "C:/a b/(home)&x", EMPTY: "" } };

describe("Codex target through the CLI", () => {
    it("adds with --env per variable and the command after --, against the CODEX_HOME it reads", () => {
        const target = createCodexTarget({ executable });
        expect(target.writeEntry("connmcp_db", entry)).toEqual({ status: "written", detail: path.join(directory, "home", "config.toml") });
        const [call] = calls();
        expect(call.args).toEqual(toCodexAddArguments("connmcp_db", entry));
        expect(call.args).toEqual(["mcp", "add", "connmcp_db", "--env", "CONN_MCP_HOME=C:/a b/(home)&x", "--env", "EMPTY=", "--", "node", "C:/Program Files/conn-mcp/lib/db.js", "--catalog"]);
        expect(path.resolve(call.home)).toBe(path.join(directory, "home"));
    });

    it("removes through the CLI and reports a failing CLI without writing the file", () => {
        const target = createCodexTarget({ executable });
        expect(target.removeEntry("connmcp_db").status).toBe("written");
        expect(calls()[0].args).toEqual(["mcp", "remove", "connmcp_db"]);
        vi.stubEnv("FAKE_CODEX_EXIT", "2");
        const failed = target.writeEntry("connmcp_db", entry);
        expect(failed.status).toBe("unavailable");
        expect(failed.detail).toContain("codex exited with 2");
        expect(fs.existsSync(path.join(directory, "home", "config.toml"))).toBe(false);
    });

    it("edits the file itself when the CLI is not installed", () => {
        const target = createCodexTarget({ executable: null });
        target.writeEntry("connmcp_db", entry);
        expect(target.readEntries().connmcp_db).toEqual(entry);
        expect(fs.existsSync(log)).toBe(false);
    });
});
