import type { Writable } from "node:stream";
import { maxConnectionNameLength } from "@/modules/registration/catalog";
import { pickFormRow, runMoreSettings } from "@/modules/form-list";
import type { FormItem, FormPick, FormRow } from "@/modules/form-list";
import { writeFormHelp, writeWarning } from "@/modules/registration/display";
import { ConfigError, loadS3Profile } from "../../profile";
import { runConnectionCheck } from "./connection-check";
import { PromptBackError, type Prompter, type SelectItem } from "./prompter";

/** The answer that clears an optional value, since Enter keeps the one shown. */
const CLEAR_ANSWER = "-";

/** Shown in place of a value the entry cannot do without. */
const REQUIRED_MARK = "(required)";

/** Column the values start at, past the longest setting name ("  Secret access key"). */
const FIELD_NAME_WIDTH = 21;

type FieldId =
    | "backend" | "bucket" | "region" | "endpoint" | "name"
    | "auth" | "access-key" | "secret-key" | "session-token" | "profile"
    | "prefix" | "readonly" | "local-root" | "description"
    | "path-style" | "ca-file" | "checksum" | "limits" | "more";

type FormAction = "test" | "save" | "cancel";

type FormValue = FieldId | FormAction;

type Backend = "aws" | "compatible";

type AuthMode = "static" | "profile" | "default";

const FIELD_NAMES: Record<FieldId, string> = {
    "backend": "Storage API",
    "bucket": "Bucket",
    "region": "Signing region",
    "endpoint": "Endpoint",
    "name": "Connection name",
    "auth": "Credentials",
    "access-key": "Access key ID",
    "secret-key": "Secret access key",
    "session-token": "Session token",
    "profile": "AWS profile",
    "prefix": "Allowed prefix",
    "readonly": "Read-only",
    "local-root": "Local folder",
    "description": "Description",
    "path-style": "Path-style",
    "ca-file": "CA file",
    "checksum": "Checksum",
    "limits": "Limits",
    "more": "More settings",
};

/** Rows drawn indented under a parent setting. */
const SUB_FIELDS: FieldId[] = ["endpoint", "access-key", "secret-key", "profile"];

/** Settings most connections leave at their defaults, listed behind the "More settings" row. */
const MORE_FIELDS: FieldId[] = ["prefix", "description", "local-root", "session-token", "path-style", "ca-file", "checksum", "limits"];

/** Rows a parent setting asks for as follow-ups when it changes; the cursor skips them afterwards. */
const FOLLOW_UPS: Partial<Record<FieldId, FieldId[]>> = {
    "backend": ["endpoint"],
    "auth": ["access-key", "secret-key", "session-token", "profile"],
};

const BACKEND_LABELS: Record<Backend, string> = { aws: "AWS S3", compatible: "S3-compatible" };

const AUTH_LABELS: Record<AuthMode, string> = {
    static: "Access key and secret",
    profile: "AWS shared profile",
    default: "AWS default provider chain",
};

/** Optional numeric limits: env name, label, and the default `loadS3Profile` applies when empty. */
const LIMITS: [env: string, label: string, fallback: string][] = [
    ["S3_MAX_LIST_ITEMS", "Max list items", "100"],
    ["S3_MAX_READ_BYTES", "Max read bytes", "65536"],
    ["S3_MAX_WRITE_BYTES", "Max write bytes", "262144"],
    ["S3_MAX_TRANSFER_BYTES", "Max transfer bytes", "536870912"],
    ["S3_REQUEST_TIMEOUT_MS", "Request timeout ms", "30000"],
    ["S3_TRANSFER_TIMEOUT_MS", "Transfer timeout ms", "300000"],
    ["S3_MAX_CONCURRENCY", "Max concurrency", "4"],
];

/** Settings typed in their row, and the env name each one writes. A prefix keeps its spaces: they are literal. */
const TYPED_FIELDS: Partial<Record<FieldId, { env: string; secret?: boolean; keepSpaces?: boolean; hint?: string }>> = {
    "bucket": { env: "S3_BUCKET" },
    "region": { env: "S3_REGION" },
    "endpoint": { env: "S3_ENDPOINT" },
    "access-key": { env: "S3_ACCESS_KEY_ID", secret: true },
    "secret-key": { env: "S3_SECRET_ACCESS_KEY", secret: true },
    "session-token": { env: "S3_SESSION_TOKEN", secret: true },
    "profile": { env: "S3_PROFILE" },
    "prefix": { env: "S3_PREFIX", keepSpaces: true, hint: "keys must start with it · empty = whole bucket" },
    "local-root": { env: "S3_LOCAL_ROOT", hint: "existing folder · empty = no upload or download" },
    "description": { env: "S3_DESCRIPTION" },
    "ca-file": { env: "S3_CA_FILE", hint: "path to a CA file · empty = system store" },
};

