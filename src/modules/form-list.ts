import { displayWidth } from "@/modules/launcher/prompter";
import { PromptBackError, PromptClosedError } from "@/modules/prompt-errors";

/** A row of a settings form. `edit` marks a text, number or secret setting that is typed in place. */
export interface FormRow<T extends string> {
    value: T;
    /** The whole row as shown when it is not being edited: the setting's name column, then its value. */
    label: string;
    hint?: string;
    key?: string;
    edit?: {
        /** The name column, padded: what stays on the row while its value is typed. */
        prefix: string;
        /** What `→` / `End` start editing; a secret passes "" so its value never reaches the screen. */
        text: string;
        secret?: boolean;
        /** Shown instead of `hint` while the row is being edited. */
        hint?: string;
    };
}

export interface FormSeparator {
    separator: true;
}

export type FormItem<T extends string> = FormRow<T> | FormSeparator;

export interface FormPick<T extends string> {
    value: T;
    /** Set when the row was typed in place; absent for a row picked with Enter, and always off a TTY. */
    typed?: string;
    /** Which way the cursor left a typed row. */
    move?: "next" | "previous";
    /** The row above the typed one, for `move: "previous"`. */
    previous?: T;
}

export interface FormPickOptions<T extends string> {
    defaultValue?: T;
    /** Returned on Esc from a row that is not being edited. */
    cancelValue: T;
    /** Reopens a row mid-edit with the text that failed validation and the reason. */
    editing?: { value: T; text: string; error: string };
}

interface Paint {
    accent(text: string): string;
    warning(text: string): string;
    dim(text: string): string;
    bold(text: string): string;
}

/** What the form list needs from a kind's prompter. */
export interface FormPrompter {
    /** Hands every raw key to `onKey` until the returned function is called; null off a TTY. */
    captureKeys(onKey: (key: string) => void): (() => void) | null;
    select<T extends string>(question: string, items: FormItem<T>[], options?: { defaultValue?: T; cancelValue?: T }): Promise<T>;
    write(text: string): void;
    readonly width: number;
    readonly paint: Paint;
    readonly marks: { question: string; pointer: string; rule: string };
}

const ESC = "\u001b";
const KEY_UP = [`${ESC}[A`, `${ESC}OA`];
const KEY_DOWN = [`${ESC}[B`, `${ESC}OB`];
const KEY_RIGHT = [`${ESC}[C`, `${ESC}OC`];
const KEY_LEFT = [`${ESC}[D`, `${ESC}OD`];
const KEY_HOME = [`${ESC}[H`, `${ESC}OH`, `${ESC}[1~`, "\u0001"];
const KEY_END = [`${ESC}[F`, `${ESC}OF`, `${ESC}[4~`, "\u0005"];
const KEY_DELETE = [`${ESC}[3~`];
const KEY_SHIFT_TAB = `${ESC}[Z`;
const KEY_TAB = "\t";
const KEY_ENTER = ["\r", "\n"];
const KEY_BACKSPACE = ["\u007f", "\b"];
const KEY_CTRL_C = "\u0003";
const KEY_CTRL_D = "\u0004";
const KEY_CTRL_U = "\u0015";

interface Part {
    text: string;
    paint?: (text: string) => string;
}

/** Joins styled parts, cutting the text (not the styles) once `width` columns are used. */
function fitLine(parts: Part[], width: number): string {
    let used = 0;
    let line = "";
    for(const part of parts) {
        let text = "";
        for(const character of part.text) {
            const characterWidth = displayWidth(character);
            if(used + characterWidth > width) {
                break;
            }
            used += characterWidth;
            text += character;
        }
        line += part.paint != null ? part.paint(text) : text;
        if(used >= width) {
            break;
        }
    }
    return line;
}

