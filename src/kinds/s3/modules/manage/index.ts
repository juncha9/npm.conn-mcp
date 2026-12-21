import { launchCommand, launchKind } from "@/modules/registration/runtime";
import type { Registry } from "@/modules/registration/registry";
import { RegistryError } from "@/modules/registration/registry";
import { ManagedSession } from "@/modules/registration/menu";
import { savedChangeHint, screenText, writeField, writeHeading, writeHint, writeOutcome, writeWarning } from "@/modules/registration/display";
import type { ManagementMode } from "@/modules/registration/menu";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import type { ConfigTarget, McpServerEntry } from "@s3/_types";
import { ConfigError, SERVER_VERSION } from "../../profile";
import { copyEntryToClient } from "./copy-entry";
import { runS3Form, type S3FormResult } from "./connection-form";
import { PromptBackError, PromptClosedError, Prompter, type SelectItem } from "./prompter";
import { listConfigTargets, renderMcpServerTable } from "./targets";
import { runConnectionCheck } from "./connection-check";

export { runConnectionCheck } from "./connection-check";
export interface ConfigCommandOptions { input: Readable; output: Writable; targets?: ConfigTarget[]; targetId?: string; registryPath?: string; mode?: ManagementMode; runtimeOptions?: Registry["runtimeOptions"]; management?: ManagedSession }
export function isOurEntry(entry: McpServerEntry): boolean { return launchKind(entry) === "s3"; }
export function maskEntry(entry: McpServerEntry): McpServerEntry {
    return { ...entry, env: Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, /KEY|SECRET|TOKEN|PASSWORD/i.test(key) ? "********" : value])) };
}

async function form(prompter: Prompter, output: Writable, target: ConfigTarget, name?: string, original?: McpServerEntry, management?: ManagedSession): Promise<void> {
    let draft: S3FormResult | undefined = name && original ? { name, env: { ...original.env } } : undefined;
    for(;;) {
        prompter.clearScreen();
        const answers = await runS3Form(prompter, output, { title: name ? `Editing ${name}` : "New S3 connection", destination: target.label, originalName: name, existing: draft });
        if(answers == null) return;
        const entryName = answers.name;
        let entry: McpServerEntry = original ? { ...original, env: answers.env } : { ...launchCommand("s3"), env: answers.env };
        entry = target.prepareEntry?.(entryName, entry, name) ?? entry;
        prompter.clearScreen();
        writeHeading(prompter, "Review S3 connection");
        writeField(prompter, "Save to", target.location);
        prompter.write(`\n${JSON.stringify({ [entryName]: maskEntry(entry) }, null, 2)}\n`);
        const action = await prompter.select("Connection ready", [{ value: "save", key: "save", label: target.id === "registered" ? "Save and apply to all registered services" : "Save" }, { value: "edit", key: "edit", label: "Back to the settings" }, { value: "back", key: "cancel", label: "Cancel" }], { cancelValue: "edit" });
        if(action === "back") return;
        if(action === "edit") { draft = answers; continue; }
        // A form can remain open while another process changes the client config.
        // Ask against the current destination, immediately before writing it.
        const latest = target.readEntries();
        const exists = (entry: string) => target.hasEntry?.(entry) ?? Object.hasOwn(latest, entry);
        const renamed = name != null && entryName !== name;
        if(name && (!exists(name) || !isDeepStrictEqual(latest[name], original))) {
            writeWarning(prompter, "This connection changed. Reload it before editing; nothing was saved.");
            await prompter.acknowledge();
            return;
        }
        if((!name || renamed) && exists(entryName)) {
            if(!await prompter.askYesNo("That name already exists. Overwrite it?", false)) return;
        }
        // A rename without target support writes the new name first, then removes the old one,
        // so a failed write never leaves the connection unregistered.
        const result = renamed && target.renameEntry ? target.renameEntry(name, entryName, entry) : target.writeEntry(entryName, entry, !name || renamed ? { replace: true } : undefined);
        prompter.clearScreen();
        writeOutcome(prompter, result.status === "written" ? "Saved" : "Not saved", result.detail, result.status === "written" ? "success" : "error");
        if(result.status === "written" && renamed && !target.renameEntry) {
            const removed = target.removeEntry(name);
            if(removed.status !== "written") writeWarning(prompter, `The old name ${name} is still there: ${removed.detail}`);
        }
        if(result.status === "written") await management?.checkSaved(prompter, entryName, original);
        if(result.status === "written") writeHint(prompter, savedChangeHint(target.id));
        await prompter.acknowledge();
        return;
    }
}