/** Static key env names, dropped unless the credentials are static. */
const STATIC_KEY_ENV = ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_SESSION_TOKEN"];

/** The form's working copy. Settings of a backend or auth not chosen are kept until saving. */
interface FormState {
    name: string;
    /** False while the connection name still follows the bucket. */
    nameTouched: boolean;
    /** False while the credentials still follow the storage API (AWS → default chain, compatible → keys). */
    authTouched: boolean;
    env: Record<string, string>;
    lastTest: "never" | "ok" | "failed";
    /** The finalized env at the last successful test; Save offers a test when it differs. */
    testedSnapshot: string | null;
}

export interface S3FormResult { name: string; env: Record<string, string> }

export interface S3FormOptions {
    /** Heading of the form, "New S3 connection" or "Editing <name>". */
    title: string;
    /** Where Save writes to, as shown to the user. */
    destination: string;
    /** The stored name when editing; a different name on save renames the connection. */
    originalName?: string;
    /** Values the form opens on: the stored env, or a draft brought back from the save preview. */
    existing?: S3FormResult;
}

type Snapshot = Omit<FormState, "lastTest" | "testedSnapshot">;

function takeSnapshot(state: FormState): Snapshot {
    return { name: state.name, nameTouched: state.nameTouched, authTouched: state.authTouched, env: { ...state.env } };
}

function restoreSnapshot(state: FormState, snapshot: Snapshot): void {
    Object.assign(state, { ...snapshot, env: { ...snapshot.env } });
}

function backendOf(state: FormState): Backend {
    return state.env.S3_BACKEND === "compatible" ? "compatible" : "aws";
}

function authOf(state: FormState): AuthMode {
    const auth = state.env.S3_AUTH;
    if(auth === "static" || auth === "profile" || auth === "default") return auth;
    return backendOf(state) === "aws" ? "default" : "static";
}

function deriveName(bucket: string): string {
    return bucket.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, maxConnectionNameLength("s3"));
}

function pathStyleOf(state: FormState): boolean {
    const value = state.env.S3_FORCE_PATH_STYLE;
    if(value === "true" || value === "false") return value === "true";
    return backendOf(state) === "compatible";
}

/** The env as it will be written: settings of a backend or auth not chosen are dropped. */
function finalizeEnv(state: FormState): Record<string, string> {
    const env: Record<string, string> = { ...state.env, S3_BACKEND: backendOf(state), S3_AUTH: authOf(state) };
    if(env.S3_BACKEND === "aws") { delete env.S3_ENDPOINT; delete env.S3_CHECKSUM_MODE; }
    if(env.S3_AUTH !== "static") for(const field of STATIC_KEY_ENV) delete env[field];
    if(env.S3_AUTH !== "profile") delete env.S3_PROFILE;
    return env;
}

function snapshotOf(state: FormState): string {
    return JSON.stringify([state.name, finalizeEnv(state)]);
}

/** Settings the entry cannot do without that are still empty, in display order. */
function missingFields(state: FormState): FieldId[] {
    const { env } = state;
    const missing: FieldId[] = [];
    if(!env.S3_BUCKET) missing.push("bucket");
    if(backendOf(state) === "compatible") {
        if(!env.S3_REGION) missing.push("region");
        if(!env.S3_ENDPOINT) missing.push("endpoint");
    }
    // An empty name only happens while the bucket is empty too; the name follows it.
    if(!state.name && env.S3_BUCKET) missing.push("name");
    if(authOf(state) === "static") {
        if(!env.S3_ACCESS_KEY_ID) missing.push("access-key");
        if(!env.S3_SECRET_ACCESS_KEY) missing.push("secret-key");
    }
    if(authOf(state) === "profile" && !env.S3_PROFILE) missing.push("profile");
    return missing;
}

