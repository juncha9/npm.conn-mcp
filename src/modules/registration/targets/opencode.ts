import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    applyEdits,
    findNodeAtLocation,
    getNodeValue,
    modify,
    parseTree,
    printParseErrorCode,
} from "jsonc-parser";
import type { FormattingOptions, Node, ParseError } from "jsonc-parser";

import { findExecutable } from "../paths";
import type { ConfigTarget, McpServerEntry } from "../types";

import { updateConfigFile } from "./config-file";

export interface OpenCodeTargetOptions {
    /** Explicitly sets the OpenCode config directory, bypassing env vars and `~/.config/opencode`. */
    configDir?: string;
    /** Uses `<homeDirectory>/.config/opencode` when `configDir` is omitted (used by tests). */
    homeDirectory?: string;
    /** Override CLI detection; tests pass `null` or a path. */
    executable?: string | null;
}

/**
 * Resolves the global OpenCode config directory:
 * 1. Explicit `configDir`
 * 2. Explicit `homeDirectory` -> `<homeDirectory>/.config/opencode`
 * 3. `OPENCODE_CONFIG_DIR`
 * 4. `XDG_CONFIG_HOME/opencode`
 * 5. `~/.config/opencode`
 */
export function opencodeConfigDir(options: Pick<OpenCodeTargetOptions, "configDir" | "homeDirectory"> = {}): string {
    if(options.configDir != null && options.configDir.trim() !== "") {
        return options.configDir;
    }
    if(options.homeDirectory != null) {
        return path.join(options.homeDirectory, ".config", "opencode");
    }
    const envConfigDir = process.env.OPENCODE_CONFIG_DIR?.trim();
    if(envConfigDir) {
        return envConfigDir;
    }
    const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
    if(xdgConfigHome) {
        return path.join(xdgConfigHome, "opencode");
    }
    return path.join(os.homedir(), ".config", "opencode");
}

/**
 * Selects `opencode.jsonc` when it exists (OpenCode merges it over `opencode.json`),
 * otherwise `opencode.json`.
 */
export function opencodeConfigPath(options: Pick<OpenCodeTargetOptions, "configDir" | "homeDirectory"> = {}): string {
    const configDir = opencodeConfigDir(options);
    const jsoncPath = path.join(configDir, "opencode.jsonc");
    if(fs.existsSync(jsoncPath) == true) {
        return jsoncPath;
    }
    return path.join(configDir, "opencode.json");
}

function checkDuplicateKeys(node: Node, filePath: string, pointer: string): void {
    if(node.type === "object" && node.children != null) {
        const seen = new Set<string>();
        for(const property of node.children) {
            const keyNode = property.children?.[0];
            const valueNode = property.children?.[1];
            if(keyNode == null || typeof keyNode.value !== "string") {
                continue;
            }
            if(seen.has(keyNode.value) == true) {
                const location = pointer !== "" ? `${pointer}.${keyNode.value}` : keyNode.value;
                throw new Error(`${filePath} has duplicate key "${location}"`);
            }
            seen.add(keyNode.value);
            if(valueNode != null) {
                const nextPointer = pointer !== "" ? `${pointer}.${keyNode.value}` : keyNode.value;
                checkDuplicateKeys(valueNode, filePath, nextPointer);
            }
        }
        return;
    }
    if(node.type === "array" && node.children != null) {
        for(let index = 0; index < node.children.length; index += 1) {
            checkDuplicateKeys(node.children[index], filePath, `${pointer}[${index}]`);
        }
    }
}

function parseJsoncObject(filePath: string, text: string): Node | undefined {
    if(text.trim() === "") {
        return undefined;
    }
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
    if(errors.length > 0) {
        const first = errors[0];
        throw new Error(`${filePath} is not valid JSONC: ${printParseErrorCode(first.error)}`);
    }
    if(root == null || root.type !== "object") {
        throw new Error(`${filePath} is not a JSON object`);
    }
    checkDuplicateKeys(root, filePath, "");
    return root;
}

function findMcpNode(filePath: string, root: Node | undefined): Node | undefined {
    if(root == null) {
        return undefined;
    }
    const mcpNode = findNodeAtLocation(root, ["mcp"]);
    if(mcpNode == null) {
        return undefined;
    }
    if(mcpNode.type !== "object") {
        throw new Error(`${filePath}: mcp is not a JSON object`);
    }
    return mcpNode;
}

function hasObjectProperty(objectNode: Node | undefined, key: string): boolean {
    if(objectNode == null || objectNode.type !== "object" || objectNode.children == null) {
        return false;
    }
    return objectNode.children.some((property) => property.children?.[0]?.value === key);
}

/** Converts one OpenCode `mcp.<name>` object to `McpServerEntry` when it is a local stdio server. */
export function toOpenCodeMcpEntry(value: unknown): McpServerEntry | null {
    if(typeof value !== "object" || value == null || Array.isArray(value) == true) {
        return null;
    }
    const record = value as Record<string, unknown>;
    if(record.type !== "local") {
        return null;
    }
    if(
        Array.isArray(record.command) == false
        || record.command.length === 0
        || record.command.every((item): item is string => typeof item === "string") == false
    ) {
        return null;
    }
    const env: Record<string, string> = Object.create(null);
    if(typeof record.environment === "object" && record.environment != null && Array.isArray(record.environment) == false) {
        for(const [key, item] of Object.entries(record.environment as Record<string, unknown>)) {
            if(typeof item === "string") {
                env[key] = item;
            }
        }
    }
    return {
        command: record.command[0],
        args: record.command.slice(1),
        env: env,
    };
}

