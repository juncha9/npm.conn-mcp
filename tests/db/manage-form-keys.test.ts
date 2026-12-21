import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDbForm } from "@db/modules/manage/db-form";
import { Prompter } from "@db/modules/manage/prompter";
import { KEYS, formTerminal, word } from "../support/form-terminal";

let home: string;
beforeEach(() => {
    // an empty home: no key in ~/.ssh, so a tunnel starts without one
    home = fs.mkdtempSync(path.join(os.tmpdir(), "conn-db-form-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("WT_SESSION", "test");
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
});

function openForm() {
    const terminal = formTerminal();
    const prompter = new Prompter(terminal.input, terminal.output);
    const result = runDbForm(prompter, terminal.output, { title: "New database", takenNames: [], destination: "the conn-mcp catalog" });
    return { ...terminal, result };
}

describe("the database form on a terminal", () => {
    it("types the connection in its rows, lands on the rows a tunnel brings along, and saves", async () => {
        const form = openForm();
        await form.press();
        expect(form.active()).toContain("Host              (required)");

        await form.press(...word("db.example.com"), KEYS.DOWN, ...word("6543"), KEYS.DOWN, ...word("shop"), KEYS.DOWN, ...word("app_ro"), KEYS.DOWN);
        expect(form.frame()).toContain("  Port              6543");
        expect(form.frame()).toContain("Server name       pg_shop");
        expect(form.active()).toContain("Password          none");

        // a secret draws nothing while typed
        await form.press(...word("db-s3cret"));
        expect(form.active()).not.toContain("db-s3cret");
        expect(form.active()).toContain("typing is hidden");
        await form.press(KEYS.ENTER);
        expect(form.frame()).toContain("  Password          set");

        // SSL and the description sit behind one row
        expect(form.frame()).not.toContain("SSL  ");
        expect(form.frame()).toMatch(/More settings {5}defaults/);

        // the tunnel brings its rows along; the cursor lands on the first one it needs
        await form.goTo("Route");
        await form.press(KEYS.ENTER, KEYS.DOWN, KEYS.ENTER);
        expect(form.active()).toContain("  SSH host        (required)");
        await form.press(...word("bastion.example.com"), KEYS.ENTER, KEYS.ENTER, ...word("tunnel"), KEYS.ENTER);
        expect(form.active()).toContain("  SSH auth        Private key file");
        await form.press(KEYS.ENTER, KEYS.DOWN, KEYS.ENTER);
        expect(form.active()).toContain("  SSH password    (required)");
        await form.press(...word("tunnel-s3cret"), KEYS.ENTER);

        await form.goTo("More settings");
        await form.press(KEYS.ENTER);
        expect(form.active()).toContain("SSL               require");
        await form.press(KEYS.ENTER, KEYS.DOWN, KEYS.ENTER);
        expect(form.active()).toContain("  CA bundle       system store");
        await form.press(KEYS.ESC);
        expect(form.frame()).toMatch(/More settings {5}1 changed +SSL verify/);

        expect(form.active()).toContain("Save");
        await form.press(KEYS.ENTER, "n", KEYS.ENTER);
        expect(await form.result).toMatchObject({
            host: "db.example.com", port: 6543, database: "shop", user: "app_ro", password: "db-s3cret", name: "pg_shop", ssl: "verify",
            sshHost: "bastion.example.com", sshUser: "tunnel", sshAuth: "password", sshPassword: "tunnel-s3cret",
        });
        expect(form.screen()).not.toContain("s3cret");
        expect(form.rawModes.at(-1)).toBe(false);
    });

    it("keeps a port that is not a port in its row with the reason", async () => {
        const form = openForm();
        await form.goTo("Port");
        await form.press(...word("5x"), KEYS.ENTER);
        expect(form.active()).toContain("Port              5x  Enter a port number between 1 and 65535.");
        await form.press(KEYS.CTRL_U, KEYS.ENTER);
        expect(form.frame()).toContain("  Port              5432");
        await form.press(KEYS.ESC);
        expect(await form.result).toBeNull();
    });
});
