import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { updateConfigFile } from "./config-file";
import { CLIENT_LABELS, KINDS } from "./types";
import { findGlobalCliRuntime, findGlobalRuntime, installGlobalRuntime, latestRuntimeVersion, launchKind, runtimeInstallCommand, standardLaunch, catalogLaunch } from "./runtime";
import type { GlobalRuntime } from "./runtime";
import { checkConnections, checkStartup } from "./startup-check";
import type { RegistrationPrompter } from "./prompter";
import { defaultCatalogPath, maxConnectionNameLength } from "./catalog";
import type { ClientId, ConfigTarget, ConfigWriteResult, McpKind, McpServerEntry } from "./types";

interface Connection {
    kind: McpKind;
    entry: McpServerEntry | null;
    /** Hashes of the last applied owned fields, never extra client-specific options. */
    applied: Partial<Record<ClientId, string>>;
    replacement?: string;
}
export interface RegistryState {
    version: 1 | 2;
    /** Only new catalogs opt in; older v2 catalogs keep their per-kind choices. */
    defaultMode?: "catalog" | "individual";
    clients: ClientId[];
    connections: Record<string, Connection>;
    sessions?: Partial<Record<McpKind, { mode: "catalog" | "individual"; entry: McpServerEntry; applied: Partial<Record<ClientId, string>> }>>;
}
export const sessionName = (kind: McpKind): string => `connmcp_${kind}`;
export interface SessionPlan {
    kind: McpKind;
    mode: "catalog" | "individual";
    expected: string;
    entry: McpServerEntry;
    names: string[];
    custom: string[];
    changes: { client: ClientId; add: string[]; remove: string[]; review: string[] }[];
}
export interface SyncResult {
    client: ClientId;
    name: string;
    status: "synced" | "removed" | "pending" | "conflict" | "error";
    detail: string;
    kind?: McpKind;
    /** Logical connections represented by this service entry, including a bundle. */
    connections?: string[];
    waitingFor?: "runtime" | "session" | "connections" | "rename";
}
export interface ImportCandidate { client: ClientId; name: string; kind: McpKind; entry: McpServerEntry }
export interface RegistrationPlan {
    imports: ImportCandidate[];
    conflicts: string[];
    errors: string[];
}

const own = (value: object, key: string) => Object.hasOwn(value, key);
const record = (value: unknown): value is Record<string, unknown> => value != null && typeof value === "object" && !Array.isArray(value);
const validEntry = (value: unknown): value is McpServerEntry => record(value)
    && typeof value.command === "string" && Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string")
    && record(value.env) && Object.values(value.env).every((item) => typeof item === "string");

export class RegistryError extends Error {}

export const nameInUse = (name: string) => `The name ${name} is already in use, or still being removed from an AI service. Nothing was changed; choose another name, or open the setup menu (conn-mcp) to edit it or run Sync.`;

export function entryHash(entry: McpServerEntry): string {
    return createHash("sha256").update(JSON.stringify([entry.command, entry.args, Object.entries(entry.env).sort(([a], [b]) => a.localeCompare(b))])).digest("hex");
}

/** Field names only: command arguments and environment values may contain secrets. */
export function differingFields(entries: McpServerEntry[]): string[] {
    if(entries.length < 2) return [];
    const fields: string[] = [];
    if(new Set(entries.map((entry) => entry.command)).size > 1) fields.push("command");
    if(new Set(entries.map((entry) => JSON.stringify(entry.args))).size > 1) fields.push("args");
    for(const key of new Set(entries.flatMap((entry) => Object.keys(entry.env)))) {
        if(new Set(entries.map((entry) => own(entry.env, key) ? entry.env[key] : undefined)).size > 1) fields.push(`env.${key}`);
    }
    return fields;
}

export function describeDifferences(entries: McpServerEntry[]): string {
    const fields = differingFields(entries);
    if(fields.length && fields.every((field) => /^env\.(DB|SSH|WSL|S3)_DESCRIPTION$/.test(field))) return "Only the description differs; connection settings match.";
    return `Different fields: ${fields.map((field) => field.replace(/^env\./, "").replace(/[\x00-\x1f\x7f]/g, " ")).join(", ")}.`;
}

export function entryKind(entry: McpServerEntry): McpKind | null {
    return launchKind(entry);
}

export function defaultRegistryPath(): string {
    return defaultCatalogPath();
}

/** One local catalog, created by any standalone package. The launcher is never invoked. */
export class Registry {
    readonly file: string;
    private observedText: string | null | undefined;
    private backupCaptured = false;
    constructor(readonly targets: ConfigTarget[], file = defaultRegistryPath(), readonly runtimeOptions: {
        find?: (kind: McpKind) => GlobalRuntime | null;
        findCli?: () => GlobalRuntime | null;
        install?: () => Promise<void>;
        check?: typeof checkStartup;
        latest?: () => Promise<string | null>;
    } = {}) { this.file = file; }

