import { CLIENT_LABELS } from "../../_defs";

/** Shared by the conn-mcp menu and every kind's config screen in conn-mcp. */
export type ClientId = keyof typeof CLIENT_LABELS;
export type ConfigTargetId = ClientId | "registered";
export type McpKind = "db" | "ssh" | "wsl" | "s3";
export interface McpServerEntry { command: string; args: string[]; env: Record<string, string> }
export interface ConfigWriteResult { status: "written" | "unavailable"; detail: string }
export interface ConfigTarget {
    id: ClientId | "registered";
    label: string;
    location: string;
    detected: boolean;
    readEntries(): Record<string, McpServerEntry>;
    hasEntry?(name: string): boolean;
    prepareEntry?(name: string, entry: McpServerEntry, oldName?: string): McpServerEntry;
    writeEntry(name: string, entry: McpServerEntry, options?: { replace?: boolean }): ConfigWriteResult;
    removeEntry(name: string): ConfigWriteResult;
    renameEntry?(oldName: string, name: string, entry: McpServerEntry): ConfigWriteResult;
}
export { CLIENT_LABELS };
export const KINDS: McpKind[] = ["db", "ssh", "wsl", "s3"];
export const KIND_LABELS: Record<McpKind, string> = { db: "Database", ssh: "SSH", wsl: "WSL", s3: "S3" };
