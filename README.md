# conn-mcp

MCP servers for PostgreSQL databases, SSH hosts, Windows Subsystem for Linux (WSL) and S3 buckets, with one setup menu and one shared connection catalog.

Choose Claude Code, Codex, Claude Desktop, Cursor, Antigravity and/or OpenCode once. Connections you save are applied to every registered AI service. Each connection keeps its own credentials and access policy.

Requires **Node.js 22+ and npm**. WSL runs on Windows with an installed Linux distribution.

## Install and set up

Install globally once, then open the setup menu:

```sh
npm install -g conn-mcp
connmcp
```

1. Open **Register**, select the AI services you use, then choose **Apply registration** and confirm the review.
2. Open **Database**, **SSH**, **WSL** or **S3**, add a connection and save it. The kind's screen contains its connections and a Back action; shared settings are in the main menu.
3. Restart or reconnect your AI clients to load the saved connections.

A global `npm install -g conn-mcp` installation is used directly as the MCP server runtime — no extra runtime installation is needed.

You can also run without installing globally:

```sh
npx -y conn-mcp@latest
```

When run from an ephemeral `npx` cache, open **Runtime** and choose **Install conn-mcp** first so saved AI client entries point to a persistent installation under `~/.connmcp/runtime`.

Add requires at least one registered service. Existing matching connections are imported when you apply registration; differing versions remain available for review in **Sync > Import existing connections**.

You can open a kind's setup directly:

```sh
connmcp db
connmcp ssh
connmcp wsl
connmcp s3
```

`conn-mcp` and `connmcp` run the same CLI. `connmcp setup` and `connmcp config` open the same main menu. `connmcp register` and `connmcp sync` open the shared registration and comparison screens. `--target codex` preselects Codex in Register; saves still apply to all registered services. Run `connmcp --help` for the command reference.

The package exposes **`conn-mcp`** (with **`connmcp`** as a shorter alias). Database, SSH, WSL and S3 servers have separate entry files inside the same package; they do not need separate npm installations.

## Choose a connection kind

### Database

Query PostgreSQL directly or through an SSH tunnel. SQL goes through a PostgreSQL parser, with optional read-only mode, DDL restrictions, statement timeouts and result limits. See [Database connections, configuration and tools](docs/db.md).

### SSH

Run commands, keep working-directory sessions, and transfer files over SFTP. Configure a private key, password or SSH agent, optional jump hosts, host-key pinning and per-host command/path rules. See [SSH connections, configuration and tools](docs/ssh.md).

### WSL

Run commands and work with files in a registered Linux distribution and user on Windows. Command and file policies include additional protection for Windows paths mounted under `/mnt`. See [WSL connections, configuration and tools](docs/wsl.md).

### S3

List objects, inspect and edit UTF-8 content, and upload or download files in one bucket and optional key prefix. Supports AWS S3 and explicitly configured S3-compatible endpoints. See [S3 connections, configuration and tools](docs/s3.md).

## Runtime and updates

**Runtime** manages the single `conn-mcp` runtime. When you install globally with `npm install -g conn-mcp`, that global package is recognized and used directly as the runtime (no second copy under `~/.connmcp/runtime`). When run via `npx`, **Runtime** installs a persistent copy under `<catalog>/runtime`.

Choose **Check for updates**, then **Update to <version>** when a newer release is available — or run `npm install -g conn-mcp@latest` in your terminal for a global install. Opening the main menu does not query npm: **Update available <version>** means the installed runtime is older than the setup version already running. A linked development installation is shown as such and is never offered an update.

Runtime also contains **Update launch commands** when a `connmcp_<kind>` entry no longer starts the installed runtime (for example after Node moved).

The catalog directory is `~/.connmcp`, or `$CONN_MCP_HOME` when set. Managed `npx` runtimes install below that directory:

| Platform | Managed runtime prefix | Package directory |
| --- | --- | --- |
| Windows | `<catalog>/runtime` | `<catalog>/runtime/node_modules/conn-mcp` |
| macOS / Linux | `<catalog>/runtime` | `<catalog>/runtime/lib/node_modules/conn-mcp` |

Saved MCP entries start Node directly with `lib/db.js`, `lib/ssh.js`, `lib/wsl.js` or `lib/s3.js`. npm installation runs during setup; an AI client's server connection does not keep an npm/npx wrapper running.

After saving changed settings or updating the runtime, setup checks MCP startup using `initialize` and `tools/list`. This check does not execute database, SSH, WSL or S3 tools. Fix any startup failures before reconnecting clients. After a runtime update, the setup menu reopens in the newer runtime's CLI automatically, and later `conn-mcp` runs delegate to it whenever the installed runtime is newer than the launcher. Each running server switches to the new code in its own process once idle (no tool call running, no SSH or WSL session open); the next tool result says so.

## How connections appear in AI services

Connections are grouped by kind: each AI service gets one entry per kind. Six database connections appear as one `connmcp_db` entry and four SSH hosts as one `connmcp_ssh` entry. Each AI client session starts one process per kind. Passwords stay in the conn-mcp catalog; a service entry holds only the command that starts its server.