/** Label column width per item, measured within its group: the run of rows between separators. */
function groupLabelWidths<T extends string>(items: FormItem<T>[]): number[] {
    const widths = items.map(() => 0);
    let groupStart = 0;
    for(let index = 0; index <= items.length; index += 1) {
        if(index < items.length && "value" in items[index]) {
            continue;
        }
        let groupWidth = 0;
        for(let member = groupStart; member < index; member += 1) {
            groupWidth = Math.max(groupWidth, displayWidth((items[member] as FormRow<T>).label));
        }
        for(let member = groupStart; member < index; member += 1) {
            widths[member] = groupWidth;
        }
        groupStart = index + 1;
    }
    return widths;
}

/**
 * One pass over a settings form: the rows are listed with their values, and a row with `edit`
 * is typed where it is shown instead of opening a prompt.
 *
 * Keys on a TTY:
 *  - ↑ / ↓ / Tab move; Enter picks a row, or steps past a typed one
 *  - a printable key on a typed row replaces its value; → or End edits the existing one
 *  - while typing: Enter, Tab or ↓ keep the text and go down, ↑ keeps it and goes up,
 *    Esc puts the previous value back and stays on the row
 *  - Esc on a row not being typed returns `cancelValue`
 *
 * Digits are input here, so they do not jump to a row as they do in a plain list.
 * Off a TTY this is the prompter's numbered list, and the caller reads the value as the next line.
 *
 * @throws {PromptClosedError} On Ctrl+C, Ctrl+D or when the input closes.
 */