export async function runTargetConfigCommand(options: ConfigCommandOptions): Promise<void> {
    const targets = options.targets ?? listConfigTargets();
    let target = options.targetId ? targets.find((item) => item.id === options.targetId) : targets[0];
    if(!target) throw new ConfigError("Unknown or unavailable --target. Use claude-code, codex, claude-desktop, cursor, antigravity or opencode.");
    const prompter = new Prompter(options.input, options.output);
    try {
        if(options.management && !await options.management.initialize(prompter)) return;
        for(;;) {
            try {
                prompter.clearScreen();
                writeHeading(prompter, "S3 connections");
                options.management?.writeStatus(prompter);
                let entries: Record<string, McpServerEntry>;
                try { entries = target.readEntries(); }
                catch {
                    writeWarning(prompter, "Could not read this client's configuration. Check syntax and permissions, then reopen config.");
                    await prompter.acknowledge();
                    return;
                }
                const choices: SelectItem<string>[] = Object.entries(entries).filter(([, entry]) => isOurEntry(entry)).map(([name, entry]) => ({ value: `entry:${name}`, key: name, label: name, hint: entry.env.S3_BUCKET }));
                choices.push({ separator: true }, { value: "add", key: "a", label: "Add S3 connection" });
                if(targets.length > 1) choices.push({ value: "client", key: "c", label: "Change client" });
                if(options.management) options.management.decorate(choices);
                choices.push({ value: "quit", key: "q", label: "Back" });
                const selected = await prompter.select(`S3 connections - ${target.label}`, choices, { cancelValue: "quit" });
                if(selected === "quit") return;
                prompter.clearScreen();
                if(options.management && await options.management.handle(selected, prompter)) continue;
                if(selected === "client") {
                    const id: string = await prompter.select("Client", targets.map((item) => ({ value: item.id, label: item.label, hint: item.location })), { defaultValue: target.id });
                    target = targets.find((item) => item.id === id)!;
                } else if(selected === "add") await form(prompter, options.output, target, undefined, undefined, options.management);
                else if(selected.startsWith("entry:")) {
                    const name = selected.slice(6);
                    for(;;) {
                        prompter.clearScreen();
                        const actions: SelectItem<string>[] = [{ value: "edit", key: "e", label: "Edit settings" }, { value: "check", key: "c", label: "Test connection" }, { value: "print", key: "p", label: "Print entry (includes credentials)" }];
                        if(targets.length > 1) actions.push({ value: "copy", key: "o", label: "Copy to another client" });
                        actions.push({ value: "remove", key: "r", label: "Remove connection" }, { value: "back", key: "b", label: "Back" });
                        const action = await prompter.select(name, actions, { cancelValue: "back" });
                        if(action === "back") break;
                        try {
                            prompter.clearScreen();
                            if(action === "edit") { if(options.management && !await options.management.prepareRuntime(prompter, entries[name])) break; await form(prompter, options.output, target, name, entries[name], options.management); break; }
                            if(action === "check") { await runConnectionCheck(entries[name].env, options.output); await prompter.pause(); }
                            if(action === "copy") { await copyEntryToClient(prompter, target, targets, name, entries[name]); await prompter.acknowledge(); }
                            if(action === "print") { prompter.write(`\n${target.id === "codex" ? renderMcpServerTable(name, entries[name]) : JSON.stringify({ [name]: entries[name] }, null, 2)}\n`); await prompter.pause(); }
                            if(action === "remove" && await prompter.askYesNo(`Remove ${name} from ${target.label}?`, false)) {
                                const result = target.removeEntry(name);
                                prompter.clearScreen();
                                writeOutcome(prompter, result.status === "written" ? "Removed" : "Not removed", result.detail, result.status === "written" ? "success" : "error");
                                await prompter.acknowledge();
                                break;
                            }
                        } catch(error) { if(!(error instanceof PromptBackError)) throw error; }
                    }
                }
            } catch(error) {
                if(error instanceof PromptClosedError) return;
                if(error instanceof PromptBackError) continue;
                // Config writers already redact parser content; unknown errors stay generic.
                prompter.write(`${prompter.paint.error("Failed")} ${screenText((error instanceof ConfigError || error instanceof RegistryError) ? error.message : "Could not complete the action. Check syntax, permissions and connection settings.")}\n`);
                await prompter.acknowledge();
            }
        }
    } catch(error) {
        if(error instanceof PromptClosedError || error instanceof PromptBackError) return;
        throw error;
    } finally { prompter.close(); }
}

/** Kind-specific configuration over the shared conn-mcp catalog. */
export async function runConfigCommand(options: ConfigCommandOptions): Promise<void> {
    const management = new ManagedSession({ kind: "s3", version: SERVER_VERSION, targets: options.targets ?? listConfigTargets(), registryPath: options.registryPath, mode: options.mode, targetId: options.targetId, runtimeOptions: options.runtimeOptions });
    return runTargetConfigCommand({ ...options, targets: [management.target], targetId: undefined, management });
}