/** A row of the form; one in `TYPED_FIELDS`, or the name, is typed where it is shown. */
function fieldRow(state: FormState, id: FieldId, value: string, hint?: string): FormRow<FieldId> {
    const name = SUB_FIELDS.includes(id) ? `  ${FIELD_NAMES[id]}` : FIELD_NAMES[id];
    const prefix = name.padEnd(FIELD_NAME_WIDTH);
    const row: FormRow<FieldId> = { value: id, key: id, label: `${prefix}${value}`, hint };
    const typed = TYPED_FIELDS[id];
    if(id === "name") row.edit = { prefix, text: state.name };
    else if(typed?.secret) {
        // nothing is drawn while a secret is typed, so its hint says what the keys do
        row.edit = { prefix, text: "", secret: true, hint: state.env[typed.env] ? `typing is hidden · empty keeps the current one · ${CLEAR_ANSWER} clears` : "typing is hidden" };
    }
    else if(typed != null) row.edit = { prefix, text: state.env[typed.env] ?? "", hint: typed.hint };
    return row;
}

/**
 * Stores a value typed in a row.
 *
 * @returns Why the text cannot be used, or null once it is stored.
 */
function applyTyped(state: FormState, id: FieldId, text: string): string | null {
    if(id === "name") {
        const name = text.trim();
        const max = maxConnectionNameLength("s3");
        if(name === "") {
            // emptied: the name follows the bucket again
            state.nameTouched = false;
            state.name = deriveName(state.env.S3_BUCKET ?? "");
        }
        else if(/^[A-Za-z0-9_-]+$/.test(name) == false || name.length > max) return `Use 1-${max} ASCII letters, digits, '-' and '_'.`;
        else { state.name = name; state.nameTouched = true; }
        return null;
    }

    const typed = TYPED_FIELDS[id];
    if(typed == null) return null;
    if(typed.secret) {
        // empty keeps what is there, the clear answer removes it
        if(text === CLEAR_ANSWER) delete state.env[typed.env];
        else if(text !== "") state.env[typed.env] = text;
        return null;
    }
    const value = typed.keepSpaces ? text : text.trim();
    if(value === "") delete state.env[typed.env];
    else state.env[typed.env] = value;
    if(id === "bucket" && state.nameTouched == false) state.name = deriveName(value);
    return null;
}

function secretValue(value: string | undefined, required: boolean): string {
    if(value) return "set";
    return required ? REQUIRED_MARK : "none";
}

/** Rows of the "More settings" list; session token and checksum only where they apply. */
function moreFieldsOf(state: FormState): FieldId[] {
    return MORE_FIELDS.filter((id) => (id !== "session-token" || authOf(state) === "static") && (id !== "checksum" || backendOf(state) === "compatible"));
}

/** "More settings" that differ from their defaults, so the collapsed row can say so. */
function changedMoreFields(state: FormState): FieldId[] {
    const { env } = state;
    return moreFieldsOf(state).filter((id) => {
        if(id === "path-style") return pathStyleOf(state) !== (backendOf(state) === "compatible");
        if(id === "checksum") return env.S3_CHECKSUM_MODE === "WHEN_REQUIRED";
        if(id === "limits") return LIMITS.some(([field]) => env[field]);
        const field = { "prefix": "S3_PREFIX", "description": "S3_DESCRIPTION", "local-root": "S3_LOCAL_ROOT", "session-token": "S3_SESSION_TOKEN", "ca-file": "S3_CA_FILE" }[id as string];
        return field != null && Boolean(env[field]);
    });
}

function moreRow(state: FormState, id: FieldId): FormRow<FieldId> {
    const { env } = state;
    const changedLimits = LIMITS.filter(([field]) => env[field]).length;
    const rows: Partial<Record<FieldId, [string, string?]>> = {
        "prefix": [env.S3_PREFIX ? JSON.stringify(env.S3_PREFIX) : "whole bucket", "keys must start with it"],
        "description": [env.S3_DESCRIPTION || "none", "shown to the agent"],
        "local-root": [env.S3_LOCAL_ROOT || "none", "existing folder; upload/download stay off without it"],
        "session-token": [secretValue(env.S3_SESSION_TOKEN, false), "temporary credentials only"],
        "path-style": [pathStyleOf(state) ? "yes" : "no", "enter toggles · bucket in the URL path"],
        "ca-file": [env.S3_CA_FILE || "system store"],
        "checksum": [env.S3_CHECKSUM_MODE || "WHEN_SUPPORTED"],
        "limits": [changedLimits === 0 ? "defaults" : `${changedLimits} changed`],
    };
    const [value, hint] = rows[id]!;
    return fieldRow(state, id, value, hint);
}

