#!/usr/bin/env node
import { parseArguments } from "./modules/launcher/arguments";
import { runMenu, runRegistrationCommand } from "./modules/launcher/menu";
import { launchAdd, launchMcp, launchNewerRuntimeCli } from "./modules/launcher/npm";
import { CLIENT_LABELS, PACKAGE_VERSION } from "./_defs";

const HELP_TEXT = [
    "conn-mcp — connection setup for Database, SSH, WSL and S3",
    "",
    "Usage:",
    "  conn-mcp                          Open the setup menu",
    "  conn-mcp [setup|config]            Open the same menu",
    "  conn-mcp [setup|config] <mcp>      Open db, ssh, wsl or s3 setup directly",
    "  conn-mcp register                  Register AI services for all conn-mcp connections",
    "  conn-mcp sync                      Review differences and retry pending changes",
    "  conn-mcp add <mcp> <name> [opts]   Save a new connection without the menu, for scripts and AI agents;",
    "                                     conn-mcp add <mcp> --help lists the options",
    "",
    "Options:",
    `  --target <client>                 ${Object.keys(CLIENT_LABELS).join(" | ")}`,
    "  -h, --help                        Print this help",
    "  -v, --version                     Print the launcher version",
    "",
    "Opens the installed runtime's setup. Missing runtimes can be installed with confirmation.",
    "Node.js 22+ and npm are required. WSL setup runs on Windows.",
    "Catalog: ~/.connmcp/registry.json (or $CONN_MCP_HOME/registry.json) stores settings and passwords in plaintext.",
].join("\n");

async function main(): Promise<void> {
    const rawArguments = process.argv.slice(2);
    const delegatedCode = await launchNewerRuntimeCli(rawArguments);
    if(delegatedCode != null) {
        process.exitCode = delegatedCode;
        return;
    }
    const argumentsList = parseArguments(rawArguments);
    if(argumentsList.addArguments != null) {
        process.exitCode = await launchAdd(argumentsList.addArguments);
        return;
    }
    if(argumentsList.showHelp == true) {
        process.stdout.write(`${HELP_TEXT}\n`);
        return;
    }
    if(argumentsList.showVersion == true) {
        process.stdout.write(`${PACKAGE_VERSION}\n`);
        return;
    }
    if(argumentsList.mcpId != null) {
        process.exitCode = await launchMcp({ mcpId: argumentsList.mcpId, targetId: argumentsList.targetId });
        return;
    }
    if(argumentsList.managementMode) {
        process.exitCode = await runRegistrationCommand({ input: process.stdin, output: process.stdout, mode: argumentsList.managementMode, targetId: argumentsList.targetId });
        return;
    }
    process.exitCode = await runMenu({
        input: process.stdin,
        output: process.stdout,
        targetId: argumentsList.targetId,
        launch: launchMcp,
    });
}

main().catch((error: unknown) => {
    process.stderr.write(`conn-mcp: ${String(error)}\n`);
    process.exitCode = 1;
});
