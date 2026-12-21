import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { McpKind } from "../registration/types";
import { CATALOG_CHECK_INTERVAL_MS } from "../session-server";
import { LineTransport, type Handoff } from "./line-transport";

/**
 * Running catalog servers switch to a newly installed runtime inside the same process, so open
 * AI sessions get the new code without a reconnect. Design: docs/db/design/live-update.md.
 *
 * The old process notices the install, waits until it is idle, holds incoming lines and imports
 * `lib/<kind>-takeover.js?v=<version>`. The new code builds its server (everything that can fail),
 * then calls `release()` once: the old side detaches from stdin, timers and process events and
 * hands over the held lines. A failure before `release()` leaves the old server serving and skips
 * that version; a failure after it ends the process.
 */

/** Bumped when TakeoverInput changes shape; a new version keeps accepting every older one in use. */
export const TAKEOVER_PROTOCOL = 1;

export interface TakeoverInput {
    protocol: 1;
    kind: McpKind;
    fromVersion: string;
    /** The client's initialize request, replayed by the new server so it starts initialized. */
    initialize?: JSONRPCMessage;
    state: { clientInstructions: string };
    /** Called once, when the new server is ready: the old one stops reading and returns what it held. */
    release(): Handoff;
}

export interface CatalogInstance {
    server: McpServer;
    connectionCount: number;
    clientInstructions: string;
    busy(): boolean;
    shutdown(): void | Promise<void>;
}

export interface ServeOptions<I extends CatalogInstance> {
    kind: McpKind;
    version: string;
    /** Builds the server; a replacing server is given what the client already holds. */
    create(live: { clientInstructions?: string; notice?: string }): I;
    log(level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void;
    /** A kind's last-resort repair on an uncaught exception; returns fields for the log line. */
    onUncaught?(instance: I, error: unknown): Record<string, unknown> | void;
    shutdownDeadlineMs?: number;
    /** The installed package whose version is watched; defaults to the folder above this bundle. */
    packageRoot?: string;
    checkIntervalMs?: number;
    input?: NodeJS.ReadableStream & import("node:stream").Readable;
    output?: import("node:stream").Writable;
    exit?(code: number): void;
}

interface Adoption<I> { instance: I; handoff: Handoff; initialize?: JSONRPCMessage }

/** ServeOptions.log over a kind's structured logger. */
export function loggerSink(logger: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
    error(error: unknown, message: string, meta?: Record<string, unknown>): void;
}): ServeOptions<CatalogInstance>["log"] {
    return (level, message, meta) => {
        if(level === "error") logger.error(undefined, message, meta);
        else logger[level](message, meta);
    };
}

const defaultPackageRoot = (): string => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A package under node_modules was installed; anything else is a linked checkout, rebuilt in place. */
function isInstalled(root: string): boolean {
    try { return fs.realpathSync(root).split(/[\\/]/).includes("node_modules"); }
    catch { return false; }
}

function manifestSignature(file: string): string {
    try {
        const stat = fs.statSync(file);
        return `${stat.mtimeMs}:${stat.size}`;
    } catch { return "missing"; }
}

function manifestVersion(file: string): string | null {
    try {
        const version = (JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown }).version;
        return typeof version === "string" ? version : null;
    } catch { return null; }
}