    globalRuntime(kind: McpKind): GlobalRuntime | null { return (this.runtimeOptions.find ?? findGlobalRuntime)(kind); }

    cliRuntime(): GlobalRuntime | null { return (this.runtimeOptions.findCli ?? findGlobalCliRuntime)(); }

    /** The installed conn-mcp package, whichever kind is asked: one package carries them all. */
    installedRuntime(): GlobalRuntime | null { return this.globalRuntime("db"); }

    latestRuntime(): Promise<string | null> { return (this.runtimeOptions.latest ?? latestRuntimeVersion)(); }

    isSessionMode(kind: McpKind, state = this.read()): boolean { return state.version === 2 && (state.sessions?.[kind]?.mode ?? state.defaultMode) === "catalog"; }

    kindForName(name: string, state = this.read()): McpKind | undefined {
        return own(state.connections, name) ? state.connections[name].kind : KINDS.find(kind => sessionName(kind) === name && (state.sessions?.[kind] || this.isSessionMode(kind, state)));
    }

    private validateName(kind: McpKind, name: string): void {
        if(!/^[A-Za-z0-9_-]+$/.test(name) || name.length > maxConnectionNameLength(kind)) throw new RegistryError(`Connection names must use 1-${maxConnectionNameLength(kind)} ASCII letters, digits, underscores or hyphens for ${kind.toUpperCase()}. Rename this connection before saving.`);
        if(KINDS.some(value => sessionName(value) === name)) throw new RegistryError("Names connmcp_db, connmcp_ssh, connmcp_wsl and connmcp_s3 are reserved for session servers. Choose another name.");
    }

    sessionEntry(kind: McpKind): McpServerEntry {
        if(path.basename(this.file) !== "registry.json") throw new RegistryError("Session mode requires a catalog named registry.json in the conn-mcp catalog directory.");
        const runtime = this.requireRuntime(kind);
        const env: Record<string, string> = {};
        if(process.env.CONN_MCP_HOME || path.resolve(this.file) !== path.resolve(defaultCatalogPath())) env.CONN_MCP_HOME = path.dirname(path.resolve(this.file));
        return { command: runtime.command, args: [...runtime.args, "--catalog"], env };
    }

    planSession(kind: McpKind, mode: "catalog" | "individual"): SessionPlan {
        return this.sessionPlan(kind, mode, this.read());
    }

    private sessionPlan(kind: McpKind, mode: "catalog" | "individual", state: RegistryState): SessionPlan {
        const names = Object.entries(state.connections).filter(([, item]) => item.kind === kind && item.entry).map(([name]) => name);
        for(const name of names) this.validateName(kind, name);
        if(own(state.connections, sessionName(kind))) throw new RegistryError("Rename the connection using the reserved session server name before switching modes.");
        const entry = mode === "catalog" ? this.sessionEntry(kind) : state.sessions?.[kind]?.entry
            ?? (this.isSessionMode(kind, state) && this.globalRuntime(kind) ? this.sessionEntry(kind) : undefined);
        if(!entry) throw new RegistryError("This kind has no session server to switch back from.");
        const changes = state.clients.map(client => {
            const target = this.targets.find(item => item.id === client);
            const add = mode === "catalog" ? (names.length ? [sessionName(kind)] : []) : names;
            const remove = mode === "catalog" ? Object.keys(state.connections).filter(name => state.connections[name].kind === kind && state.connections[name].applied[client]) : [sessionName(kind)];
            const review: string[] = [];
            try {
                if(!target) throw new Error();
                const actual = target.readEntries();
                for(const name of [...new Set([...add, ...remove])]) {
                    const prior = name === sessionName(kind) ? state.sessions?.[kind]?.applied[client] : state.connections[name]?.applied[client];
                    const wanted = mode === "catalog" && name === sessionName(kind) ? entry : mode === "individual" ? state.connections[name]?.entry : null;
                    if((target.hasEntry?.(name) ?? own(actual, name)) && (!actual[name] || entryHash(actual[name]) !== prior && (!wanted || entryHash(actual[name]) !== entryHash(wanted)))) review.push(name);
                }
            } catch { review.push("Cannot inspect this service; Sync will retry."); }
            return { client, add, remove, review };
        });
        return { kind, mode, entry, expected: JSON.stringify(state), names, changes, custom: names.filter(name => !standardLaunch(state.connections[name].entry!, kind)) };
    }

    applySession(plan: SessionPlan): SyncResult[] {
        return this.change(state => this.applySessionState(state, plan));
    }

    private applySessionState(state: RegistryState, plan: SessionPlan, checkSnapshot = true): void {
        if(checkSnapshot && JSON.stringify(state) !== plan.expected) throw new RegistryError("The catalog changed since review. Reopen Runtime before switching modes.");
        if(plan.mode === "catalog" && entryHash(this.sessionEntry(plan.kind)) !== entryHash(plan.entry)) throw new RegistryError("The runtime changed since review. Reopen Runtime before switching modes.");
        state.version = 2; state.sessions ??= {};
        state.sessions[plan.kind] = { mode: plan.mode, entry: plan.entry, applied: state.sessions[plan.kind]?.applied ?? {} };
    }

