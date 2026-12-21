export const MCP_PACKAGES = {
    db: { label: "Database", command: "conncp-db", setupCommand: "config" },
    ssh: { label: "SSH", command: "conncp-ssh", setupCommand: "config" },
    wsl: { label: "WSL", command: "conncp-wsl", setupCommand: "config" },
    s3: { label: "S3", command: "conncp-s3", setupCommand: "config" },
} as const;

export const CLIENT_LABELS = {
    "claude-code": "Claude Code",
    codex: "Codex",
    "claude-desktop": "Claude Desktop",
    cursor: "Cursor",
    antigravity: "Antigravity",
} as const;

export { PACKAGE_VERSION } from "./version";