/** Serves a catalog server on stdio until the client goes away, switching to new installs on the way. */
export async function serveCatalog<I extends CatalogInstance>(options: ServeOptions<I>, adoption?: Adoption<I>): Promise<void> {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const exit = options.exit ?? ((code: number) => process.exit(code));
    const instance = adoption?.instance ?? options.create({});
    const transport = new LineTransport(input, output, adoption?.handoff);

    // Every process-level listener goes through `listen`, so a switch can take all of them off.
    const removers: Array<() => void> = [];
    const listen = (emitter: NodeJS.EventEmitter, event: string, listener: (...args: never[]) => void) => {
        emitter.on(event, listener as (...args: unknown[]) => void);
        removers.push(() => emitter.off(event, listener as (...args: unknown[]) => void));
    };

    let shuttingDown = false;
    const shutdown = (reason: string) => {
        if(shuttingDown) return;
        shuttingDown = true;
        options.log("info", "shutting down", { reason });
        // Pools wait for sockets to close, and through a tunnel that is gone they may never.
        setTimeout(() => {
            options.log("warn", "shutdown did not finish in time; exiting anyway", { deadline_ms: options.shutdownDeadlineMs ?? 5000 });
            exit(0);
        }, options.shutdownDeadlineMs ?? 5000).unref();
        void Promise.resolve().then(() => instance.shutdown())
            .catch(error => options.log("error", "shutdown failed", { error: error instanceof Error ? error.message : String(error) }))
            .finally(() => { void instance.server.close().catch(() => {}).finally(() => exit(0)); });
    };

    // An MCP client does not restart a dead server, so a stray failure is logged and the server stays up.
    listen(process, "uncaughtException", ((error: unknown) => {
        const extra = options.onUncaught?.(instance, error) ?? {};
        options.log("error", "uncaught exception; the server keeps running", { error: error instanceof Error ? error.message : String(error), ...extra });
    }) as never);
    listen(process, "unhandledRejection", ((reason: unknown) => {
        options.log("error", "unhandled rejection; the server keeps running", { error: reason instanceof Error ? reason.message : String(reason) });
    }) as never);
    listen(process, "SIGINT", (() => shutdown("SIGINT")) as never);
    listen(process, "SIGTERM", (() => shutdown("SIGTERM")) as never);
    // stdin ending is the one signal every client sends, by dying if not deliberately.
    listen(input, "end", (() => shutdown("stdin-end")) as never);
    listen(input, "close", (() => shutdown("stdin-close")) as never);
    listen(output, "error", (() => shutdown("stdout-error")) as never);

    // Version watch: only an installed package changes under a running process.
    const root = options.packageRoot ?? defaultPackageRoot();
    const manifest = path.join(root, "package.json");
    const watching = isInstalled(root);
    const skipped = new Set<string>();
    let signature = manifestSignature(manifest);
    let pendingVersion: string | null = null;
    let switching = false;
    let timer: NodeJS.Timeout | undefined;

    const detach = (): Handoff => {
        if(timer) clearInterval(timer);
        for(const remove of removers.splice(0)) remove();
        transport.beforeLine = undefined;
        transport.afterResponse = undefined;
        return transport.release();
    };

    const switchTo = async (version: string): Promise<void> => {
        switching = true;
        transport.hold();
        let released = false;
        try {
            const entry = `${pathToFileURL(path.join(root, "lib", `${options.kind}-takeover.js`)).href}?v=${encodeURIComponent(version)}`;
            const module = await import(entry) as { takeover?: (input: TakeoverInput) => Promise<void> };
            if(typeof module.takeover !== "function") throw new Error("The new version has no takeover entry.");
            await module.takeover({
                protocol: TAKEOVER_PROTOCOL, kind: options.kind, fromVersion: options.version,
                initialize: transport.initialize,
                state: { clientInstructions: instance.clientInstructions },
                release: () => {
                    released = true;
                    const handoff = detach();
                    // Idle by now: closing the old connections loses nothing the new server needs.
                    void Promise.resolve().then(() => instance.shutdown()).catch(() => {});
                    return handoff;
                },
            });
            if(!released) throw new Error("The new version returned without taking over.");
            options.log("info", "switched to the installed version", { from: options.version, to: version, pid: process.pid });
        } catch(error) {
            const reason = error instanceof Error ? error.message : String(error);
            if(released) {
                options.log("error", "version switch failed after handover; exiting", { to: version, error: reason });
                exit(1);
                return;
            }
            options.log("warn", "version switch skipped; this server keeps running", { to: version, error: reason });
            skipped.add(version);
            pendingVersion = null;
            switching = false;
            transport.resume();
        }
    };

    /** Looks for a new install; switches when one is waiting and nothing would be cut off. */
    const check = () => {
        if(!watching || switching || shuttingDown) return;
        const next = manifestSignature(manifest);
        if(next !== signature) {
            signature = next;
            const version = manifestVersion(manifest);
            if(version != null && version !== options.version && !skipped.has(version)) pendingVersion = version;
        }
        if(pendingVersion != null && transport.inFlight === 0 && !instance.busy()) void switchTo(pendingVersion);
    };

    await instance.server.connect(transport);
    if(adoption) {
        if(adoption.initialize) {
            transport.replay(adoption.initialize);
            transport.replay({ jsonrpc: "2.0", method: "notifications/initialized" });
        }
        transport.resume();
        instance.server.sendToolListChanged();
    }
    transport.beforeLine = check;
    transport.afterResponse = check;
    timer = setInterval(check, options.checkIntervalMs ?? CATALOG_CHECK_INTERVAL_MS);
    timer.unref();

    // The pid is what an operator needs to find this server among a client's processes.
    options.log("info", adoption ? "mcp server took over on stdio" : "mcp server ready on stdio", {
        version: options.version, pid: process.pid, connections: instance.connectionCount, watching_installs: watching,
    });
}

/** The new side of a switch: build first, then release the old server and serve its stdin. */
export async function adoptCatalog<I extends CatalogInstance>(input: TakeoverInput, options: ServeOptions<I>): Promise<void> {
    if(input.protocol !== TAKEOVER_PROTOCOL || input.kind !== options.kind) throw new Error(`Unsupported takeover: protocol ${input.protocol}, kind ${input.kind}.`);
    const instance = options.create({
        clientInstructions: input.state.clientInstructions,
        notice: `The conn-mcp ${options.kind.toUpperCase()} server was updated from ${input.fromVersion} to ${options.version} while this session was open. The tool list was re-sent; earlier tool descriptions may be out of date.`,
    });
    let handoff: Handoff;
    try { handoff = input.release(); }
    catch(error) {
        await Promise.resolve().then(() => instance.shutdown()).catch(() => {});
        throw error;
    }
    try { await serveCatalog(options, { instance, handoff, initialize: input.initialize }); }
    catch(error) {
        options.log("error", "the new server failed after handover; exiting", { error: error instanceof Error ? error.message : String(error) });
        (options.exit ?? ((code: number) => process.exit(code)))(1);
    }
}
