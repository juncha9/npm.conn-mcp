import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runS3Form } from "@s3/modules/manage/connection-form";
import { Prompter } from "@s3/modules/manage/prompter";
import { KEYS, formTerminal, word } from "../support/form-terminal";

beforeEach(() => { vi.stubEnv("WT_SESSION", "test"); });
afterEach(() => { vi.unstubAllEnvs(); });

function openForm() {
    const terminal = formTerminal(110);
    const prompter = new Prompter(terminal.input, terminal.output);
    const result = runS3Form(prompter, terminal.output, { title: "New S3 connection", destination: "the conn-mcp catalog" });
    return { ...terminal, result };
}

describe("the S3 form on a terminal", () => {
    it("types compatible storage and its keys in their rows, and saves", async () => {
        const form = openForm();
        await form.press();
        expect(form.active()).toContain("Storage API          AWS S3");

        // compatible storage brings a region, an endpoint and keys; the cursor lands on the first
        await form.press(KEYS.ENTER, KEYS.DOWN, KEYS.ENTER);
        expect(form.active()).toContain("Signing region       (required)");
        await form.press(...word("auto"), KEYS.ENTER, ...word("https://storage.example.com"), KEYS.ENTER);
        expect(form.active()).toContain("Connection name");

        await form.goTo("Bucket");
        await form.press(...word("example-assets"), KEYS.ENTER);
        expect(form.frame()).toContain("Connection name      example-assets");

        await form.goTo("Access key ID");
        await form.press(...word("AKIAEXAMPLEKEY"), KEYS.ENTER, ...word("s3-s3cret-value"), KEYS.ENTER);
        expect(form.frame()).toContain("  Access key ID      set");
        expect(form.frame()).toContain("  Secret access key  set");

        // More settings: a prefix keeps its spaces, a limit must be a number
        await form.goTo("More settings");
        await form.press(KEYS.ENTER, ...word("in box/"), KEYS.ENTER);
        expect(form.frame()).toContain("Allowed prefix       \"in box/\"");
        await form.goTo("Limits");
        await form.press(KEYS.ENTER, ...word("ten"), KEYS.ENTER);
        expect(form.active()).toContain("ten  Enter a positive whole number.");
        await form.press(KEYS.CTRL_U, ...word("25"), KEYS.ENTER);
        expect(form.frame()).toContain("Max list items       25");
        await form.press(KEYS.ESC);
        expect(form.active()).toContain("Limits               1 changed");
        await form.press(KEYS.ESC);
        expect(form.frame()).toMatch(/More settings {8}2 changed +allowed prefix, limits/);

        expect(form.active()).toContain("Save");
        await form.press(KEYS.ENTER, "n", KEYS.ENTER);
        expect(await form.result).toEqual({ name: "example-assets", env: {
            S3_BACKEND: "compatible", S3_AUTH: "static", S3_READONLY: "false", S3_REGION: "auto", S3_ENDPOINT: "https://storage.example.com",
            S3_BUCKET: "example-assets", S3_ACCESS_KEY_ID: "AKIAEXAMPLEKEY", S3_SECRET_ACCESS_KEY: "s3-s3cret-value", S3_PREFIX: "in box/", S3_MAX_LIST_ITEMS: "25",
        } });
        expect(form.screen()).not.toContain("s3-s3cret-value");
        expect(form.screen()).not.toContain("AKIAEXAMPLEKEY");
        expect(form.rawModes.at(-1)).toBe(false);
    });
});
