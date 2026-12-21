import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findExecutable } from "@db/_libs/fs-path";
import type { ConfigTarget, ConfigWriteResult, McpServerEntry } from "@db/_types";

import { runCliCommand } from "./claude-code";
import { updateConfigFile } from "./config-file";
import { hasMcpServerToml, parseMcpServersToml, writeMcpServerToml } from "./toml-subset";



/** `codex mcp add` arguments for one stdio entry: `--env` per variable, then the command after `--`. */
export function toCodexAddArguments(name: string, entry: McpServerEntry): string[] {
    const env = Object.entries(entry.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    return ["mcp", "add", name, ...env, "--", entry.command, ...entry.args];
}

/**
 * Codex CLI. Read from its config.toml; written through `codex mcp add` / `remove` when the CLI
 * is on PATH, because Codex also writes that file itself (project trust, for one) and owns its
 * format. `add` replaces the whole `[mcp_servers.<name>]` table, so keys a user added to it by
 * hand, such as `enabled = false` or `startup_timeout_sec`, do not survive a save (the user's
 * choice, 2026-11-13). Without the CLI the table span is rewritten in place, as before.
 *
 * @param options.executable The CLI to run; tests pass null to exercise the file path.
 */
export function createCodexTarget(options: { executable?: string | null } = {}): ConfigTarget {
    const CODEX_HOME = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex");
    const CODEX_CONFIG_PATH = path.join(CODEX_HOME, "config.toml");
    const executable = options.executable === undefined ? findExecutable("codex") : options.executable;
    function readText(): string {
        if(fs.existsSync(CODEX_CONFIG_PATH) == false) {
            return "";
        }

        return fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
    }

    /** Runs the CLI against the same CODEX_HOME this target reads, never the ambient one. */
    function runCodex(executablePath: string, args: string[]): ConfigWriteResult {
        const result = runCliCommand(executablePath, args, { ...process.env, CODEX_HOME });

        if(result.error != null) {
            return { status: "unavailable", detail: `could not run codex: ${result.error.message}` };
        }
        if(result.status !== 0) {
            let output = (result.stderr ?? "").trim();
            if(output === "") {
                output = (result.stdout ?? "").trim();
            }
            return { status: "unavailable", detail: `codex exited with ${result.status}: ${output}` };
        }

        return { status: "written", detail: CODEX_CONFIG_PATH };
    }

    return {
        id: "codex",
        label: "Codex CLI",
        location: CODEX_CONFIG_PATH,
        detected: executable != null || fs.existsSync(CODEX_CONFIG_PATH) == true,

        readEntries(): Record<string, McpServerEntry> {
            const text = readText();
            return parseMcpServersToml(text);
        },

        hasEntry(name: string): boolean {
            return hasMcpServerToml(readText(), name);
        },

        writeEntry(name: string, entry: McpServerEntry, writeOptions?: { replace?: boolean }): ConfigWriteResult {
            if(executable != null) {
                // `add` overwrites an existing name in one step, so an edit needs no remove first.
                return runCodex(executable, toCodexAddArguments(name, entry));
            }

            updateConfigFile(CODEX_CONFIG_PATH, (original) => {
                let text = original;
                if(writeOptions?.replace) {
                    text = writeMcpServerToml(text, name, null);
                }
                return writeMcpServerToml(text, name, entry);
            });
            return { status: "written", detail: CODEX_CONFIG_PATH };
        },

        removeEntry(name: string): ConfigWriteResult {
            if(executable != null) {
                return runCodex(executable, ["mcp", "remove", name]);
            }

            updateConfigFile(CODEX_CONFIG_PATH, (text) => writeMcpServerToml(text, name, null));
            return { status: "written", detail: CODEX_CONFIG_PATH };
        },
    };
}
