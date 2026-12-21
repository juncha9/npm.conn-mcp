import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { KINDS } from "./types";
import type { McpKind, McpServerEntry } from "./types";

export interface LaunchCommand { command: string; args: string[] }
export interface GlobalRuntime extends LaunchCommand {
    version: string;
    linked: boolean;
    source?: "managed" | "global";
    prefix?: string;
}

/** One package carries the menu and every kind's server. */
export const PACKAGE_NAME = "conn-mcp";
const binary = (command: string) => command.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
const posixPath = (value: string | undefined) => value?.replace(/\\/g, "/") ?? "";
const isNode = (command: string) => /^(node|nodejs)(\.exe)?$/.test(binary(command));
const isCurrentScript = (script: string | undefined, kind: McpKind) => posixPath(script).endsWith(`/node_modules/conn-mcp/lib/${kind}.js`);
const isKindPackageArgument = (argument: string, kind: McpKind) => new RegExp(`^conn-mcp-${kind}(?:@[^\\s]+)?$`).test(argument);

export function runtimePrefix(): string {
    return path.join(process.env.CONN_MCP_HOME ? path.resolve(process.env.CONN_MCP_HOME) : path.join(os.homedir(), ".connmcp"), "runtime");
}

export function runtimeRoot(prefix = runtimePrefix(), platform = process.platform): string {
    return path.join(prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules");
}

export const runtimeInstallCommand = (prefix = runtimePrefix()) => `npm install --global --prefix "${prefix}" ${PACKAGE_NAME}@latest`;

/** Called only from Runtime's "Check for updates", never during menu/server startup. */
export async function latestRuntimeVersion(timeoutMs = 6000): Promise<string | null> {
    try {
        const { stdout } = await promisify(execFile)(process.execPath, [npmCli(), "view", `${PACKAGE_NAME}@latest`, "version", "--json", "--prefer-online", "--fetch-retries=0", "--fetch-timeout=4000"], {
            windowsHide: true, timeout: timeoutMs, maxBuffer: 65_536,
        });
        const version: unknown = JSON.parse(stdout);
        return typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? version : null;
    } catch { return null; }
}

/** Semver precedence, ignoring build metadata; unknown versions are not auto-updated. */
export function runtimeIsOlder(installed: string, current: string): boolean {
    const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    const left = parse(installed), right = parse(current);
    if(!left || !right) return false;
    for(let index = 1; index <= 3; index++) {
        if(BigInt(left[index]) !== BigInt(right[index])) return BigInt(left[index]) < BigInt(right[index]);
    }
    if(!left[4] || !right[4]) return Boolean(left[4] && !right[4]);
    const a = left[4].split("."), b = right[4].split(".");
    for(let index = 0; index < Math.max(a.length, b.length); index++) {
        if(a[index] === b[index]) continue;
        if(a[index] === undefined || b[index] === undefined) return a[index] === undefined;
        const numericA = /^\d+$/.test(a[index]), numericB = /^\d+$/.test(b[index]);
        if(numericA && numericB) return BigInt(a[index]) < BigInt(b[index]);
        if(numericA !== numericB) return numericA;
        return a[index] < b[index];
    }
    return false;
}

/** Recognizes saved direct paths even when an installation has since been moved/deleted. */
export function launchKind(entry: McpServerEntry): McpKind | null {
    for(const kind of KINDS) {
        if(new RegExp(`^conn-mcp-${kind}(?:\\.cmd|\\.exe)?$`).test(binary(entry.command))
            || entry.args.some((arg) => isKindPackageArgument(arg, kind))) return kind;
        if(isNode(entry.command) && isCurrentScript(entry.args[0], kind)) return kind;
    }
    return null;
}

/** Extra flags, shell commands and custom wrappers need individual review. */
export function standardLaunch(entry: McpServerEntry, kind: McpKind): boolean {
    if(launchKind(entry) !== kind) return false;
    const command = binary(entry.command);
    if(isNode(entry.command)) return entry.args.length === 1 && isCurrentScript(entry.args[0], kind);
    if(new RegExp(`^conn-mcp-${kind}(?:\\.cmd|\\.exe)?$`).test(command)) return entry.args.length === 0;
    let args = entry.args;
    if(command === "cmd" || command === "cmd.exe") {
        if(args[0]?.toLowerCase() !== "/c" || !/^npx(?:\.cmd)?$/i.test(args[1] ?? "")) return false;
        args = args.slice(2);
    } else if(!/^npx(?:\.cmd)?$/.test(command)) return false;
    return args.length === 2 && ["-y", "--yes"].includes(args[0]) && isKindPackageArgument(args[1], kind);
}

export function catalogLaunch(entry: McpServerEntry, kind = launchKind(entry)): boolean {
    return !!kind && entry.args.length === 2 && entry.args[1] === "--catalog"
        && standardLaunch({ ...entry, args: entry.args.slice(0, 1) }, kind);
}

export function npmCli(): string {
    const candidates = [
        path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
        path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ];
    if(process.env.npm_execpath && /^(npm|npx)-cli\.js$/.test(path.basename(process.env.npm_execpath))) {
        candidates.unshift(path.join(path.dirname(process.env.npm_execpath), "npm-cli.js"));
    }
    for(const folder of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
        candidates.push(process.platform === "win32" ? path.join(folder, "node_modules", "npm", "bin", "npm-cli.js") : path.join(folder, "npm"));
    }
    for(const file of candidates) {
        try {
            const resolved = fs.realpathSync(file);
            if(resolved.endsWith(".js") && fs.statSync(resolved).isFile()) return resolved;
        } catch { /* Try the next installation; a version-manager shim is not a JS CLI. */ }
    }
    throw new Error("npm was not found. Install Node.js with npm, then reopen configuration.");
}

export const DELEGATED_VERSION_ENV = "CONN_MCP_DELEGATED_VERSION";

/**
 * Detects a real `npm install -g conn-mcp` installation from the running entry script.
 * Excludes `npx` ephemeral caches (`_npx`), symlinks (`npm link`), and project-local `node_modules`
 * by requiring a global bin shim beside `node_modules` (Windows) or in `<prefix>/bin` (POSIX).
 */
export function findNpmGlobalInstall(scriptPath = fileURLToPath(import.meta.url)): { directory: string; prefix: string } | null {
    try {
        const real = fs.realpathSync(scriptPath);
        const libDirectory = path.dirname(real);
        const packageDirectory = path.dirname(libDirectory);
        const modulesDirectory = path.dirname(packageDirectory);
        if(path.basename(libDirectory) !== "lib"
            || path.basename(packageDirectory) !== PACKAGE_NAME
            || path.basename(modulesDirectory) !== "node_modules"
            || real.split(/[\\/]/).includes("_npx")
            || fs.lstatSync(packageDirectory).isSymbolicLink() == true) {
            return null;
        }
        const modulesParent = path.dirname(modulesDirectory);
        const bins = ["conn-mcp", "conn-mcp.cmd", "conn-mcp.ps1", "connmcp", "connmcp.cmd", "connmcp.ps1"]
            .map((name) => path.join(modulesParent, name));
        let prefix = modulesParent;
        if(path.basename(modulesParent) === "lib") {
            const posixPrefix = path.dirname(modulesParent);
            bins.push(path.join(posixPrefix, "bin", "conn-mcp"), path.join(posixPrefix, "bin", "connmcp"));
            prefix = posixPrefix;
        }
        const hasGlobalBin = bins.some((bin) => {
            try { return fs.statSync(bin).isFile(); }
            catch { return false; }
        });
        if(hasGlobalBin == false) {
            return null;
        }
        return { directory: packageDirectory, prefix };
    }
    catch {
        return null;
    }
}

function readInstalledEntry(directory: string, entryFile: string, source: "managed" | "global", prefix: string): GlobalRuntime | null {
    try {
        const metadata = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
        const script = path.join(directory, "lib", entryFile);
        if(metadata.name !== PACKAGE_NAME || typeof metadata.version !== "string" || fs.statSync(script).isFile() == false) {
            return null;
        }
        // Preserve the Node alias and package link; the runtime prefix is independent of Node versions.
        return { command: process.execPath, args: [script], version: metadata.version, linked: fs.lstatSync(directory).isSymbolicLink(), source, prefix };
    }
    catch {
        return null;
    }
}

function findInstalledEntry(entryFile: string, root?: string, scriptPath?: string): GlobalRuntime | null {
    const managed = readInstalledEntry(path.join(root ?? runtimeRoot(), PACKAGE_NAME), entryFile, "managed", root == null ? runtimePrefix() : path.dirname(root));
    if(managed != null || root != null) {
        return managed;
    }
    const globalInstall = findNpmGlobalInstall(scriptPath);
    if(globalInstall == null) {
        return null;
    }
    return readInstalledEntry(globalInstall.directory, entryFile, "global", globalInstall.prefix);
}

export function findGlobalRuntime(kind: McpKind, root?: string, scriptPath?: string): GlobalRuntime | null {
    return findInstalledEntry(`${kind}.js`, root, scriptPath);
}

export function findGlobalCliRuntime(root?: string, scriptPath?: string): GlobalRuntime | null {
    return findInstalledEntry("cli.js", root, scriptPath);
}

/** Prevents re-delegation loops when a runtime package's manifest version disagrees with its bundled cli.js. */
export function isNewerCliRuntime(
    runtime: GlobalRuntime | null,
    currentVersion: string,
    delegatedVersion = process.env[DELEGATED_VERSION_ENV]
): runtime is GlobalRuntime {
    if(runtime == null) {
        return false;
    }
    if(runtimeIsOlder(currentVersion, runtime.version) == false) {
        return false;
    }
    if(delegatedVersion === runtime.version) {
        return false;
    }
    return true;
}

async function runNpm(argumentsList: string[], failure: string, retry: string): Promise<void> {
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
        await promisify(execFile)(process.execPath, [npmCli(), ...argumentsList], {
            windowsHide: true, timeout: 180000, maxBuffer: 1024 * 1024, signal: cancellation.signal, cwd: os.homedir(),
        });
    } catch(error) {
        if(cancellation.signal.aborted) throw new Error("conn-mcp runtime installation cancelled.");
        const stderr = (error as { stderr?: unknown }).stderr;
        const detail = stripVTControlCharacters(typeof stderr === "string" ? stderr : error instanceof Error ? error.message : "")
            .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().split(/\r?\n/).slice(-6).map((line) => line.slice(0, 500)).join("\n");
        throw new Error(`${failure} Run ${retry} in your terminal and retry.${detail ? `\n\n${detail}` : ""}`);
    } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
    }
}

/** Management-only. No npm process is started by a configured MCP server. */
export async function installGlobalRuntime(target?: { source?: "managed" | "global"; prefix?: string }): Promise<void> {
    const prefix = target?.prefix ?? runtimePrefix();
    const retry = target?.source === "global" ? `npm install -g ${PACKAGE_NAME}@latest` : runtimeInstallCommand(prefix);
    await runNpm(["install", "--global", "--prefix", prefix, "--prefer-online", "--no-fund", "--no-audit", `${PACKAGE_NAME}@latest`],
        "conn-mcp runtime installation failed.", retry);
}

/** Forms use an installed runtime; the bare command is only a not-yet-installed draft. */
export function launchCommand(kind: McpKind): LaunchCommand {
    const runtime = findGlobalRuntime(kind);
    return runtime ? { command: runtime.command, args: [...runtime.args] } : { command: `conn-mcp-${kind}`, args: [] };
}
