#!/usr/bin/env node
import { RegistryError } from "@/modules/registration/registry";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createS3McpServer, s3ServeOptions } from "./server";
import { serveCatalog } from "@/modules/live/serve";
import { ConfigError, loadS3Profile, SERVER_VERSION } from "./profile";
import { runConfigCommand, runConnectionCheck } from "./modules/manage";
import { runAddCommand } from "@/modules/registration/add-command";
import { ADD_FIELDS } from "./modules/manage/add-fields";
import { Prompter } from "./modules/manage/prompter";

async function main() {
    const args = process.argv.slice(2);
    if(args[0] === "add") {
        process.exitCode = await runAddCommand({
            kind: "s3", argv: args.slice(1), fields: ADD_FIELDS,
            validate: loadS3Profile,
            prompter: new Prompter(process.stdin, process.stderr), output: process.stdout,
        });
        return;
    }
    if(args.length === 1 && ["--version", "-v"].includes(args[0])) { process.stderr.write(`${SERVER_VERSION}\n`); return; }
    if(args.length === 1 && ["--help", "-h"].includes(args[0])) {
        process.stderr.write("Catalog mode: node s3.js --catalog loads bucket connections from the shared registry.\n\n");
        process.stderr.write("Add without the menu: node s3.js add <name> [opts]; add --help lists the options.\n\n");
        process.stderr.write("conn-mcp S3 - one bucket per connection\n\nUsage:\n  node s3.js                          MCP stdio server\n  node s3.js config [--target ID]      Configure a connection (or npx -y conn-mcp@latest s3)\n  node s3.js register                Register AI services\n  node s3.js sync                    Retry and review shared settings\n  node s3.js --check                  Read-only connection check\n  node s3.js --version\n\nTargets: claude-code, codex, claude-desktop, cursor, antigravity, opencode\nConfiguration: S3_BUCKET, S3_BACKEND, S3_REGION, S3_AUTH.\nCompatible storage also requires S3_ENDPOINT and explicit S3_AUTH.\nRun config or see README for credentials, scope and transfer limits.\nCatalog: ~/.connmcp/registry.json (or $CONN_MCP_HOME/registry.json) stores settings and passwords in plaintext.\n");
        return;
    }
    if(["config", "register", "sync"].includes(args[0]) && (args.length === 1 || (args.length === 3 && args[1] === "--target"))) { await runConfigCommand({ input: process.stdin, output: process.stdout, targetId: args[2], mode: args[0] as "config" | "register" | "sync" }); return; }
    if(args.length === 1 && args[0] === "--check") { process.exitCode = await runConnectionCheck(process.env, process.stdout) ? 0 : 1; return; }
    const catalogMode = args.length === 1 && args[0] === "--catalog";
    if(args.length && !catalogMode) throw new ConfigError("Unknown arguments. Run it with --help.");
    if(catalogMode) { await serveCatalog(s3ServeOptions()); return; }
    const instance = createS3McpServer();
    let closing = false;
    const shutdown = () => {
        if(closing) return;
        closing = true;
        const deadline = setTimeout(() => process.exit(1), 3000);
        deadline.unref();
        // Keep the bounded fallback active while any credential provider or in-flight
        // stream still owns handles. The unref timer does not delay a normal exit.
        void instance.shutdown().catch(() => { process.exitCode = 1; });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    process.stdin.once("end", shutdown);
    process.stdout.on("error", (error: NodeJS.ErrnoException) => { if(error.code === "EPIPE") shutdown(); else { process.exitCode = 1; shutdown(); } });
    await instance.server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
    process.stderr.write(`conn-mcp-s3: ${(error instanceof ConfigError || error instanceof RegistryError) ? error.message : "Unable to start. Check configuration and local file permissions."}\n`);
    process.exitCode = 1;
});