export function pickFormRow<T extends string>(
    prompter: FormPrompter,
    title: string,
    items: FormItem<T>[],
    options: FormPickOptions<T>,
): Promise<FormPick<T>> {
    const selectable = items.flatMap((item, index) => ("value" in item ? [index] : []));
    if(selectable.length === 0) {
        throw new Error("a form needs at least one row");
    }

    const labelWidths = groupLabelWidths(items);
    const ruleWidth = Math.min(Math.max(...labelWidths), 24);
    const rowAt = (index: number): FormRow<T> => items[index] as FormRow<T>;

    const wanted = options.editing?.value ?? options.defaultValue;
    let active = items.findIndex((item) => "value" in item && item.value === wanted);
    if(active < 0) {
        active = selectable[0];
    }

    // null while the cursor only rests on a row
    let buffer: string[] | null = null;
    let caret = 0;
    let error: string | undefined;
    if(options.editing != null && rowAt(active).edit != null && rowAt(active).value === options.editing.value) {
        buffer = [...options.editing.text];
        caret = buffer.length;
        error = options.editing.error;
    }

    return new Promise<FormPick<T>>((resolve, reject) => {
        // index of the line the terminal cursor sits on after the last draw
        let cursorLine = 0;

        const draw = (): void => {
            const width = prompter.width;
            const { paint, marks } = prompter;
            const lines = [fitLine([{ text: marks.question, paint: paint.accent }, { text: " " }, { text: title, paint: paint.bold }], width)];
            let caretAt: { line: number; column: number } | null = null;

            for(let index = 0; index < items.length; index += 1) {
                const item = items[index];
                if("value" in item == false) {
                    lines.push(fitLine([{ text: `  ${marks.rule.repeat(ruleWidth)}`, paint: paint.dim }], width));
                    continue;
                }

                if(index === active && buffer != null && item.edit != null) {
                    // "  Port             " + the typed text, scrolled so the caret stays in view
                    const prefix = item.edit.prefix;
                    const room = Math.max(4, width - 2 - displayWidth(prefix) - 1);
                    let start = 0;
                    while(displayWidth(buffer.slice(start, caret).join("")) > room) {
                        start += 1;
                    }
                    let shown = "";
                    if(item.edit.secret != true) {
                        shown = buffer.slice(start).join("");
                    }
                    const parts: Part[] = [
                        { text: `${marks.pointer} `, paint: paint.accent },
                        { text: prefix, paint: paint.accent },
                        { text: shown },
                    ];
                    const note = error ?? item.edit.hint ?? item.hint;
                    if(note != null && note !== "") {
                        parts.push({ text: `  ${note}`, paint: error != null ? paint.warning : paint.dim });
                    }
                    let column = 2 + displayWidth(prefix);
                    if(item.edit.secret != true) {
                        column += displayWidth(buffer.slice(start, caret).join(""));
                    }
                    caretAt = { line: lines.length, column: Math.min(column, width) };
                    lines.push(fitLine(parts, width));
                    continue;
                }

                const parts: Part[] = [];
                const label = item.label + " ".repeat(Math.max(0, labelWidths[index] - displayWidth(item.label)));
                if(index === active) {
                    parts.push({ text: `${marks.pointer} `, paint: paint.accent }, { text: label, paint: paint.accent });
                }
                else {
                    parts.push({ text: "  " }, { text: label });
                }
                if(item.hint != null && item.hint !== "") {
                    parts.push({ text: `  ${item.hint}`, paint: paint.dim });
                }
                lines.push(fitLine(parts, width));
            }

            let footer = "↑↓ move · enter select · esc back";
            if(buffer != null) {
                footer = "enter next · ↑↓ keep and move · esc undo";
            }
            else if(rowAt(active).edit != null) {
                footer = "type to replace · → edit · ↑↓ move · esc back";
            }
            lines.push(fitLine([{ text: footer, paint: paint.dim }], width));

            let text = "";
            if(cursorLine > 0) {
                text += `${ESC}[${cursorLine}A`;
            }
            text += `\r${ESC}[J${lines.join("\n")}`;
            if(caretAt == null) {
                text += `${ESC}[?25l`;
                cursorLine = lines.length - 1;
            }
            else {
                const up = lines.length - 1 - caretAt.line;
                if(up > 0) {
                    text += `${ESC}[${up}A`;
                }
                text += "\r";
                if(caretAt.column > 0) {
                    text += `${ESC}[${caretAt.column}C`;
                }
                text += `${ESC}[?25h`;
                cursorLine = caretAt.line;
            }
            prompter.write(text);
        };

        const move = (step: number): void => {
            const position = selectable.indexOf(active);
            active = selectable[(position + step + selectable.length) % selectable.length];
        };

        const onKey = (key: string): void => {
            const finish = (): void => {
                stop?.();
                let text = "";
                if(cursorLine > 0) {
                    text += `${ESC}[${cursorLine}A`;
                }
                prompter.write(`${text}\r${ESC}[J${ESC}[?25h`);
            };

            if(key === KEY_CTRL_C || key === KEY_CTRL_D) {
                finish();
                reject(new PromptClosedError());
                return;
            }

            const row = rowAt(active);

            if(buffer != null) {
                const goesUp = KEY_UP.includes(key) == true || key === KEY_SHIFT_TAB;
                const goesDown = KEY_ENTER.includes(key) == true || KEY_DOWN.includes(key) == true || key === KEY_TAB;
                if(goesUp == true || goesDown == true) {
                    const position = selectable.indexOf(active);
                    const pick: FormPick<T> = { value: row.value, typed: buffer.join(""), move: goesUp == true ? "previous" : "next" };
                    if(position > 0) {
                        pick.previous = rowAt(selectable[position - 1]).value;
                    }
                    finish();
                    resolve(pick);
                    return;
                }

                if(key === ESC) {
                    buffer = null;
                    error = undefined;
                }
                else if(KEY_BACKSPACE.includes(key) == true) {
                    if(caret > 0) {
                        buffer.splice(caret - 1, 1);
                        caret -= 1;
                    }
                }
                else if(KEY_DELETE.includes(key) == true) {
                    buffer.splice(caret, 1);
                }
                else if(KEY_LEFT.includes(key) == true) {
                    caret = Math.max(0, caret - 1);
                }
                else if(KEY_RIGHT.includes(key) == true) {
                    caret = Math.min(buffer.length, caret + 1);
                }
                else if(KEY_HOME.includes(key) == true) {
                    caret = 0;
                }
                else if(KEY_END.includes(key) == true) {
                    caret = buffer.length;
                }
                else if(key === KEY_CTRL_U) {
                    buffer = [];
                    caret = 0;
                }
                else if(key.startsWith(ESC) == false && (key.codePointAt(0) ?? 0) >= 0x20) {
                    buffer.splice(caret, 0, key);
                    caret += 1;
                    error = undefined;
                }
                else {
                    return;
                }
                draw();
                return;
            }

            if(key === ESC) {
                finish();
                resolve({ value: options.cancelValue });
                return;
            }

            if(KEY_ENTER.includes(key) == true) {
                if(row.edit != null) {
                    // Enter down a column of typed rows walks the form top to bottom
                    move(1);
                    draw();
                    return;
                }
                finish();
                resolve({ value: row.value });
                return;
            }

            if(KEY_UP.includes(key) == true || key === KEY_SHIFT_TAB) {
                move(-1);
            }
            else if(KEY_DOWN.includes(key) == true || key === KEY_TAB) {
                move(1);
            }
            else if(row.edit != null && (KEY_RIGHT.includes(key) == true || KEY_END.includes(key) == true)) {
                buffer = [...row.edit.text];
                caret = buffer.length;
            }
            else if(KEY_HOME.includes(key) == true) {
                active = selectable[0];
            }
            else if(KEY_END.includes(key) == true) {
                active = selectable[selectable.length - 1];
            }
            else if(row.edit != null && key.startsWith(ESC) == false && (key.codePointAt(0) ?? 0) >= 0x20 && key !== "\u007f") {
                buffer = [key];
                caret = 1;
            }
            else {
                return;
            }
            draw();
        };

        const stop = prompter.captureKeys(onKey);
        if(stop == null) {
            prompter.select(title, items, { defaultValue: options.defaultValue, cancelValue: options.cancelValue })
                .then((value) => { resolve({ value: value }); }, reject);
            return;
        }

        draw();
    });
}

