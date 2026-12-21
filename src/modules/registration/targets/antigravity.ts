import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findExecutable } from "../paths";
import type { ConfigTarget, ConfigWriteResult, McpServerEntry } from "../types";

import { runCliCommand } from "./claude-code";
import { createJsonFileTarget } from "./json-file";

export function antigravityConfigPath(homeDirectory = os.homedir()): string {
    return path.join(homeDirectory, ".gemini", "config", "mcp_config.json");
}

/** Builds the `agy mcp add` argument vector; `--` separates `<name>` from the command and its flags. */
export function toAntigravityAddArguments(name: string, entry: McpServerEntry): string[] {
    const args = ["mcp", "add", "-t", "stdio"];
    for(const [key, value] of Object.entries(entry.env)) {
        args.push("-e", `${key}=${value}`);
    }
    args.push(name, "--", entry.command, ...entry.args);
    return args;
}

function buildCliEnvironment(homeDirectory: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDirectory };
    if(process.platform === "win32") {
        env.USERPROFILE = homeDirectory;
    }
    return env;
}

function hasUnsafeCliArgument(executable: string, args: string[]): boolean {
    const isBatchShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable) == true;
    for(const argument of args) {
        if(argument.includes("\0") == true) {
            return true;
        }
        if(isBatchShim == true && /[\r\n]/.test(argument) == true) {
            return true;
        }
    }
    return false;
}

function runAntigravity(executable: string, args: string[], configPath: string, homeDirectory: string): ConfigWriteResult {
    if(hasUnsafeCliArgument(executable, args) == true) {
        return { status: "unavailable", detail: "could not pass control characters safely to the agy CLI" };
    }

    const result = runCliCommand(executable, args, buildCliEnvironment(homeDirectory));
    if(result.error != null) {
        return { status: "unavailable", detail: `could not run agy: ${result.error.message}` };
    }

    if(result.status !== 0) {
        let output = (result.stderr ?? "").trim();
        if(output === "") {
            output = (result.stdout ?? "").trim();
        }
        return { status: "unavailable", detail: `agy exited with ${result.status}: ${output}` };
    }

    return { status: "written", detail: configPath };
}

/**
 * Antigravity CLI / global MCP config (`~/.gemini/config/mcp_config.json`).
 * Reads straight from the JSON file; writes and removes through `agy mcp add` / `agy mcp remove`
 * when `agy` is on PATH, and falls back to editing the JSON file directly when `agy` is absent.
 *
 * @param options.executable The CLI to run; tests pass null to exercise the JSON file fallback.
 */
export function createAntigravityTarget(options: {
    executable?: string | null;
    homeDirectory?: string;
} = {}): ConfigTarget {
    const homeDirectory = options.homeDirectory ?? os.homedir();
    const configPath = antigravityConfigPath(homeDirectory);
    let executable: string | null;
    if(options.executable !== undefined) {
        executable = options.executable;
    }
    else {
        executable = findExecutable("agy");
    }
    const detected = executable != null
        || fs.existsSync(configPath) == true
        || fs.existsSync(path.dirname(configPath)) == true;
    const jsonFallback = createJsonFileTarget({
        id: "antigravity",
        label: "Antigravity",
        filePath: configPath,
        detected: detected,
    });

    return {
        id: "antigravity",
        label: "Antigravity",
        location: configPath,
        detected: detected,

        readEntries(): Record<string, McpServerEntry> {
            return jsonFallback.readEntries();
        },

        hasEntry(name: string): boolean {
            return jsonFallback.hasEntry?.(name) ?? Object.hasOwn(jsonFallback.readEntries(), name);
        },

        writeEntry(name: string, entry: McpServerEntry, writeOptions?: { replace?: boolean }): ConfigWriteResult {
            if(executable == null) {
                return jsonFallback.writeEntry(name, entry, writeOptions);
            }

            if(Object.keys(entry.env).some((key) => key.includes("=") == true) == true) {
                return { status: "unavailable", detail: "agy mcp add cannot encode an environment variable name containing '='" };
            }

            // `add` overwrites an existing name in one step, so an edit needs no remove first.
            const args = toAntigravityAddArguments(name, entry);
            return runAntigravity(executable, args, configPath, homeDirectory);
        },

        removeEntry(name: string): ConfigWriteResult {
            if(executable == null) {
                return jsonFallback.removeEntry(name);
            }

            const exists = jsonFallback.hasEntry?.(name) ?? Object.hasOwn(jsonFallback.readEntries(), name);
            if(exists == false) {
                return { status: "written", detail: configPath };
            }

            return runAntigravity(executable, ["mcp", "remove", name], configPath, homeDirectory);
        },
    };
}
