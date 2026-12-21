import { PACKAGE_VERSION } from "../../_defs";
import { Registry, entryHash, sessionName } from "./registry";
import type { SyncResult } from "./registry";
import { KINDS } from "./types";
import type { McpKind } from "./types";
import { PACKAGE_NAME, isNewerCliRuntime, runtimeIsOlder, runtimePrefix } from "./runtime";
import { plainText, writeWrapped } from "./comparison";
import { redactStartupText } from "./startup-check";
import { PromptBackError, PromptClosedError, type RegistrationPrompter, type SelectItem } from "./prompter";

export async function prepareRuntime(prompter: RegistrationPrompter, registry: Registry, kind: McpKind, version = PACKAGE_VERSION): Promise<boolean> {
    const installed = registry.globalRuntime(kind);
    if(installed) {
        if(installed.linked || !runtimeIsOlder(installed.version, version)) return true;
        prompter.clearScreen();
        writeWrapped(prompter, `Installed runtime: ${installed.version}. This setup: ${version}.`);
        if(!await prompter.askYesNo("Update the conn-mcp runtime to the latest release before continuing?", true)) return true;
    }
    prompter.clearScreen();
    writeWrapped(prompter, `Installing ${PACKAGE_NAME}@latest in ${installed?.prefix ?? runtimePrefix()}...`);
    prompter.write("Installation runs during setup. Saved connections will start Node directly.\n");
    try {
        await registry.installRuntime(kind);
        prompter.clearScreen();
        return true;
    } catch(error) {
        prompter.write(`${error instanceof Error ? error.message : "conn-mcp runtime installation failed."}\n`);
        // A failed npm update may have removed files; only continue with a runtime
        // that is still discoverable, never with a stale pre-install snapshot.
        const available = installed ? registry.globalRuntime(kind) : null;
        if(available) writeWrapped(prompter, `Continuing with installed runtime ${available.version}. You can retry the update from Runtime.`);
        await prompter.acknowledge();
        return Boolean(available);
    }
}

/** The newest version known to be ahead of the installed one: this setup's own, or npm's latest once checked. */
function updateTarget(installed: string, latest: string | null | undefined): string | null {
    let target: string | null = null;
    for(const candidate of [PACKAGE_VERSION, latest]) {
        if(typeof candidate !== "string" || !runtimeIsOlder(installed, candidate)) continue;
        if(target == null || runtimeIsOlder(target, candidate)) target = candidate;
    }
    return target;
}

/** Notice for the menu row that opens Runtime — read from disk only, so the menu opens at once. */
export function runtimeNotice(registry: Registry): { hint: string; notice?: string } {
    const installed = registry.installedRuntime();
    if(!installed) return { hint: PACKAGE_NAME, notice: "Not installed" };
    const notices: string[] = [];
    const target = installed.linked ? null : updateTarget(installed.version, undefined);
    if(target) notices.push(`Update available ${target}`);
    const hint = `${PACKAGE_NAME} ${installed.version}${installed.linked ? " · development link" : ""}`;
    return notices.length ? { hint, notice: notices.join(" · ") } : { hint };
}

function connectionNames(registry: Registry, kind?: McpKind): string[] {
    return Object.entries(registry.read().connections).filter(([, item]) => item.entry && (!kind || item.kind === kind)).map(([name]) => name);
}

/** Kinds whose connmcp_<kind> entry no longer starts the installed runtime, e.g. after Node or the runtime folder moved. */
function outdatedKinds(registry: Registry): McpKind[] {
    return KINDS.filter(kind => {
        if(!registry.isSessionMode(kind) || !registry.globalRuntime(kind)) return false;
        const saved = registry.read().sessions?.[kind]?.entry;
        try { return saved != null && entryHash(saved) !== entryHash(registry.sessionEntry(kind)); }
        catch { return false; }
    });
}

export type RuntimeMenuOutcome = "back" | "relaunch";

async function installOrUpdate(prompter: RegistrationPrompter, registry: Registry): Promise<boolean> {
    const paint = prompter.paint;
    const targetPrefix = registry.installedRuntime()?.prefix ?? runtimePrefix();
    prompter.clearScreen();
    prompter.write(`Installing ${paint.accent(`${PACKAGE_NAME}@latest`)} into ${plainText(targetPrefix)}...\n`);
    let shouldRelaunch = false;
    try {
        const runtime = await registry.installRuntime();
        prompter.write(`${paint.success("Installed")} ${PACKAGE_NAME} ${paint.accent(runtime.version)}.\n`);
        const names = connectionNames(registry);
        if(names.length) await registry.checkSaved(prompter, names);
        prompter.write("Open AI sessions switch to it once idle: no tool call running and no SSH or WSL session open.\n");
        const cliRuntime = registry.cliRuntime();
        if(isNewerCliRuntime(cliRuntime, PACKAGE_VERSION) == true) {
            shouldRelaunch = true;
            prompter.write(`The setup menu will reopen in ${PACKAGE_NAME} ${paint.accent(cliRuntime.version)}.\n`);
        }
    } catch(error) {
        let detail = error instanceof Error ? error.message : "Installation failed.";
        for(const item of Object.values(registry.read().connections)) if(item.entry) detail = redactStartupText(detail, item.entry);
        prompter.write(`${paint.error("Failed")} ${plainText(detail)}\n`);
        if(/\b(?:EBUSY|EPERM|EACCES)\b/i.test(detail)) prompter.write("Close your AI clients, then retry. A running server may have locked its files.\n");
    }
    await prompter.acknowledge();
    return shouldRelaunch;
}