/** The form: every setting with its current value, then the actions. */
function buildRows(state: FormState, options: S3FormOptions): FormItem<FormValue>[] {
    const { env } = state;
    const backend = backendOf(state);
    const auth = authOf(state);
    const rows: FormItem<FormValue>[] = [];

    rows.push(fieldRow(state, "backend", BACKEND_LABELS[backend]));
    rows.push(fieldRow(state, "bucket", env.S3_BUCKET || REQUIRED_MARK, "general-purpose bucket name"));
    if(backend === "compatible") {
        rows.push(fieldRow(state, "region", env.S3_REGION || REQUIRED_MARK, "R2: auto · MinIO: us-east-1 · NCP: kr-standard"));
        rows.push(fieldRow(state, "endpoint", env.S3_ENDPOINT || REQUIRED_MARK, "root URL, https://host"));
    }
    else rows.push(fieldRow(state, "region", env.S3_REGION || "from AWS config", "empty uses the AWS SDK's region"));

    let nameHint = "what the agent sees";
    if(options.originalName != null && state.name !== options.originalName) nameHint = `renamed from ${options.originalName}`;
    else if(state.nameTouched == false) nameHint = "follows the bucket until you change it";
    rows.push(fieldRow(state, "name", state.name || "<bucket>", nameHint));

    rows.push(fieldRow(state, "auth", AUTH_LABELS[auth]));
    if(auth === "static") {
        rows.push(fieldRow(state, "access-key", secretValue(env.S3_ACCESS_KEY_ID, true)));
        rows.push(fieldRow(state, "secret-key", secretValue(env.S3_SECRET_ACCESS_KEY, true), "stored in the config file as plain text"));
    }
    if(auth === "profile") rows.push(fieldRow(state, "profile", env.S3_PROFILE || REQUIRED_MARK));

    rows.push(fieldRow(state, "readonly", env.S3_READONLY === "true" ? "yes" : "no", "enter toggles"));
    const changed = changedMoreFields(state);
    rows.push(fieldRow(state, "more", changed.length === 0 ? "defaults" : `${changed.length} changed`,
        changed.length === 0 ? "prefix, description, local folder, path-style …" : changed.map((id) => FIELD_NAMES[id].toLowerCase()).join(", ")));

    rows.push({ separator: true });
    const testHint = state.lastTest === "ok" ? "last run: OK" : state.lastTest === "failed" ? "last run: failed" : "not run yet";
    rows.push({ value: "test", key: "test", label: "Test the connection", hint: testHint });
    rows.push({ value: "save", key: "save", label: "Save", hint: `to ${options.destination}` });
    rows.push({ value: "cancel", key: "cancel", label: "Cancel" });
    return rows;
}

/**
 * Where the cursor goes after a setting is edited: the next row, so pressing Enter down the
 * list fills the form top to bottom. A parent setting skips the rows it just asked for.
 */
function nextCursor(state: FormState, options: S3FormOptions, edited: FieldId): FormValue {
    if(edited === "readonly" || edited === "path-style") return edited;
    const values = buildRows(state, options).flatMap((row) => "value" in row ? [row.value] : []);
    const followUps = FOLLOW_UPS[edited] ?? [];
    let index = values.indexOf(edited) + 1;
    while(index < values.length && followUps.includes(values[index] as FieldId)) index += 1;
    const next = values[index];
    return next == null || next === "test" ? "save" : next;
}

/** Optional text: Enter keeps the current value, `-` clears it. */
async function editOptional(prompter: Prompter, state: FormState, field: string, question: string, trim = true): Promise<void> {
    const answer = await prompter.ask(question, state.env[field], { trim });
    if(answer === "" || answer === CLEAR_ANSWER) delete state.env[field];
    else state.env[field] = answer;
}

async function editRequired(prompter: Prompter, state: FormState, field: string, question: string): Promise<void> {
    state.env[field] = await prompter.askRequired(question, state.env[field] || undefined);
}

/** Secret with three outcomes: a new value, Enter keeps the current one, `-` clears it. Never echoed. */
async function editSecret(prompter: Prompter, state: FormState, field: string, question: string): Promise<void> {
    const suffix = state.env[field] ? `(enter keeps current, ${CLEAR_ANSWER} clears)` : "(empty for none)";
    const answer = await prompter.askSecret(`${question} ${prompter.paint.dim(suffix)}`);
    if(answer === CLEAR_ANSWER) delete state.env[field];
    else if(answer !== "") state.env[field] = answer;
}

