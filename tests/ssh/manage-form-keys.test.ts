import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostSetupAnswers } from "@ssh/_types";
import { runHostForm } from "@ssh/modules/manage/host-form";
import { Prompter } from "@ssh/modules/manage/prompter";

process.env.SSH_MCP_LOG_LEVEL = "silent";

const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;
const ENTER = "\r";
const CTRL_U = "\u0015";

let home: string;
beforeEach(() => {
    // an empty home: no key in ~/.ssh, so a new host starts without one
    home = fs.mkdtempSync(path.join(os.tmpdir(), "conn-ssh-form-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    // draw the Unicode pointer wherever the suite runs
    vi.stubEnv("WT_SESSION", "test");
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
});

function openForm(existing?: HostSetupAnswers) {
    const rawModes: boolean[] = [];
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (mode: boolean) => { rawModes.push(mode); } });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let written = "";
    output.on("data", (chunk: Buffer) => { written += chunk.toString(); });

    const prompter = new Prompter(input, output);
    const result = runHostForm(prompter, output, { existing: existing, takenNames: [], destination: "the conn-mcp catalog" });

    const press = async (...keys: string[]): Promise<void> => {
        for (const key of keys) {
            input.write(key);
            await new Promise((resolve) => { setImmediate(resolve); });
        }
    };
    /** The frame on screen now: what was drawn after the last clear. */
    const frame = (): string => written.slice(written.lastIndexOf(`${ESC}[J`) + 3).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    const row = (name: string): string => frame().split("\n").find((line) => line.slice(2).trimStart().startsWith(name)) ?? "";
    return { result, press, frame, row, rawModes, screen: () => written };
}

/** Types a word as separate keys, the way a person does. */
const word = (text: string): string[] => [...text];

function saved(): HostSetupAnswers {
    return {
        name: "web", host: "203.0.113.10", port: 22, username: "deploy", auth: "password", password: "old-secret",
        description: "front door", readonly: false, allowedPaths: [], extraEnv: {},
    };
}

describe("the host form on a terminal", () => {
    it("types values in their rows, lands on the row a choice brings along, and saves", async () => {
        const form = openForm();
        await form.press();
        expect(form.frame()).toContain("❯ Host             (required)");
        expect(form.frame()).toContain("type to replace · → edit");

        // typing on the row starts the edit; ↓ keeps it and moves on
        await form.press(...word("10.0.0.5"));
        expect(form.row("Host")).toContain("Host             10.0.0.5");
        expect(form.frame()).toContain("Port             22");
        await form.press(DOWN);
        expect(form.frame()).toContain("❯ Port             22");
        expect(form.row("Server name")).toContain("ssh-10-0-0-5");

        // a digit is input here, not a jump to row 2
        await form.press(...word("2222"), DOWN, ...word("deploy"), ENTER);
        expect(form.frame()).toContain("Port             2222");
        expect(form.frame()).toContain("❯ Server name");

        // Enter steps past a typed row; on Authentication it opens the list
        await form.press(ENTER);
        expect(form.frame()).toContain("❯ Authentication");
        await form.press(ENTER);
        expect(form.frame()).toContain("SSH agent");
        await form.press(DOWN, ENTER);
        expect(form.frame()).toContain("❯   Password       (required)");

        // a secret draws nothing while typed
        await form.press(...word("s3cret-pw"));
        expect(form.row("Password")).not.toContain("s3cret-pw");
        expect(form.frame()).toContain("typing is hidden");
        await form.press(ENTER);
        expect(form.frame()).toContain("  Password       set");
        expect(form.frame()).toContain("❯ Route");

        // down past Read-only, Host key, More settings and Test to Save; no test before saving
        await form.press(DOWN, DOWN, DOWN, DOWN, DOWN);
        expect(form.frame()).toContain("❯ Save");
        await form.press(ENTER, "n", ENTER);

        const answers = await form.result;
        expect(answers).toMatchObject({ host: "10.0.0.5", port: 2222, username: "deploy", name: "ssh-10-0-0-5", auth: "password", password: "s3cret-pw" });
        expect(form.screen()).not.toContain("s3cret-pw");
        expect(JSON.stringify(answers)).not.toContain(ESC);
        expect(form.rawModes.at(-1)).toBe(false);
    });

    it("keeps a value that fails validation in its row with the reason", async () => {
        const form = openForm(saved());
        await form.press(DOWN, ...word("70000"), ENTER);
        expect(form.frame()).toContain("❯ Port             70000  Enter a port number between 1 and 65535.");

        await form.press(CTRL_U, ...word("2200"), ENTER);
        expect(form.frame()).toContain("  Port             2200");
        expect(form.frame()).toContain("❯ User");

        await form.press(ESC, "y", ENTER);
        expect(await form.result).toBeNull();
    });

    it("puts the previous value back on Esc, and leaves the form only on the next Esc", async () => {
        const form = openForm(saved());
        await form.press(...word("other.example"));
        expect(form.row("Host")).toContain("other.example");
        await form.press(ESC);
        expect(form.frame()).toContain("❯ Host             203.0.113.10");

        // nothing changed, so Esc leaves at once
        await form.press(ESC);
        expect(await form.result).toBeNull();
    });

    it("edits the existing text with →, and keeps a secret when its row is left empty", async () => {
        const form = openForm(saved());
        await form.press(RIGHT, ...word(".internal"), DOWN);
        expect(form.frame()).toContain("  Host             203.0.113.10.internal");

        // down to the password row: Port, User, Server name, Authentication, Password
        await form.press(DOWN, DOWN, DOWN, DOWN);
        expect(form.frame()).toContain("❯   Password       set");
        await form.press(RIGHT);
        expect(form.frame()).toContain("empty keeps the current one · - clears");
        await form.press(ENTER);

        await form.press(DOWN, DOWN, DOWN, DOWN, DOWN);
        expect(form.frame()).toContain("❯ Save");
        await form.press(ENTER, "n", ENTER);
        expect(await form.result).toMatchObject({ host: "203.0.113.10.internal", password: "old-secret" });
    });

    it("folds optional settings into More settings and says which ones were changed", async () => {
        const form = openForm(saved());
        expect(form.frame()).not.toContain("File paths");
        expect(form.frame()).toMatch(/More settings {4}1 changed +Description/);

        // Cancel is last: up from Host wraps to it, then Save, Test, More settings
        await form.press(UP, UP, UP, UP);
        expect(form.frame()).toContain("❯ More settings");
        await form.press(ENTER);
        expect(form.frame()).toContain("❯ Description      front door");

        await form.press(DOWN, ...word("/srv,/var/log"), ENTER);
        expect(form.frame()).toContain("❯ Done");
        await form.press(ENTER);
        expect(form.frame()).toMatch(/More settings {4}2 changed +Description, File paths/);

        // leaving More settings puts the cursor on Save
        expect(form.frame()).toContain("❯ Save");
        await form.press(ENTER, "n", ENTER);
        expect(await form.result).toMatchObject({ description: "front door", allowedPaths: ["/srv", "/var/log"] });
    });
});
