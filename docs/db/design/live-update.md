# Live update of running servers

Status: both stages implemented 2026-11-13, unreleased. Code: `src/modules/session-server.ts` (stage 1), `src/modules/live/` (stage 2). Applies to all four kinds (`db`, `ssh`, `wsl`, `s3`) in catalog mode.

## Problem

A running server keeps what it loaded at startup: the catalog snapshot and the code. After adding a connection or updating the runtime, every open AI session must be reconnected by hand ([registration design](registration.md), "Clients must reconnect to load a changed startup snapshot"). With one process per kind per session, a machine with 21 sessions has 42 servers to reconnect.

Two changes remove the reconnect, built and released in this order:

1. **Catalog reload**: a running server picks up added, changed and removed connections.
2. **Version switch**: a running server replaces its own code after a runtime update, inside the same process.

Stage 1 comes first: it is the more frequent need, it needs no code replacement, and it proves the part both stages share (telling the client about new tools and instructions).

## Shared: telling the client

A client reads the tool list and the instructions once, at `initialize`.

- **Tools.** `McpServer` already declares `tools.listChanged` and sends `notifications/tools/list_changed` when a tool is registered or removed after connecting. A client that ignores the notification keeps its old list: a removed tool answers with an error naming the removed connection, and new tools appear after its next reconnect.
- **Instructions.** They cannot be re-sent. The server keeps the text the client received and, when the current text differs, prepends a short notice to the next tool result, once: what changed (connections added, removed, changed; or the new version) and the current connection list. `<kind>_catalog_status` always reports the live state.
- The instructions line "Catalog changes require reconnecting this server" becomes "Catalog changes apply while running; the next tool result says when they did".

## Stage 1: catalog reload

`createCatalogServer` ([session-server.ts](../../../src/modules/session-server.ts)) changes from one immutable snapshot to a set of loaded connections that can be reconciled against the file.

- **Noticing.** Compare `registry.json`'s mtime and size before each tool call (one `statSync`), and on an unreferenced timer for an idle server. Only a change triggers a read.
- **Reconciling.** Read with the existing `readCatalog` and compare each connection's `env` with the loaded one.
    - Unchanged: untouched. Its pool, sessions and tunnel stay open.
    - Added: `create`, then register its tools.
    - Removed: remove its tools at once, then shut its resource down when its running calls have finished.
    - Changed: handled as removed plus added, under the same name.
- **A bad read never unloads anything.** A missing file, invalid JSON or an unsupported version keeps the loaded connections and is reported in `problems`; the next change is read again. The same holds for one connection that fails `create`: it is listed under `skipped`, and the previous version of that connection, if any, stays loaded.
- **Still read-only.** The server takes no lock and writes nothing, as before.
- **Zero connections.** A server whose last connection was removed keeps running with only the status tool. Setup removes the client entry, so the next session does not start it.

What changes for the operator: a catalog edit takes effect in open sessions without a reconnect. A tightened policy (`readonly`) applies at the next call; a new connection's tools become visible to an agent that was started before it existed. Tool calls stay behind the client's own permission prompts.

## Stage 2: version switch

Follows `dev-mcp-server` → "Stdio servers: switching a running server to a new version in place". Project-specific decisions:

- **Noticing.** The server is started as `node <runtime>/lib/<kind>.js --catalog` from an installed package. Re-read the runtime `package.json` version when its mtime changes, at the same two moments as the catalog check. A linked development checkout never switches (its version does not change on rebuild).
- **Entry.** `lib/<kind>-takeover.js`, a second tsup entry per kind that exports only `takeover(input)`. Bundles are 260-380 KB without dependencies, so four more are acceptable. Imported as `<kind>-takeover.js?v=<version>`.
- **When.** Only while the server is idle: no tool call running and no open SSH/WSL session. Sessions are reaped after 15 idle minutes, so a switch is delayed, never forced. Requests that arrive while the new code loads are held.
- **Stdin.** The SDK's `StdioServerTransport` cannot hand over its listeners, so the server uses its own transport with `hold()` and `release()`: `release()` removes the stdin listeners, the timers and the process signal handlers of the old code and returns the held lines and any half-read line.
- **Initialized state.** The old server keeps the client's `initialize` request. The new server replays it and the `initialized` notification to itself and discards the reply, so no private SDK state is touched.
- **What is carried over.** Nothing that holds a socket. Database pools and S3 clients are idle at the switch and are reopened lazily by the new code. Carried: the instructions text the client holds. S3 list cursors issued before a switch expire, as they do on a restart.
- **Dependencies.** The new bundle imports its dependencies by bare specifier, so the module cache returns the ones the old code already loaded. A release that needs a newer dependency API than the running one loaded is only picked up by a reconnect; say so in its notes.
- **Failure.** Before `release()`: the old server keeps serving, answers the held lines and skips that version. After `release()`: the process exits and the client shows a crashed server.
- **Old versions.** Servers up to 0.5.x have no watcher and still need one reconnect; the first version containing the watcher is the first that can switch.
- **Other processes.** The setup menu (`lib/cli.js`) is not hot-swapped in place; instead, it delegates to the installed runtime's `lib/cli.js` at startup whenever the runtime is newer than the running launcher, and reopens in the new runtime's `lib/cli.js` immediately after an in-CLI runtime install or update.

```ts
interface TakeoverInput {
    protocol: 1;
    kind: McpKind;
    fromVersion: string;
    initialize?: JSONRPCMessage;             // the client's initialize request, replayed by the new server
    state: {
        clientInstructions: string;          // the instructions text the client received
    };
    release(): { held: string[]; partial: string };
}
```

Each switch leaves the old bundle's modules in memory (ESM cannot unload). The server logs the switch with its pid and both versions.

## Tests

- Stage 1, in-process: edit a temporary catalog under a connected server; check the tool list, the `list_changed` notification, the one-time notice, that an unchanged connection keeps its resource, that a call running on a removed connection completes, and that a truncated file unloads nothing.
- Stage 2, two builds as installed: start the old build the way a client does, install the new one under it, send requests during the switch; check one process remains, every request is answered, and a switch is deferred while a session is open and skipped after a failed load.

## Decisions

- A changed connection (same name, new settings) closes its open SSH/WSL sessions at once, so the new settings apply immediately; the next call on a closed session reports it as ended (2026-11-13).
- An idle server checks the catalog and the runtime version every 30 seconds; a tool call always checks first (2026-11-13).