/** The seven numeric limits as their own list, each typed in its row; Esc or Done returns to the form. */
async function editLimits(prompter: Prompter, state: FormState): Promise<void> {
    let cursor = LIMITS[0][0];
    let editing: { value: string; text: string; error: string } | undefined;
    for(;;) {
        const width = Math.max(...LIMITS.map(([, label]) => label.length)) + 2;
        const items: FormItem<string>[] = LIMITS.map(([field, label, fallback]) => ({
            value: field, key: field, label: `${label.padEnd(width)}${state.env[field] ?? fallback}`, hint: state.env[field] ? `default ${fallback}` : "default",
            edit: { prefix: label.padEnd(width), text: state.env[field] ?? "", hint: `empty uses the default, ${fallback}` },
        }));
        items.push({ separator: true }, { value: "done", key: "done", label: "Done" });
        const pick: FormPick<string> = await pickFormRow(prompter, "Limits", items, { defaultValue: cursor, cancelValue: "done", editing });
        editing = undefined;
        const picked = pick.value;
        if(picked === "done") return;
        if(pick.typed != null) {
            const value = pick.typed.trim();
            if(value !== "" && /^\d+$/.test(value) == false) {
                editing = { value: picked, text: pick.typed, error: "Enter a positive whole number." };
                cursor = picked;
                continue;
            }
            if(value === "") delete state.env[picked];
            else state.env[picked] = value;
            const order = LIMITS.map(([field]) => field);
            cursor = pick.move === "previous" ? pick.previous ?? picked : order[order.indexOf(picked) + 1] ?? "done";
            continue;
        }
        // Off a TTY the row is picked by its key and its value read as the next line.
        const [, label] = LIMITS.find(([field]) => field === picked)!;
        for(;;) {
            const answer = await prompter.ask(`${label} (${CLEAR_ANSWER} uses the default)`, state.env[picked]);
            if(answer === "" || answer === CLEAR_ANSWER) { delete state.env[picked]; break; }
            if(/^\d+$/.test(answer)) { state.env[picked] = answer; break; }
            writeWarning(prompter, "Enter a positive whole number.");
        }
        cursor = picked;
    }
}

/**
 * The settings most connections leave at their defaults, as their own list. Esc inside an edit
 * restores that one setting; Esc or Done on the list returns to the form.
 */
async function editMore(prompter: Prompter, state: FormState, options: S3FormOptions): Promise<void> {
    await runMoreSettings(prompter, {
        rows: () => moreFieldsOf(state).map((id) => moreRow(state, id)),
        apply: (id, text) => applyTyped(state, id, text),
        edit: async (id) => {
            const before = takeSnapshot(state);
            try { await editField(prompter, state, options, id); }
            catch(error) {
                if(error instanceof PromptBackError) restoreSnapshot(state, before);
                throw error;
            }
        },
        // a toggle, and the limits list, leave the cursor where it was
        stays: (id) => id === "path-style" || id === "limits",
    });
}

/**
 * Edits one setting. A choice that brings new required settings with it (compatible storage,
 * static keys, a profile) asks for the missing ones right away.
 */