/**
 * The list a "More settings" row opens: optional settings as form rows, ending in Done.
 * Esc leaves it like Done; what was typed stays.
 *
 * @param section.rows   The rows as they stand now; a choice may add or drop the rows under it.
 * @param section.apply  Stores a value typed in a row; returns why it cannot be used, or null.
 * @param section.edit   Changes a row picked with Enter (a toggle, a list) or, off a TTY, read as the
 *                       next line. A `PromptBackError` from it leaves the row as it was.
 * @param section.stays  True for a row the cursor stays on after Enter: a toggle, so a second Enter flips it back.
 */
export async function runMoreSettings<T extends string>(
    prompter: FormPrompter,
    section: { rows(): FormRow<T>[]; apply(id: T, text: string): string | null; edit(id: T): Promise<void>; stays?(id: T): boolean },
): Promise<void> {
    type Value = T | "done";
    let cursor: Value | undefined;
    let editing: { value: Value; text: string; error: string } | undefined;

    for(;;) {
        const rows: FormItem<Value>[] = [...section.rows(), { separator: true }, { value: "done", key: "done", label: "Done" }];
        const pick: FormPick<Value> = await pickFormRow(prompter, "More settings", rows, { defaultValue: cursor, cancelValue: "done", editing: editing });
        editing = undefined;

        if(pick.value === "done") {
            return;
        }
        const id = pick.value as T;
        // read after the change: the row below may be one the choice just brought along
        const following = (): Value => {
            const order = section.rows().map((row) => row.value);
            return order[order.indexOf(id) + 1] ?? "done";
        };

        if(pick.typed != null) {
            const problem = section.apply(id, pick.typed);
            if(problem != null) {
                editing = { value: id, text: pick.typed, error: problem };
                cursor = id;
                continue;
            }
            cursor = following();
            if(pick.move === "previous") {
                cursor = pick.previous ?? id;
            }
            continue;
        }

        try {
            await section.edit(id);
            cursor = following();
            if(section.stays?.(id) == true) {
                cursor = id;
            }
        }
        catch(error) {
            if(error instanceof PromptBackError == false) {
                throw error;
            }
            cursor = id;
        }
    }
}