    /** Returns false when a server failed its check, or could not be checked yet. */
    async checkSaved(prompter: RegistrationPrompter, names: string[]): Promise<boolean> {
        const state = this.read();
        let pending = false;
        const entries: { name: string; entry: McpServerEntry; prefixes?: string[]; maskEntries?: McpServerEntry[] }[] = [];
        const sessions = new Set<McpKind>();
        for(const name of new Set(names)) {
            const connection = state.connections[name];
            if(!connection?.entry) continue;
            if(this.isSessionMode(connection.kind, state)) sessions.add(connection.kind);
            else entries.push({ name, entry: connection.entry });
        }
        for(const kind of sessions) {
            const entry = state.sessions?.[kind]?.entry;
            if(!entry) { prompter.write(`Startup check pending for ${sessionName(kind)}: install its runtime from Runtime, then run Sync.\n`); pending = true; continue; }
            entries.push({ name: sessionName(kind), entry,
                prefixes: Object.entries(state.connections).filter(([, item]) => item.kind === kind && item.entry).map(([name]) => `${name}__`),
                maskEntries: Object.values(state.connections).filter(item => item.kind === kind && item.entry).map(item => item.entry!) });
        }
        return await checkConnections(prompter, entries, this.runtimeOptions.check) && !pending;
    }

    /** Installs or updates conn-mcp, which carries every kind; returns the given kind's launch. */
    async installRuntime(kind: McpKind = "db"): Promise<GlobalRuntime> {
        const installed = this.installedRuntime();
        if(installed?.linked) throw new RegistryError("This is a linked development installation. Build or update its source checkout instead.");
        if(this.runtimeOptions.install != null) await this.runtimeOptions.install();
        else await installGlobalRuntime(installed ?? undefined);
        return this.requireRuntime(kind);
    }

    private requireRuntime(kind: McpKind): GlobalRuntime {
        const runtime = this.globalRuntime(kind);
        if(!runtime) throw new RegistryError(`Install the conn-mcp runtime first: ${runtimeInstallCommand()}. Then reopen Runtime.`);
        return runtime;
    }

    read(): RegistryState {
        let text: string;
        try { text = fs.readFileSync(this.file, "utf8"); this.observedText = text; }
        catch(error) {
            if((error as NodeJS.ErrnoException).code === "ENOENT") { this.observedText = null; return { version: 2, defaultMode: "catalog", clients: [], connections: {}, sessions: {} }; }
            throw new RegistryError("Cannot read the conn-mcp registry. Check its permissions.");
        }
        let value: unknown;
        try { value = JSON.parse(text); } catch { throw new RegistryError("Invalid conn-mcp registry JSON; the file was not changed."); }
        if(!record(value) || ![1, 2].includes(value.version as number)) throw new RegistryError("Unsupported conn-mcp registry version; update this MCP package before changing it.");
        if(!Array.isArray(value.clients) || !value.clients.every((id) => typeof id === "string" && own(CLIENT_LABELS, id))
            || new Set(value.clients).size !== value.clients.length || !record(value.connections)) throw new RegistryError("Invalid conn-mcp registry; the file was not changed.");
        for(const [name, connection] of Object.entries(value.connections)) {
            if(!name.trim() || !record(connection) || !KINDS.includes(connection.kind as McpKind)
                || !(connection.entry === null || validEntry(connection.entry)) || !record(connection.applied)
                || Object.entries(connection.applied).some(([id, hash]) => !own(CLIENT_LABELS, id) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
                || (connection.replacement != null && typeof connection.replacement !== "string")) throw new RegistryError("Invalid conn-mcp registry entry; the file was not changed.");
        }
        if(value.version === 2) {
            if(!record(value.sessions) || value.defaultMode !== undefined && !["catalog", "individual"].includes(value.defaultMode as string)) throw new RegistryError("Invalid session server state; the file was not changed.");
            for(const [kind, session] of Object.entries(value.sessions)) {
                if(!KINDS.includes(kind as McpKind) || !record(session) || !["catalog", "individual"].includes(session.mode as string)
                    || !validEntry(session.entry) || !catalogLaunch(session.entry, kind as McpKind) || Object.keys(session.entry.env).some(key => key !== "CONN_MCP_HOME") || !record(session.applied)
                    || Object.entries(session.applied).some(([id, hash]) => !own(CLIENT_LABELS, id) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))) throw new RegistryError("Invalid session server state; the file was not changed.");
                if(own(value.connections, sessionName(kind as McpKind))) throw new RegistryError("A connection uses a reserved session server name; the file was not changed.");
            }
        } else if(value.sessions !== undefined || value.defaultMode !== undefined) throw new RegistryError("Session server state requires registry version 2; the file was not changed.");
        return value as unknown as RegistryState;
    }

