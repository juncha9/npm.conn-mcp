import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostSetupAnswers } from "@wsl/_types";
import { runHostForm } from "@wsl/modules/manage/host-form";
import { Prompter } from "@wsl/modules/manage/prompter";
import { KEYS, formTerminal, word } from "../support/form-terminal";

process.env.WSL_MCP_LOG_LEVEL = "silent";

beforeEach(() => { vi.stubEnv("WT_SESSION", "test"); });
afterEach(() => { vi.unstubAllEnvs(); });

function openForm(existing?: HostSetupAnswers) {
    const terminal = formTerminal();
    const prompter = new Prompter(terminal.input, terminal.output);
    const result = runHostForm(prompter, terminal.output, {
        existing: existing, takenNames: [], destination: "the conn-mcp catalog",
        distros: [{ name: "Ubuntu", isDefault: true, state: "Running", wslVersion: 2 }],
    });
    return { ...terminal, result };
}

describe("the distro form on a terminal", () => {
    it("types the user in its row, keeps the name following it, and saves", async () => {
        const form = openForm();
        await form.press();
        expect(form.active()).toContain("Distro          Ubuntu");

        await form.goTo("User");
        await form.press(...word("deploy"));
        expect(form.active()).toContain("User            deploy");
        await form.press(KEYS.ENTER);
        expect(form.active()).toContain("Server name     wsl_ubuntu_deploy");

        // a name the tool names cannot carry stays in the row with the reason
        await form.press(...word("bad name"), KEYS.ENTER);
        expect(form.active()).toContain("bad name  Use letters, digits");
        await form.press(KEYS.ESC);
        expect(form.active()).toContain("Server name     wsl_ubuntu_deploy");

        await form.goTo("More settings");
        expect(form.active()).toMatch(/More settings {3}defaults/);
        await form.press(KEYS.ENTER, ...word("build box"), KEYS.ENTER, ...word("/srv, /tmp"), KEYS.ENTER);
        expect(form.active()).toContain("Done");
        await form.press(KEYS.ENTER);
        expect(form.frame()).toMatch(/More settings {3}2 changed +Description, File paths/);

        expect(form.active()).toContain("Save");
        await form.press(KEYS.ENTER, "n", KEYS.ENTER);
        expect(await form.result).toMatchObject({ distro: "Ubuntu", username: "deploy", name: "wsl_ubuntu_deploy", description: "build box", allowedPaths: ["/srv", "/tmp"] });
        expect(form.rawModes.at(-1)).toBe(false);
    });
});