async function editField(prompter: Prompter, state: FormState, options: S3FormOptions, id: FieldId): Promise<void> {
    const { env } = state;

    if(id === "backend") {
        env.S3_BACKEND = await prompter.select<Backend>("Storage API", [
            { value: "aws", label: BACKEND_LABELS.aws },
            { value: "compatible", label: BACKEND_LABELS.compatible, hint: "R2, MinIO, NCP and other S3-compatible services" },
        ], { defaultValue: backendOf(state) });
        if(state.authTouched == false) env.S3_AUTH = backendOf(state) === "aws" ? "default" : "static";
        // On a TTY the cursor lands on the first row the choice still needs, ready to type.
        if(backendOf(state) === "compatible" && prompter.inPlace == false) {
            if(!env.S3_REGION) await editRequired(prompter, state, "S3_REGION", "Signing region (R2: auto, MinIO: us-east-1)");
            if(!env.S3_ENDPOINT) await editRequired(prompter, state, "S3_ENDPOINT", "Endpoint root URL (https://host)");
        }
        return;
    }
    if(id === "bucket") {
        await editRequired(prompter, state, "S3_BUCKET", "Bucket");
        if(state.nameTouched == false) state.name = deriveName(env.S3_BUCKET);
        return;
    }
    if(id === "region") {
        if(backendOf(state) === "compatible") await editRequired(prompter, state, "S3_REGION", "Signing region (R2: auto, MinIO: us-east-1)");
        else await editOptional(prompter, state, "S3_REGION", `Signing region (${CLEAR_ANSWER} uses AWS config)`);
        return;
    }
    if(id === "endpoint") { await editRequired(prompter, state, "S3_ENDPOINT", "Endpoint root URL (https://host)"); return; }
    if(id === "name") {
        const max = maxConnectionNameLength("s3");
        for(;;) {
            const name = await prompter.askRequired("Connection name", state.name || undefined);
            if(/^[A-Za-z0-9_-]+$/.test(name) && name.length <= max) { state.name = name; state.nameTouched = true; return; }
            writeWarning(prompter, `Use 1-${max} ASCII letters, digits, '-' and '_'.`);
        }
    }
    if(id === "auth") {
        env.S3_AUTH = await prompter.select<AuthMode>("Credentials", [
            { value: "static", label: AUTH_LABELS.static, hint: "stored in the config file as plain text" },
            { value: "profile", label: AUTH_LABELS.profile, hint: "a profile in ~/.aws/config" },
            { value: "default", label: AUTH_LABELS.default, hint: "uses this machine's AWS identity" },
        ], { defaultValue: authOf(state) });
        state.authTouched = true;
        if(prompter.inPlace == true) return;
        if(env.S3_AUTH === "static") {
            if(!env.S3_ACCESS_KEY_ID) await editSecret(prompter, state, "S3_ACCESS_KEY_ID", "Access key ID");
            if(!env.S3_SECRET_ACCESS_KEY) await editSecret(prompter, state, "S3_SECRET_ACCESS_KEY", "Secret access key");
        }
        if(env.S3_AUTH === "profile" && !env.S3_PROFILE) await editRequired(prompter, state, "S3_PROFILE", "AWS profile");
        return;
    }
    if(id === "access-key") { await editSecret(prompter, state, "S3_ACCESS_KEY_ID", "Access key ID"); return; }
    if(id === "secret-key") { await editSecret(prompter, state, "S3_SECRET_ACCESS_KEY", "Secret access key"); return; }
    if(id === "session-token") { await editSecret(prompter, state, "S3_SESSION_TOKEN", "Session token"); return; }
    if(id === "profile") { await editRequired(prompter, state, "S3_PROFILE", "AWS profile"); return; }
    // Spaces in a prefix are literal, so the answer is not trimmed.
    if(id === "prefix") { await editOptional(prompter, state, "S3_PREFIX", "Allowed literal prefix", false); return; }
    if(id === "readonly") { env.S3_READONLY = String(env.S3_READONLY !== "true"); return; }
    if(id === "local-root") { await editOptional(prompter, state, "S3_LOCAL_ROOT", "Local transfer folder"); return; }
    if(id === "description") { await editOptional(prompter, state, "S3_DESCRIPTION", "Description shown to the agent"); return; }
    if(id === "path-style") { env.S3_FORCE_PATH_STYLE = String(pathStyleOf(state) == false); return; }
    if(id === "ca-file") { await editOptional(prompter, state, "S3_CA_FILE", "Custom trusted CA file (empty = system store)"); return; }
    if(id === "checksum") {
        env.S3_CHECKSUM_MODE = await prompter.select("Checksum compatibility", [
            { value: "WHEN_SUPPORTED", label: "WHEN_SUPPORTED", hint: "default" },
            { value: "WHEN_REQUIRED", label: "WHEN_REQUIRED", hint: "for services that reject extra checksums" },
        ], { defaultValue: env.S3_CHECKSUM_MODE === "WHEN_REQUIRED" ? "WHEN_REQUIRED" : "WHEN_SUPPORTED" });
        return;
    }
    if(id === "limits") { await editLimits(prompter, state); return; }
    await editMore(prompter, state, options);
}

async function testConnection(prompter: Prompter, output: Writable, state: FormState): Promise<boolean> {
    output.write("\n");
    const connected = await runConnectionCheck(finalizeEnv(state), output);
    output.write("\n");
    await prompter.pause();
    state.lastTest = connected ? "ok" : "failed";
    if(connected) state.testedSnapshot = snapshotOf(state);
    return connected;
}