function buildOpenCodeValue(
    entry: McpServerEntry,
    previous: unknown,
    replace: boolean,
): Record<string, unknown> {
    const preserve = replace == false && toOpenCodeMcpEntry(previous) != null;
    const next: Record<string, unknown> = preserve == true
        ? { ...(previous as Record<string, unknown>) }
        : {};
    next.type = "local";
    next.command = [entry.command, ...entry.args];
    if(Object.keys(entry.env).length > 0) {
        next.environment = { ...entry.env };
    }
    else {
        delete next.environment;
    }
    return next;
}

function detectFormattingOptions(text: string): FormattingOptions {
    const eol = text.includes("\r\n") == true ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    for(const line of lines) {
        if(line.trim() === "") {
            continue;
        }
        const match = /^([ \t]+)\S/.exec(line);
        if(match == null) {
            continue;
        }
        if(match[1].startsWith("\t") == true) {
            return { insertSpaces: false, tabSize: 1, eol: eol };
        }
        return { insertSpaces: true, tabSize: match[1].length, eol: eol };
    }
    return { insertSpaces: true, tabSize: 2, eol: eol };
}

function readExistingText(filePath: string): string {
    if(fs.existsSync(filePath) == false) {
        return "";
    }
    return fs.readFileSync(filePath, "utf8");
}

/**
 * OpenCode global MCP config (`opencode.json` / `opencode.jsonc`).
 * Uses `jsonc-parser` so comments, trailing commas, and indentation survive updates.
 */
export function createOpenCodeTarget(options: OpenCodeTargetOptions = {}): ConfigTarget {
    const configDir = opencodeConfigDir(options);
    const configPath = opencodeConfigPath({ configDir: configDir });
    const executable = options.executable !== undefined ? options.executable : findExecutable("opencode");
    const detected = executable != null
        || fs.existsSync(configPath) == true
        || fs.existsSync(configDir) == true;

    return {
        id: "opencode",
        label: "OpenCode",
        location: configPath,
        detected: detected,

        readEntries(): Record<string, McpServerEntry> {
            const text = readExistingText(configPath);
            const root = parseJsoncObject(configPath, text);
            const mcpNode = findMcpNode(configPath, root);
            const entries: Record<string, McpServerEntry> = Object.create(null);
            if(mcpNode == null) {
                return entries;
            }
            const rawMcp = getNodeValue(mcpNode) as Record<string, unknown>;
            for(const [name, value] of Object.entries(rawMcp)) {
                const entry = toOpenCodeMcpEntry(value);
                if(entry != null) {
                    entries[name] = entry;
                }
            }
            return entries;
        },

        hasEntry(name: string): boolean {
            const text = readExistingText(configPath);
            const root = parseJsoncObject(configPath, text);
            const mcpNode = findMcpNode(configPath, root);
            return hasObjectProperty(mcpNode, name);
        },

        writeEntry(name: string, entry: McpServerEntry, writeOptions?: { replace?: boolean }) {
            updateConfigFile(configPath, (contents) => {
                const baseText = contents.trim() === "" ? "{}\n" : contents;
                const root = parseJsoncObject(configPath, baseText);
                const mcpNode = findMcpNode(configPath, root);
                const previousNode = mcpNode != null ? findNodeAtLocation(mcpNode, [name]) : undefined;
                const previous = previousNode != null ? getNodeValue(previousNode) : undefined;
                const nextValue = buildOpenCodeValue(entry, previous, writeOptions?.replace === true);
                const formattingOptions = detectFormattingOptions(baseText);
                const edits = modify(baseText, ["mcp", name], nextValue, { formattingOptions: formattingOptions });
                let updated = applyEdits(baseText, edits);
                const eol = formattingOptions.eol ?? "\n";
                if(updated.endsWith("\n") == false) {
                    updated += eol;
                }
                return updated;
            });
            return { status: "written" as const, detail: configPath };
        },

        removeEntry(name: string) {
            if(fs.existsSync(configPath) == false) {
                return { status: "written" as const, detail: configPath };
            }
            updateConfigFile(configPath, (contents) => {
                if(contents.trim() === "") {
                    return contents;
                }
                const root = parseJsoncObject(configPath, contents);
                const mcpNode = findMcpNode(configPath, root);
                if(hasObjectProperty(mcpNode, name) == false) {
                    return contents;
                }
                const formattingOptions = detectFormattingOptions(contents);
                const edits = modify(contents, ["mcp", name], undefined, { formattingOptions: formattingOptions });
                let updated = applyEdits(contents, edits);
                const eol = formattingOptions.eol ?? "\n";
                if(updated.endsWith("\n") == false) {
                    updated += eol;
                }
                return updated;
            });
            return { status: "written" as const, detail: configPath };
        },
    };
}