    private save(state: RegistryState): void {
        const after = JSON.stringify(state, null, 2) + "\n";
        updateConfigFile(this.file, (before) => {
            if(this.observedText !== undefined && before !== (this.observedText ?? "")) throw new RegistryError("The conn-mcp catalog changed outside this command. Reload it and retry Sync.");
            return after;
        }, { beforeCommit: before => {
            if(before !== null && !this.backupCaptured) {
                updateConfigFile(path.join(path.dirname(this.file), "registry.previous.json"), () => before, { mode: fs.statSync(this.file).mode & 0o777 });
                this.backupCaptured = true;
            }
        } });
        this.observedText = after;
    }

    /** Serializes standalone editors across packages, including their config-file writes. */
    private locked<T>(action: () => T): T {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const lock = this.file + ".lock";
        let descriptor: number;
        try { descriptor = fs.openSync(lock, "wx", 0o600); }
        catch(error) {
            if((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            // A killed CLI cannot release its lock. Only reclaim a lock whose PID is gone.
            let abandoned = false;
            try {
                const pid = Number(fs.readFileSync(lock, "utf8"));
                if(Number.isSafeInteger(pid) && pid > 0) {
                    try { process.kill(pid, 0); } catch(probe) { abandoned = (probe as NodeJS.ErrnoException).code === "ESRCH"; }
                }
            } catch { /* Another editor may still be creating it. */ }
            if(!abandoned) throw new RegistryError("Another conn-mcp configuration command is running. Finish it and retry.");
            fs.unlinkSync(lock);
            descriptor = fs.openSync(lock, "wx", 0o600);
        }
        this.backupCaptured = false;
        try { fs.writeFileSync(descriptor, String(process.pid)); return action(); }
        finally { this.backupCaptured = false; fs.closeSync(descriptor); fs.unlinkSync(lock); }
    }

    private change(action: (state: RegistryState) => void, kinds?: McpKind[], onSaved?: () => void): SyncResult[] {
        return this.locked(() => {
            const state = this.read();
            action(state);
            // A new kind inherits the new catalog's default only when its runtime
            // is available. Imported legacy entries stay intact while it is missing.
            for(const kind of KINDS) {
                if(this.isSessionMode(kind, state) && !state.sessions?.[kind]
                    && Object.values(state.connections).some(item => item.kind === kind && item.entry) && this.globalRuntime(kind)) {
                    state.sessions ??= {};
                    state.sessions[kind] = { mode: "catalog", entry: this.sessionEntry(kind), applied: {} };
                }
            }
            // Persist desired state before touching any client: failures remain retryable.
            this.save(state);
            onSaved?.();
            return this.reconcile(state, true, kinds);
        });
    }

    register(clients: ClientId[], expected?: ClientId[], imports: ImportCandidate[] = []): SyncResult[] {
        if(clients.some((id) => !own(CLIENT_LABELS, id))) throw new RegistryError("Unknown AI service.");
        return this.change((state) => {
            if(expected && JSON.stringify(state.clients) !== JSON.stringify(expected)) throw new RegistryError("Registration changed in another command. Reopen Register before applying.");
            const grouped = new Map<string, ImportCandidate[]>();
            for(const candidate of imports) grouped.set(candidate.name, [...grouped.get(candidate.name) ?? [], candidate]);
            for(const [name, candidates] of grouped) {
                if(own(state.connections, name)) throw new RegistryError("The shared catalog changed since review. Reopen Register or Import before applying.");
                const chosen = candidates[0];
                this.validateName(chosen.kind, name);
                const applied: Partial<Record<ClientId, string>> = {};
                for(const candidate of candidates) {
                    if(!clients.includes(candidate.client) || candidate.kind !== chosen.kind || entryKind(candidate.entry) !== chosen.kind
                        || entryHash(candidate.entry) !== entryHash(chosen.entry)) throw new RegistryError("Different existing settings need an explicit choice before import.");
                    const actual = this.targets.find((target) => target.id === candidate.client)?.readEntries()[name];
                    if(!actual || entryHash(actual) !== entryHash(candidate.entry)) throw new RegistryError("Existing settings changed since review. Reopen Register or Import before applying.");
                    applied[candidate.client] = entryHash(actual);
                }
                Object.defineProperty(state.connections, name, { value: { kind: chosen.kind, entry: chosen.entry, applied }, enumerable: true, configurable: true, writable: true });
            }
            state.clients = [...new Set(clients)];
        });
    }

    /** Discover without writing. Only unambiguous, previously unmanaged names are batched. */
    planRegistration(clients: ClientId[], kind?: McpKind): RegistrationPlan {
        const state = this.read();
        const { entries, errors } = this.candidates(kind, clients);
        const groups = new Map<string, ImportCandidate[]>();
        for(const entry of entries) groups.set(entry.name, [...groups.get(entry.name) ?? [], entry]);
        const imports: ImportCandidate[] = [];
        const conflicts: string[] = [];
        for(const [name, candidates] of groups) {
            if(own(state.connections, name)) continue; // Never resurrect a pending deletion.
            try { this.validateName(candidates[0].kind, name); } catch { conflicts.push(name); continue; }
            if(new Set(candidates.map((candidate) => entryHash(candidate.entry))).size === 1) imports.push(...candidates);
            else conflicts.push(name);
        }
        return { imports, conflicts, errors };
    }

    write(kind: McpKind, name: string, entry: McpServerEntry, oldName?: string, expected?: string | null): SyncResult[] {
        this.validateName(kind, name);
        if(!validEntry(entry) || entryKind(entry) !== kind || catalogLaunch(entry)) throw new RegistryError("Invalid connection name or MCP entry.");
        return this.change((state) => {
            if(!state.clients.length) throw new RegistryError("Register at least one AI service before saving a connection.");
            const observedName = oldName ?? name;
            const observed = own(state.connections, observedName) ? state.connections[observedName].entry : null;
            if(expected !== undefined && (observed ? entryHash(observed) : null) !== expected) throw new RegistryError("This connection changed while the form was open. Reload it before saving.");
            const previous = own(state.connections, name) ? state.connections[name] : undefined;
            if(previous && previous.kind !== kind) throw new RegistryError(`The name ${name} is already used by another MCP. Choose another name.`);
            if(oldName && oldName !== name && previous) throw new RegistryError(`The name ${name} already exists. Choose another name.`);
            if(oldName && oldName !== name) {
                const old = own(state.connections, oldName) ? state.connections[oldName] : undefined;
                if(!old || old.kind !== kind || !old.entry) throw new RegistryError("The connection changed; reload before renaming it.");
                old.entry = null;
                old.replacement = name;
            }
            Object.defineProperty(state.connections, name, { value: { kind, entry, applied: previous?.applied ?? {} }, enumerable: true, configurable: true, writable: true });
        });
    }

    /**
     * Saves a connection under a name that must not exist at all, not even as a pending deletion, checked under the lock.
     * `onSaved` runs once the catalog holds it: clients are written and the catalog saved again afterwards, so a later step can throw with the connection already saved.
     */
    add(kind: McpKind, name: string, entry: McpServerEntry, onSaved: () => void): SyncResult[] {
        this.validateName(kind, name);
        if(!validEntry(entry) || entryKind(entry) !== kind || catalogLaunch(entry)) throw new RegistryError("Invalid connection name or MCP entry.");
        return this.change((state) => {
            if(!state.clients.length) throw new RegistryError("Register at least one AI service before saving a connection.");
            if(own(state.connections, name)) throw new RegistryError(nameInUse(name));
            Object.defineProperty(state.connections, name, { value: { kind, entry, applied: {} }, enumerable: true, configurable: true, writable: true });
        }, undefined, onSaved);
    }

    remove(kind: McpKind, name: string, expected?: string | null): SyncResult[] {
        return this.change((state) => {
            const observed = own(state.connections, name) ? state.connections[name].entry : null;
            if(expected !== undefined && (observed ? entryHash(observed) : null) !== expected) throw new RegistryError("This connection changed since it was displayed. Reload it before removing it.");
            if(!own(state.connections, name)) return;
            if(state.connections[name].kind !== kind) throw new RegistryError("This connection belongs to another MCP.");
            state.connections[name].entry = null;
        });
    }

    sync(): SyncResult[] { return this.change(() => {}); }
    inspect(): SyncResult[] { return this.reconcile(this.read(), false); }

    formatResults(results: SyncResult[], prefix = "", paint?: ResultPaint, reviewHint?: string): string {
        return formatResults(results, prefix, { paint, reviewHint,
            connectionCount: Object.values(this.read().connections).filter(item => item.entry).length });
    }

    private reconcile(state: RegistryState, apply: boolean, kinds?: McpKind[]): SyncResult[] {
        const results: SyncResult[] = [];
        // New names must be installed before old names can be removed on that client.
        const active = (kind: McpKind) => Object.entries(state.connections).filter(([, item]) => item.kind === kind && item.entry);
        for(const kind of kinds ?? KINDS) if(this.isSessionMode(kind, state) && active(kind).length && !state.sessions?.[kind]) {
            for(const client of state.clients) results.push({ client, name: sessionName(kind), kind,
                connections: active(kind).map(([name]) => name), status: "pending", waitingFor: "runtime",
                detail: "Install it from Runtime, then run Sync. Your existing entries keep working." });
        }
        const work = [
            ...Object.entries(state.connections).filter(([, connection]) => !kinds || kinds.includes(connection.kind)).map(([name, connection]) => ({ name, connection, bundle: false })),
            ...(kinds ?? KINDS).flatMap(kind => state.sessions?.[kind] ? [{ name: sessionName(kind), bundle: true, connection: { kind, entry: state.sessions[kind]!.entry, applied: state.sessions[kind]!.applied } as Connection }] : []),
        ];
        const wanted = (item: typeof work[number]) => item.bundle ? (this.isSessionMode(item.connection.kind, state) && active(item.connection.kind).length ? item.connection.entry : null)
            : this.isSessionMode(item.connection.kind, state) ? null : item.connection.entry;
        // Install the replacement representation first, then remove the old one.
        work.sort((a, b) => (wanted(a) ? 0 : a.bundle ? 2 : 1) - (wanted(b) ? 0 : b.bundle ? 2 : 1));
        for(const item of work) {
            const { name, connection, bundle } = item;
            const clients = new Set([...state.clients, ...Object.keys(connection.applied) as ClientId[]]);
            for(const client of clients) {
                const desired = state.clients.includes(client) ? wanted(item) : null;
                const previous = connection.applied[client];
                if(!desired && !previous) continue;
                const target = this.targets.find((candidate) => candidate.id === client);
                const report = (status: SyncResult["status"], detail: string, waitingFor?: SyncResult["waitingFor"]) => results.push({ client, name, status, detail,
                    kind: connection.kind, connections: bundle ? active(connection.kind).map(([name]) => name) : [name], ...(waitingFor ? { waitingFor } : {}) });
                if(!target) { report("error", "Service adapter unavailable; use a newer package to retry."); continue; }
                try {
                    const entries = target.readEntries();
                    const actual = own(entries, name) ? entries[name] : undefined;
                    const exists = target.hasEntry?.(name) ?? actual != null;
                    const hash = actual ? entryHash(actual) : undefined;
                    if(desired && hash === entryHash(desired)) {
                        if(apply) connection.applied[client] = hash;
                        report("synced", "Up to date");
                    }
                    else if(!desired && !exists) {
                        if(apply) delete connection.applied[client];
                        report("removed", "Removed");
                    }
                    else if(exists && (!actual || !previous || hash !== previous)) {
                        report("conflict", actual && desired ? describeDifferences([desired, actual])
                            : actual ? "Changed outside conn-mcp; review before removing this entry."
                            : "This name is used by another server type; choose another name.");
                    }
                    else {
                        if(!desired && state.clients.includes(client)) {
                            if(!bundle && this.isSessionMode(connection.kind, state) && active(connection.kind).length) {
                                const session = state.sessions?.[connection.kind];
                                const replacement = entries[sessionName(connection.kind)];
                                if(!session || !replacement || entryHash(replacement) !== entryHash(session.entry) || session.applied[client] !== entryHash(session.entry)) {
                                    report("pending", "Connection entry kept until the session server is applied.", "session"); continue;
                                }
                            }
                            if(bundle && !this.isSessionMode(connection.kind, state) && active(connection.kind).some(([connectionName, value]) => !entries[connectionName] || entryHash(entries[connectionName]) !== entryHash(value.entry!))) {
                                report("pending", "Session entry kept until all connection entries are applied.", "connections"); continue;
                            }
                        }
                        let replacement = connection.replacement && state.connections[connection.replacement];
                        const visited = new Set<string>();
                        while(replacement && !replacement.entry && replacement.replacement && !visited.has(replacement.replacement)) {
                            visited.add(replacement.replacement);
                            replacement = state.connections[replacement.replacement];
                        }
                        if(!desired && state.clients.includes(client) && !this.isSessionMode(connection.kind, state) && replacement && replacement.entry
                            && replacement.applied[client] !== entryHash(replacement.entry)) {
                            report("pending", "Old name kept until the new name is applied.", "rename");
                            continue;
                        }
                        if(!apply) { report("pending", desired ? "Needs applying" : "Needs removal"); continue; }
                        const result = desired ? target.writeEntry(name, desired) : target.removeEntry(name);
                        if(result.status !== "written") { report("error", "Could not write this service's settings. Check its CLI, syntax and permissions."); continue; }
                        // Read back, so success means the requested entry really reached disk.
                        const after = target.readEntries()[name];
                        if(desired ? !after || entryHash(after) !== entryHash(desired) : (target.hasEntry?.(name) ?? after != null)) {
                            report("error", "Settings could not be verified; retry Sync."); continue;
                        }
                        if(desired) connection.applied[client] = entryHash(desired); else delete connection.applied[client];
                        report(desired ? "synced" : "removed", desired ? "Applied" : "Removed");
                    }
                } catch { report("error", "Cannot read or update settings. Check the configuration syntax, CLI and file permissions."); }
                if(apply) this.save(state);
            }
            if(apply && !bundle && !connection.entry && Object.keys(connection.applied).length === 0) delete state.connections[name];
        }
        if(apply) this.save(state);
        return results;
    }

    candidates(kind?: McpKind, clients = this.read().clients): { entries: ImportCandidate[]; errors: string[] } {
        const entries: ImportCandidate[] = [];
        const errors: string[] = [];
        for(const client of clients) {
            const target = this.targets.find((item) => item.id === client);
            try {
                if(!target) throw new RegistryError();
                for(const [name, entry] of Object.entries(target.readEntries())) {
                    const found = entryKind(entry);
                    if(found && !catalogLaunch(entry) && (!kind || found === kind)) entries.push({ client, name, kind: found, entry });
                }
            } catch { errors.push(`${CLIENT_LABELS[client]}: cannot inspect existing entries.`); }
        }
        return { entries, errors };
    }

    importEntry(name: string, chosen: ImportCandidate, reviewed: ImportCandidate[]): SyncResult[] {
        this.validateName(chosen.kind, name);
        if(catalogLaunch(chosen.entry)) throw new RegistryError("Session server entries are not individual connections.");
        return this.change((state) => {
            if(!name.trim()) throw new RegistryError("A connection name is required.");
            const previous = own(state.connections, name) ? state.connections[name] : undefined;
            if(name !== chosen.name && previous) throw new RegistryError("That shared name already exists. Choose a new name to keep both connections.");
            if(previous && previous.kind !== chosen.kind) throw new RegistryError("This name belongs to another MCP. Choose another name.");
            const applied = { ...previous?.applied };
            for(const candidate of reviewed) {
                const target = this.targets.find((item) => item.id === candidate.client);
                const actual = target?.readEntries()[candidate.name];
                if(!actual || entryHash(actual) !== entryHash(candidate.entry)) throw new RegistryError("Settings changed since review; import again.");
                if(candidate.name === name && candidate.kind === chosen.kind) applied[candidate.client] = entryHash(actual);
            }
            Object.defineProperty(state.connections, name, { value: { kind: chosen.kind, entry: chosen.entry, applied }, enumerable: true, configurable: true, writable: true });
        });
    }

    resolve(client: ClientId, name: string, expected: McpServerEntry, useClient: boolean): SyncResult[] {
        return this.change((state) => {
            const sessionKind = KINDS.find(kind => sessionName(kind) === name && state.sessions?.[kind]);
            if(sessionKind) {
                const actual = this.targets.find(item => item.id === client)?.readEntries()[name];
                if(!actual || entryHash(actual) !== entryHash(expected)) throw new RegistryError("Settings changed since review; run Sync again.");
                if(useClient || entryKind(actual) !== sessionKind) throw new RegistryError("Session launches can only be restored from conn-mcp. Keep external settings or rename the conflicting entry manually.");
                state.sessions![sessionKind]!.applied[client] = entryHash(actual);
                return;
            }
            const connection = own(state.connections, name) ? state.connections[name] : undefined;
            const target = this.targets.find((item) => item.id === client);
            const actual = target?.readEntries()[name];
            if(!connection || !actual || entryHash(actual) !== entryHash(expected)) throw new RegistryError("Settings changed since review; run Sync again.");
            if(entryKind(actual) !== connection.kind) throw new RegistryError("This entry runs a different server. Rename it manually before retrying.");
            connection.applied[client] = entryHash(actual);
            if(useClient) {
                if(!state.clients.includes(client)) throw new RegistryError("Register this service before importing its changes.");
                this.validateName(connection.kind, name);
                if(catalogLaunch(actual)) throw new RegistryError("A session server cannot be imported as an individual connection.");
                connection.entry = actual;
                delete connection.replacement;
            }
        });
    }

    target(kind: McpKind): ConfigTarget {
        const registry = this;
        let snapshot: Record<string, McpServerEntry> | undefined;
        const expected = (name: string) => snapshot ? (own(snapshot, name) ? entryHash(snapshot[name]) : null) : undefined;
        const saved = (results: SyncResult[]): ConfigWriteResult => ({ status: "written", detail: registry.formatResults(results, "Saved in the shared conn-mcp catalog.") });
        const prepare = (name: string, entry: McpServerEntry, oldName?: string): McpServerEntry => {
            if(!registry.read().clients.length) throw new RegistryError("Register at least one AI service before saving a connection.");
            const prior = snapshot && own(snapshot, oldName ?? name) ? snapshot[oldName ?? name] : undefined;
            if(prior && !standardLaunch(prior, kind)) return { ...entry, command: prior.command, args: [...prior.args] };
            const runtime = registry.requireRuntime(kind);
            return { ...entry, command: runtime.command, args: [...runtime.args] };
        };
        return {
            id: "registered", detected: true,
            get label() { const clients = registry.read().clients; return clients.length ? clients.map((id) => CLIENT_LABELS[id]).join(" · ") : "No services registered"; },
            location: this.file,
            readEntries: () => {
                const entries = Object.fromEntries(Object.entries(registry.read().connections).filter(([, value]) => value.kind === kind && value.entry).map(([name, value]) => [name, value.entry!]));
                snapshot = structuredClone(entries);
                return entries;
            },
            hasEntry: (name) => own(registry.read().connections, name),
            prepareEntry: prepare,
            writeEntry: (name, entry) => saved(registry.write(kind, name, prepare(name, entry), undefined, expected(name))),
            renameEntry: (oldName, name, entry) => saved(registry.write(kind, name, prepare(name, entry, oldName), oldName, expected(oldName))),
            removeEntry: (name) => saved(registry.remove(kind, name, expected(name))),
        };
    }
}

type ResultPaint = Pick<RegistrationPrompter["paint"], "success" | "warning" | "error" | "dim" | "bold"> & Partial<Pick<RegistrationPrompter["paint"], "accent">>;

export function formatResults(results: SyncResult[], prefix = "", options: { connectionCount?: number; paint?: ResultPaint; reviewHint?: string } = {}): string {
    const plain = (text: string) => text;
    const paint = options.paint ?? { success: plain, warning: plain, error: plain, dim: plain, bold: plain };
    const accent = options.paint?.accent ?? paint.bold;
    const safe = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, " ");
    const lines = prefix ? [paint.bold(prefix)] : [];
    const total = options.connectionCount ?? new Set(results.flatMap(item => item.connections ?? [item.name])).size;
    lines.push(`${paint.dim("  Connections: ")}${accent(String(total))}`);
    const updated = results.filter((item) => item.status === "synced" && item.detail === "Applied").length;
    const unchanged = results.filter((item) => item.status === "synced" && item.detail !== "Applied").length;
    const removed = results.filter((item) => item.status === "removed").length;
    const failed = results.filter(item => item.status === "error");
    const count = (value: number, label: string, tone: "success" | "error" | "dim") => value ? `${accent(String(value))} ${paint[tone](label)}` : paint.dim(`0 ${label}`);
    lines.push(`${paint.dim("  Service entries: ")}${count(updated, "updated", "success")} ${paint.dim("·")} ${count(unchanged, "already up to date", "dim")}${removed ? ` ${paint.dim("·")} ${count(removed, "removed", "success")}` : ""} ${paint.dim("·")} ${count(failed.length, "failed", "error")}`);
    if(!results.length) lines.push(paint.dim("  No shared connections need applying."));
    if(results.length && results.every(item => item.status === "synced" || item.status === "removed")) lines.push(`${paint.success("  OK:")} ${paint.dim("all service entries are up to date.")}`);
    const waiting = results.filter(item => item.status === "pending");
    for(const kind of KINDS) {
        const runtime = waiting.filter(item => item.kind === kind && item.waitingFor === "runtime");
        const kept = waiting.filter(item => item.kind === kind && item.waitingFor === "session");
        if(!runtime.length && !kept.length) continue;
        lines.push(runtime.length ? `\n${paint.warning("Waiting for runtime")} - ${accent(kind.toUpperCase())}` : `\n${paint.warning("Waiting for")} ${accent(sessionName(kind))}`);
        if(runtime.length) lines.push(paint.dim("  Install it from Runtime, then run Sync. Your existing entries keep working."));
        else lines.push(paint.dim("  Resolve this session entry in Sync. Existing connection entries stay until it is ready."));
        const retained = new Map<string, { clients: ClientId[]; names: string[] }>();
        for(const client of new Set(kept.map(item => item.client))) {
            const names = [...new Set(kept.filter(item => item.client === client).map(item => item.name))];
            const key = JSON.stringify([...names].sort());
            const group = retained.get(key);
            if(group) group.clients.push(client);
            else retained.set(key, { clients: [client], names });
        }
        for(const group of retained.values()) {
            const clients = group.clients.map(client => CLIENT_LABELS[client]).join(" · ");
            lines.push(`${paint.dim("  Kept in ")}${paint.bold(clients)}${paint.dim(` until ${sessionName(kind)} is applied: `)}${accent(group.names.map(safe).join(", "))}`);
        }
    }
    for(const [heading, rows, color] of [
        ["Needs review (existing settings kept)", results.filter(item => item.status === "conflict"), paint.warning],
        ["Waiting for Sync", waiting.filter(item => !item.waitingFor || !["runtime", "session"].includes(item.waitingFor)), paint.warning],
        ["Could not finish", failed, paint.error],
    ] as const) {
        if(!rows.length) continue;
        lines.push(`\n${color(`${heading}:`)}`);
        for(const name of new Set(rows.map((item) => item.name))) {
            lines.push(`  ${accent(safe(name))}`);
            for(const row of rows.filter((item) => item.name === name)) lines.push(`    ${row.status === "error" ? paint.error("FAILED ") : ""}${paint.dim(`${CLIENT_LABELS[row.client]}: `)}${safe(row.detail)}`);
        }
    }
    if(results.some(item => item.status === "conflict")) lines.push(paint.dim(`\n${options.reviewHint ?? "Next: open Sync to compare settings and choose which version to use."}`));
    if(failed.length) lines.push(`${paint.dim("\nNext: ")}${paint.error("fix the errors above")}${paint.dim(", then run ")}${accent("Sync")}${paint.dim(" again.")}`);
    return lines.join("\n");
}
