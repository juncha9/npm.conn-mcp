export const MCP_PACKAGES = {
    db: { label: "Database", command: "conn-mcp-db", setupCommand: "config" },
    ssh: { label: "SSH", command: "conn-mcp-ssh", setupCommand: "config" },
    wsl: { label: "WSL", command: "conn-mcp-wsl", setupCommand: "config" },
    s3: { label: "S3", command: "conn-mcp-s3", setupCommand: "config" },
} as const;

export const CLIENT_LABELS = {
    "claude-code": "Claude Code",
    codex: "Codex",
    "claude-desktop": "Claude Desktop",
    cursor: "Cursor",
    antigravity: "Antigravity",
    opencode: "OpenCode",
} as const;

export { PACKAGE_VERSION } from "./version";
