# Changelog

All notable changes to `conn-mcp` will be documented in this file.

## 0.1.0 — 2026-12-21

- Initial standalone release of `conn-mcp` under `AGPL-3.0-or-later`.
- Unified MCP servers for PostgreSQL (`conn_db`), SSH (`conn_ssh`), WSL (`conn_wsl`), and S3 (`conn_s3`) with one setup menu (`conn-mcp`), one CLI (`conn-mcp add`), and one shared connection catalog (`~/.connmcp/registry.json` or `$CONN_MCP_HOME/registry.json`).