Each server reads the catalog at startup and again when the file changes, checked before each tool call and every 30 seconds while idle. Added, changed and removed connections apply to open sessions; the next tool result says what changed, and an unchanged connection keeps its open sessions. A first connection of a kind adds a new service entry, which still needs a reconnect. Tools include the saved connection name, such as `pg_main__db_query` or `remote_main__ssh_exec`. Connections open lazily; listing tools does not connect to remote services. Call `db_catalog_status`, `ssh_catalog_status`, `wsl_catalog_status` or `s3_catalog_status` to inspect loaded and skipped connections without printing credentials. If the catalog is missing or invalid, a newly started server exposes its status tool so the problem remains visible.

Connection names use ASCII letters, digits, underscores or hyphens: Database up to 32 characters, SSH/WSL up to 27, and S3 up to 34. The names `connmcp_db`, `connmcp_ssh`, `connmcp_wsl` and `connmcp_s3` are reserved.

## Register, compare and import

**Register** shares the service selection across all kinds. Newly registered services receive saved connections. Unregistering removes only conn-mcp-managed entries from that service and keeps the catalog.

**Sync** compares saved settings with client settings and retries unfinished changes. Select an item to see the conn-mcp version beside the current service version, then choose which one to use. Secret values stay hidden in comparisons. Changes made outside setup remain intact until you approve a version.

When Sync shows **Not yet imported**, choose **Import existing connections** on that screen. Review the versions and choose one, or use a new connection name to keep both. A runtime wait is shown separately from a failed write; retained entries identify the services in which they remain.

## Catalog security and recovery

The shared catalog is `~/.connmcp/registry.json`, or `$CONN_MCP_HOME/registry.json`. It contains complete connection settings, including passwords and secret values **in plaintext**. Grouped AI client entries hold no connection credentials; manual or older entries that have not been imported still hold their own values. The previous revision, `registry.previous.json`, also contains saved credentials. SSH private-key settings store file paths, not the key files themselves.

On POSIX, new catalog files request mode `0600` and new catalog directories `0700`; existing permissions are not tightened. Windows uses inherited parent-directory ACLs. Check access permissions when choosing a custom location.

**Keep both catalog files private:** do not commit them, share them, copy them to another person or PC, paste their contents into chats/issues/AI conversations, or ask an AI agent to print them. Exclude them from cloud sync and shared backups, or protect those copies. If exposed, change the affected passwords or rotate the affected keys/tokens, then update the saved connections.

SSH local-transfer guards block the standard `.connmcp` catalog tree and also protect the two catalog files at a custom `CONN_MCP_HOME` when available to the process. WSL's Windows-path checks apply through `/mnt/<drive>/`; remote SSH paths and native Linux paths have no catalog-specific block. These guards do not replace filesystem permissions or private storage.

Each successful catalog-changing operation atomically keeps one pre-operation revision in **`registry.previous.json`**. Internal bookkeeping and a no-op Sync do not replace that revision. This is one previous revision, not a backup history.

To recover, close setup commands, preserve the current file if needed, then copy `registry.previous.json` over `registry.json`. Reopen setup, review **Sync** and reconnect clients. Restoring the catalog does not automatically restore client files. A session entry contains no connection credentials, so Import cannot reconstruct a missing catalog from that entry alone.

## Add connections from the command line

`conn-mcp add` saves a new connection without opening the menu, so scripts and AI agents with shell access can register one:

```sh
# A key file: no secret is involved
conn-mcp add ssh web_01 --host 203.0.113.10 --user deploy --key ~/.ssh/id_ed25519

# A password: typed at a hidden prompt, or read as one line from stdin
conn-mcp add db app_ro --host db.example.com --database app --user app_ro --password --readonly
```

Run `conn-mcp add <db|ssh|wsl|s3> --help` for each kind's options. The command prints one JSON object and exits `0` only when the connection was saved, applied to every registered service and passed the startup check. A failure after saving reports `"saved": true` with what to do next.

- **Secrets never go on the command line.** `--password` and the other secret options take no value. In a terminal they ask at a hidden prompt; otherwise they read one line per secret from stdin, in the order the options are given. An agent that does not have the password can hand you the same command to run in your own terminal.
- **New names only.** An existing name is refused, so this command cannot change a saved connection's settings or permissions. Edit and remove connections in the menu.
- **Listed options only.** Anything without an option stays in the menu, including SSH proxy commands, which run a local command on every connection.
- **Writes are allowed by default**, as in the menu. Add `--readonly` for a read-only connection.
- **Set up first.** Register at least one AI service and install the runtime; otherwise the command says which step is missing and saves nothing.

Open sessions pick up the new connection while running. Reconnect your AI clients only for the first connection of a kind, which adds a new service entry.

## Terminal controls

Use arrow keys and Enter to select; Esc goes back one level. In a connection form, type on a row to replace its value or press → to edit it; Enter, Tab or ↓ keeps it and moves on, and Esc puts the previous value back. Optional settings are behind the form's **More settings** row. Colors are disabled with `NO_COLOR` or when output is piped. Piped prompts use the same choices as numbered lists and accept a number, action key or label.

See [CHANGELOG.md](CHANGELOG.md) for release changes and [README_DEV.md](README_DEV.md) for contribution notes. Licensed under [AGPL-3.0-or-later](LICENSE).
