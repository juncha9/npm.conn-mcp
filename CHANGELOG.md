# Changelog

All notable changes to `conn-mcp` will be documented in this file.

## 0.1.2 — 2026-12-21

- Recognize a global `npm install -g conn-mcp` installation directly as the MCP server runtime without requiring a separate `~/.connmcp/runtime` install, while keeping in-place live version switching (`*-takeover.js`) and updating that global prefix from Runtime.
- Keep `~/.connmcp/runtime` as the managed runtime target when running from an ephemeral `npx` cache.

## 0.1.1 — 2026-12-21

- Expose `connmcp` as a shorter CLI alias alongside `conn-mcp` in `bin`.

## 0.1.0 — 2026-12-21

- Initial standalone release of `conn-mcp` under `AGPL-3.0-or-later`.
- Unified MCP servers for PostgreSQL (`connmcp_db`), SSH (`connmcp_ssh`), WSL (`connmcp_wsl`), and S3 (`connmcp_s3`) with one setup menu (`conn-mcp`), one CLI (`conn-mcp add`), and one shared connection catalog (`~/.connmcp/registry.json` or `$CONN_MCP_HOME/registry.json`).