/**
 * The settings form for one S3 connection: the settings listed with their values and changed
 * where they are shown (typed in the row on a TTY, or through the list a row opens), in any
 * order. Test and Save sit below the settings.
 *
 * Esc inside anything a pick opened returns to the form with the setting as it was: the state
 * is snapshotted before the pick and restored on `PromptBackError`.
 *
 * @returns The name and env to write, or null when cancelled.
 */
export async function runS3Form(prompter: Prompter, output: Writable, options: S3FormOptions): Promise<S3FormResult | null> {
    const existing = options.existing;
    const state: FormState = existing != null
        ? { name: existing.name, nameTouched: true, authTouched: true, env: { ...existing.env }, lastTest: "never", testedSnapshot: null }
        : { name: "", nameTouched: false, authTouched: false, env: { S3_BACKEND: "aws", S3_AUTH: "default", S3_READONLY: "false" }, lastTest: "never", testedSnapshot: null };
    const initialSnapshot = snapshotOf(state);

    // On a TTY the list's own footer says what the keys do.
    if(prompter.inPlace == false) writeFormHelp(prompter, CLEAR_ANSWER);
    const previousTransient = prompter.transient;
    prompter.transient = true;
    try {
        let cursor: FormValue = "backend";
        let editing: { value: FormValue; text: string; error: string } | undefined;
        for(;;) {
            const pick: FormPick<FormValue> = await pickFormRow(prompter, options.title, buildRows(state, options), { defaultValue: cursor, cancelValue: "cancel", editing });
            editing = undefined;
            const picked: FormValue = pick.value;

            // A value typed in its row: keep it and move on, or keep the row open with the reason.
            if(pick.typed != null) {
                const problem = applyTyped(state, picked as FieldId, pick.typed);
                if(problem != null) {
                    editing = { value: picked, text: pick.typed, error: problem };
                    cursor = picked;
                    continue;
                }
                cursor = pick.move === "previous" ? pick.previous ?? picked : nextCursor(state, options, picked as FieldId);
                continue;
            }

            const before = takeSnapshot(state);
            try {
                if(picked === "cancel") {
                    if(snapshotOf(state) !== initialSnapshot && await prompter.askYesNo("Discard the changes?", false) == false) continue;
                    return null;
                }

                const missing = missingFields(state);
                if((picked === "test" || picked === "save") && missing.length > 0) {
                    writeWarning(prompter, `Fill in ${missing.map((field) => FIELD_NAMES[field]).join(", ")} first.`);
                    cursor = missing[0];
                    continue;
                }

                if(picked === "test") {
                    cursor = await testConnection(prompter, output, state) ? "save" : "test";
                    continue;
                }

                if(picked === "save") {
                    // Validate with the same parser the server uses to read the entry.
                    try { loadS3Profile(finalizeEnv(state)); }
                    catch(error) {
                        if(error instanceof ConfigError == false) throw error;
                        writeWarning(prompter, (error as ConfigError).message);
                        continue;
                    }
                    if(snapshotOf(state) !== state.testedSnapshot && await prompter.askYesNo("Test the connection before saving?", true)) {
                        if(await testConnection(prompter, output, state) == false) {
                            const next = await prompter.select("The check failed. What now?", [
                                { value: "back", key: "back", label: "Back to the settings" },
                                { value: "save", key: "save", label: "Save anyway", hint: "the storage may be unreachable from here" },
                                { value: "discard", key: "discard", label: "Discard", hint: "nothing is written" },
                            ], { defaultValue: "back", cancelValue: "back" });
                            if(next === "discard") return null;
                            if(next === "back") { cursor = "test"; continue; }
                        }
                    }
                    return { name: state.name, env: finalizeEnv(state) };
                }

                await editField(prompter, state, options, picked);
                cursor = nextCursor(state, options, picked);

                // A choice that brought required settings with it: on a TTY, land on the first one.
                const broughtAlong = missingFields(state).find((field) => field !== "bucket" && field !== "name");
                if(prompter.inPlace == true && (picked === "backend" || picked === "auth") && broughtAlong != null) cursor = broughtAlong;
            } catch(error) {
                // Esc anywhere a pick opened: the form comes back exactly as it was, cursor on the row.
                if(error instanceof PromptBackError == false) throw error;
                restoreSnapshot(state, before);
                cursor = picked;
            }
        }
    } finally {
        prompter.transient = previousTransient;
    }
}