/** Install, update and manage the conn-mcp runtime. */
export async function runtimeMenu(prompter: RegistrationPrompter, registry: Registry): Promise<RuntimeMenuOutcome> {
    // undefined: not checked in this visit; null: npm could not be reached
    let latest: string | null | undefined;
    for(;;) {
        try {
            prompter.clearScreen();
            const paint = prompter.paint;
            const installed = registry.installedRuntime();
            const target = installed && !installed.linked ? updateTarget(installed.version, latest) : null;

            const row = (label: string, value: string) => prompter.write(`  ${paint.dim(label.padEnd(10))}${value}\n`);
            const modeTag = installed?.linked ? paint.dim("  development link") : installed?.source === "global" ? paint.dim("  global npm install") : "";
            prompter.write(`${paint.bold("Runtime")}   ${PACKAGE_NAME} ${installed ? paint.accent(installed.version) : paint.warning("not installed")}${modeTag}\n`);
            row("Location", plainText(installed?.prefix ?? runtimePrefix()));
            if(latest === null) prompter.write(paint.warning("! Could not reach npm to check for updates.\n"));
            else if(latest !== undefined && installed && !target) prompter.write(`${paint.success("Up to date")} ${paint.dim(`· latest ${latest}`)}\n`);
            prompter.write("\n");

            const items: SelectItem<string>[] = [];
            if(!installed) items.push({ value: "install", key: "install", label: `Install ${PACKAGE_NAME}`, hint: "one package for every kind" });
            else if(target) items.push({ value: "update", key: "update", label: `Update to ${target}`, hint: `installed ${installed.version}` });
            else if(!installed.linked) items.push({ value: "check", key: "check", label: "Check for updates", hint: "asks npm for the latest release" });
            const outdated = outdatedKinds(registry);
            if(outdated.length) items.push({ value: "relaunch", key: "relaunch", label: "Update launch commands", hint: outdated.map(sessionName).join(", "), notice: "out of date" });
            items.push({ value: "back", key: "b", label: "Back" });
            const picked = await prompter.select("Runtime", items, { cancelValue: "back" });

            if(picked === "back") return "back";
            if(picked === "install" || picked === "update") {
                const shouldRelaunch = await installOrUpdate(prompter, registry);
                latest = undefined;
                if(shouldRelaunch == true) {
                    return "relaunch";
                }
                continue;
            }
            if(picked === "check") {
                prompter.write(`Checking the latest ${PACKAGE_NAME} release...\n`);
                latest = await registry.latestRuntime();
                continue;
            }
            if(picked === "relaunch") { await updateLaunchCommands(prompter, registry, outdated); continue; }
        } catch(error) {
            if(error instanceof PromptClosedError) throw error;
            if(error instanceof PromptBackError) continue;
            prompter.write(`${error instanceof Error ? plainText(error.message) : "Could not configure the conn-mcp runtime."}\n`);
            await prompter.acknowledge();
        }
    }
}

/** Point each out-of-date connmcp_<kind> entry at the installed runtime; connection settings stay in the catalog. */
async function updateLaunchCommands(prompter: RegistrationPrompter, registry: Registry, kinds: McpKind[]): Promise<void> {
    const paint = prompter.paint;
    prompter.clearScreen();
    prompter.write(`${paint.bold("Update launch commands")}\n`);
    for(const kind of kinds) prompter.write(`  ${paint.dim(sessionName(kind).padEnd(10))}${paint.accent(plainText(registry.sessionEntry(kind).args[0]))} --catalog\n`);
    prompter.write(paint.dim("Only the command that starts each entry changes; connection settings stay in the catalog.\n"));
    if(!await prompter.askYesNo("Update these entries?", true)) return;
    const results: SyncResult[] = [];
    for(const kind of kinds) results.push(...registry.applySession(registry.planSession(kind, "catalog")));
    prompter.clearScreen();
    prompter.write(`${registry.formatResults(results, "Launch commands saved.", prompter.paint)}\n`);
    const connections = registry.read().connections;
    await registry.checkSaved(prompter, connectionNames(registry).filter(name => kinds.includes(connections[name].kind)));
    prompter.write("Restart or reconnect your AI clients to use them.\n");
    await prompter.acknowledge();
}
