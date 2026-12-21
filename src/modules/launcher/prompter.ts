// Selection and rendering adapted from conn-mcp-ssh and conn-mcp-wsl.
import type { Readable, Writable } from "node:stream";
import { PromptBackError, PromptClosedError } from "../prompt-errors";

export { PromptBackError, PromptClosedError };

export interface SelectChoice<T extends string> {
    value: T;
    label: string;
    /** Dimmed text after the label. */
    hint?: string;
    /** A short status after the hint, drawn in its tone's color ("Update available 0.4.1"). */
    notice?: string;
    noticeTone?: "success" | "warning" | "error";
    /** What a line-mode answer may type besides the number and the label; defaults to `value`. */
    key?: string;
}

/** A non-selectable divider between groups of choices. */
export interface SelectSeparator {
    separator: true;
}

export type SelectItem<T extends string> = SelectChoice<T> | SelectSeparator;

export interface SelectOptions<T extends string> {
    /** Where the cursor starts, and what Enter picks on an empty line-mode answer. */
    defaultValue?: T;
    /** Returned on Esc instead of throwing `PromptBackError` — for a menu that has a "back" row of its own. */
    cancelValue?: T;
}

/** The subset of `tty.ReadStream` the key-driven prompts need; absent on pipes and in tests. */
interface TtyInput {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => unknown;
}

/** The subset of `tty.WriteStream` the renderer reads. */
interface TtyOutput {
    isTTY?: boolean;
    columns?: number;
}

const ESC = "\u001b";
const KEY_UP = [`${ESC}[A`, `${ESC}OA`];
const KEY_DOWN = [`${ESC}[B`, `${ESC}OB`];
const KEY_HOME = [`${ESC}[H`, `${ESC}OH`, `${ESC}[1~`, "\u0001"];
const KEY_END = [`${ESC}[F`, `${ESC}OF`, `${ESC}[4~`, "\u0005"];
const KEY_ENTER = ["\r", "\n"];
const KEY_CTRL_C = "\u0003";
const KEY_CTRL_D = "\u0004";

/** Splits a raw-mode chunk into keys: one character, or one whole escape sequence. */
function splitKeys(chunk: string): string[] {
    const keys: string[] = [];
    let index = 0;

    while (index < chunk.length) {
        const isSequence = chunk[index] === ESC && (chunk[index + 1] === "[" || chunk[index + 1] === "O");
        if (isSequence == true) {
            let end = index + 2;
            while (end < chunk.length && /[0-9;]/.test(chunk[end]) == true) {
                end += 1;
            }
            keys.push(chunk.slice(index, end + 1));
            index = end + 1;
            continue;
        }

        const codePoint = chunk.codePointAt(index) ?? 0;
        const character = String.fromCodePoint(codePoint);
        keys.push(character);
        index += character.length;
    }

    return keys;
}

/** Terminal columns a code point occupies — two for CJK, Hangul and the wide emoji blocks. */
function charWidth(codePoint: number): number {
    if (codePoint < 0x1100) {
        return 1;
    }

    const isWide = codePoint <= 0x115f
        || codePoint === 0x2329
        || codePoint === 0x232a
        || (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f)
        || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
        || (codePoint >= 0xf900 && codePoint <= 0xfaff)
        || (codePoint >= 0xfe30 && codePoint <= 0xfe4f)
        || (codePoint >= 0xff00 && codePoint <= 0xff60)
        || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
        || (codePoint >= 0x1f300 && codePoint <= 0x1f64f)
        || (codePoint >= 0x1f900 && codePoint <= 0x1f9ff)
        || (codePoint >= 0x20000 && codePoint <= 0x3fffd);

    if (isWide == true) {
        return 2;
    }

    return 1;
}

export function displayWidth(text: string): number {
    let width = 0;
    for (const character of text) {
        width += charWidth(character.codePointAt(0) ?? 0);
    }

    return width;
}

/** Pads with spaces to `width` terminal columns, counting wide characters as two. */
function padToWidth(text: string, width: number): string {
    const missing = width - displayWidth(text);
    if (missing <= 0) {
        return text;
    }

    return `${text}${" ".repeat(missing)}`;
}

/**
 * Label column width per item, measured within its group — the run of choices between
 * separators. One width for the whole list would push the hints of short action labels
 * ("Quit") out to wherever the longest host row ends.
 */
function groupLabelWidths<T extends string>(items: SelectItem<T>[]): number[] {
    const widths = items.map(() => 0);
    let groupStart = 0;

    for (let index = 0; index <= items.length; index += 1) {
        const atBoundary = index === items.length || "value" in items[index] == false;
        if (atBoundary == false) {
            continue;
        }

        let groupWidth = 0;
        for (let member = groupStart; member < index; member += 1) {
            const item = items[member] as SelectChoice<T>;
            groupWidth = Math.max(groupWidth, displayWidth(item.label));
        }
        for (let member = groupStart; member < index; member += 1) {
            widths[member] = groupWidth;
        }

        groupStart = index + 1;
    }

    return widths;
}

/**
 * Legacy Windows consoles render `❯` / `✔` as boxes; Windows Terminal, the VS Code
 * terminal and every non-Windows terminal draw them. Same rule inquirer's `figures` uses.
 */
function supportsUnicode(): boolean {
    if (process.platform !== "win32") {
        return true;
    }

    return process.env.WT_SESSION != null
        || process.env.TERM_PROGRAM === "vscode"
        || process.env.TERMINAL_EMULATOR === "JetBrains-JediTerm"
        || process.env.ConEmuTask != null;
}

interface Style {
    accent(text: string): string;
    success(text: string): string;
    warning(text: string): string;
    error(text: string): string;
    dim(text: string): string;
    bold(text: string): string;
}

function createStyle(enabled: boolean): Style {
    const paint = (open: number, close: number) => {
        return (text: string): string => {
            if (enabled == false || text === "") {
                return text;
            }
            return `${ESC}[${open}m${text}${ESC}[${close}m`;
        };
    };

    return {
        accent: paint(36, 39),
        success: paint(32, 39),
        warning: paint(33, 39),
        error: paint(31, 39),
        dim: paint(2, 22),
        bold: paint(1, 22),
    };
}

/** One piece of a rendered line: plain text and the style it is drawn with. */
interface LinePart {
    text: string;
    paint?: (text: string) => string;
}

export class Prompter {
    private lineBuffer = "";
    private readonly pendingLines: string[] = [];
    private lineWaiter: ((line: string | null) => void) | null = null;
    private inputEnded = false;
    private readonly onInputData = (chunk: string): void => {
        this.onData(chunk);
    };
    private readonly onInputEnd = (): void => {
        this.inputEnded = true;
        if(this.lineWaiter != null) {
            const waiter = this.lineWaiter;
            this.lineWaiter = null;
            waiter(null);
        }
        if(this.keyHandler != null) {
            this.keyHandler(KEY_CTRL_D);
        }
    };

    /** Set while a key-driven prompt owns the input. */
    private keyHandler: ((key: string) => void) | null = null;

    private readonly interactive: boolean;
    private readonly style: Style;
    private readonly symbols: { question: string; pointer: string; tick: string; rule: string };

    constructor(private readonly input: Readable, private readonly output: Writable, initialInput = "") {
        const ttyInput = input as TtyInput;
        const ttyOutput = output as TtyOutput;
        this.interactive = ttyInput.isTTY == true && ttyInput.setRawMode != null && ttyOutput.isTTY == true;
        this.style = createStyle(this.interactive == true && process.env.NO_COLOR == null);

        if (supportsUnicode() == true) {
            this.symbols = { question: "?", pointer: "❯", tick: "✔", rule: "─" };
        }
        else {
            this.symbols = { question: "?", pointer: ">", tick: "√", rule: "-" };
        }

        this.inputEnded = input.readableEnded;
        input.setEncoding("utf8");
        input.on("data", this.onInputData);
        input.on("end", this.onInputEnd);
        if(initialInput) this.onData(initialInput);
    }

    /** Stops reading so the process can exit once the command is done. */
    close(): void {
        if (this.interactive == true) {
            (this.input as TtyInput).setRawMode?.(false);
            this.output.write(`${ESC}[?25h`);
        }
        this.input.pause();
        this.input.off("data", this.onInputData);
        this.input.off("end", this.onInputEnd);
    }

    takePendingInput(): string {
        const text = this.pendingLines.map((line) => line + "\n").join("") + this.lineBuffer;
        this.pendingLines.length = 0;
        this.lineBuffer = "";
        return text;
    }

    get paint(): Style { return this.style; }

    /** Available content columns, leaving room for the terminal cursor. */
    get width(): number { return this.columns() - 1; }

    /** Start a fresh terminal page without erasing scrollback or emitting ANSI to pipes. */
    clearScreen(): void {
        if(this.interactive) this.output.write(`${ESC}[2J${ESC}[H`);
    }

    /** Keep results visible before navigating; Esc acknowledges them like Enter. */
    async acknowledge(): Promise<void> {
        try { await this.pause(); }
        catch(error) { if(!(error instanceof PromptBackError)) throw error; }
    }

    async pause(): Promise<void> {
        if(this.interactive) await this.readText("Press Enter to continue ");
    }

    write(text: string): void { this.output.write(text); }

    async askRequired(question: string, defaultValue?: string): Promise<string> {
        for(;;) {
            const answer = (await this.readText(`${question}${defaultValue ? ` (${defaultValue})` : ""}: `)).trim() || defaultValue;
            if(answer) return answer;
            this.write("  A value is required.\n");
        }
    }

    async askYesNo(question: string, defaultValue: boolean): Promise<boolean> {
        for(;;) {
            const answer = (await this.readText(`${question} (${defaultValue ? "Y/n" : "y/N"}): `)).trim().toLowerCase();
            if(!answer) return defaultValue;
            if(answer === "y" || answer === "yes") return true;
            if(answer === "n" || answer === "no") return false;
            this.write("  Enter y or n.\n");
        }
    }

    private async readText(prompt: string): Promise<string> {
        this.input.resume();
        this.output.write(prompt);
        if(!this.interactive) {
            const line = await this.readLine();
            if(line == null) throw new PromptClosedError();
            if(line === "ESC" || line === ESC) throw new PromptBackError();
            return line;
        }
        if(this.inputEnded) throw new PromptClosedError();
        (this.input as TtyInput).setRawMode?.(true);
        this.output.write(`${ESC}[?25h`);
        return new Promise((resolve, reject) => {
            let text = "";
            const finish = (error?: Error) => {
                this.keyHandler = null;
                (this.input as TtyInput).setRawMode?.(false);
                this.output.write("\n");
                if(error) reject(error); else resolve(text);
            };
            this.keyHandler = (key) => {
                if(key === KEY_CTRL_C || key === KEY_CTRL_D) return finish(new PromptClosedError());
                if(key === ESC) return finish(new PromptBackError());
                if(key === "\r" || key === "\n") return finish();
                if(key === "\b" || key === "\u007f") text = Array.from(text).slice(0, -1).join("");
                else if(key === "\u0015") text = "";
                else if(!/[\x00-\x1f\x7f]/.test(key)) text += key;
                this.output.write(`\r${ESC}[K${prompt}${text}`);
            };
        });
    }

    /**
     * Picks one of `items`. On a TTY: ↑/↓ move, 1–9 jump, Enter picks, Esc goes back. Off a
     * TTY: a numbered list, answered by number, key or label.
     *
     * @throws {PromptBackError} On Esc without a `cancelValue`.
     * @throws {PromptClosedError} On Ctrl+C or when the input closes.
     */
    async select<T extends string>(question: string, items: SelectItem<T>[], options?: SelectOptions<T>): Promise<T> {
        const choices = items.filter((item): item is SelectChoice<T> => "value" in item);
        if (choices.length === 0) {
            throw new Error("select needs at least one choice");
        }

        let startIndex = items.findIndex((item) => "value" in item && item.value === options?.defaultValue);
        if (startIndex < 0) {
            startIndex = items.findIndex((item) => "value" in item);
        }

        this.input.resume();
        let picked: T | null;
        if (this.interactive == true) {
            picked = await this.selectWithKeys(question, items, startIndex);
        }
        else {
            picked = await this.selectWithLines(question, items, startIndex);
        }

        if (picked != null) {
            return picked;
        }

        if (options?.cancelValue != null) {
            return options.cancelValue;
        }

        throw new PromptBackError();
    }

    private readLine(): Promise<string | null> {
        const queued = this.pendingLines.shift();
        if (queued != null) {
            return Promise.resolve(queued);
        }

        if (this.inputEnded == true) {
            return Promise.resolve(null);
        }

        return new Promise((resolve) => {
            this.lineWaiter = resolve;
        });
    }

    private onData(chunk: string): void {
        if (this.keyHandler != null) {
            for (const key of splitKeys(chunk)) {
                // A key that finishes the prompt hands the rest of the chunk to whatever
                // reads next; there is no next reader yet, so it is dropped, as a TTY would.
                if (this.keyHandler == null) {
                    break;
                }
                this.keyHandler(key);
            }
            return;
        }

        this.lineBuffer += chunk;

        let newlineIndex = this.lineBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
            const line = this.lineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
            this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);

            if (this.lineWaiter != null) {
                const waiter = this.lineWaiter;
                this.lineWaiter = null;
                waiter(line);
            }
            else {
                this.pendingLines.push(line);
            }

            newlineIndex = this.lineBuffer.indexOf("\n");
        }
    }

    private async selectWithLines<T extends string>(question: string, items: SelectItem<T>[], startIndex: number): Promise<T | null> {
        const choices = items.filter((item): item is SelectChoice<T> => "value" in item);
        const labelWidths = groupLabelWidths(items);

        this.output.write(`${this.symbols.question} ${question}\n`);

        let number = 0;
        for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            if ("value" in item == false) {
                this.output.write("\n");
                continue;
            }

            number += 1;
            let line = `  ${String(number).padStart(2)}) ${padToWidth(item.label, labelWidths[index])}`;
            if (item.hint != null && item.hint !== "") {
                line += `  ${item.hint}`;
            }
            if (item.notice != null && item.notice !== "") {
                line += `  ${item.notice}`;
            }
            this.output.write(`${line.trimEnd()}\n`);
        }

        const defaultChoice = items[startIndex] as SelectChoice<T>;
        const defaultNumber = choices.indexOf(defaultChoice) + 1;

        for (;;) {
            this.output.write(`Choice (${defaultNumber}): `);

            const line = await this.readLine();
            if (line == null) {
                throw new PromptClosedError();
            }

            if (line === ESC) {
                return null;
            }

            const answer = line.trim();
            if (answer === "") {
                return defaultChoice.value;
            }

            const index = Number(answer);
            if (Number.isInteger(index) == true && index >= 1 && index <= choices.length) {
                return choices[index - 1].value;
            }

            const lowered = answer.toLowerCase();
            const matched = choices.find((choice) => {
                const key = choice.key ?? choice.value;
                return key.toLowerCase() === lowered || choice.label.toLowerCase() === lowered;
            });
            if (matched != null) {
                return matched.value;
            }

            this.output.write(`  Pick a number from 1 to ${choices.length}.\n`);
        }
    }

    // ── TTY rendering ──────────────────────────────────────────────────────

    private columns(): number {
        const columns = (this.output as TtyOutput).columns;
        if (columns == null || columns < 20) {
            return 80;
        }

        return columns;
    }

    /** Joins styled parts, cutting the text (not the styles) once `width` columns are used. */
    private fitLine(parts: LinePart[], width: number): string {
        let used = 0;
        let line = "";

        for (const part of parts) {
            let text = "";
            for (const character of part.text) {
                const characterWidth = charWidth(character.codePointAt(0) ?? 0);
                if (used + characterWidth > width) {
                    break;
                }
                used += characterWidth;
                text += character;
            }

            if (part.paint != null) {
                line += part.paint(text);
            }
            else {
                line += text;
            }

            if (used >= width) {
                break;
            }
        }

        return line;
    }

    /** The one-line record an answered prompt leaves behind on a TTY. */
    private writeAnswered(question: string, answer: string): void {
        if (this.interactive == false) {
            return;
        }

        this.output.write(`${this.style.success(this.symbols.tick)} ${question} ${this.style.dim("·")} ${this.style.accent(answer)}\n`);
    }

    /** @returns The picked value, or null on Esc. */
    private selectWithKeys<T extends string>(question: string, items: SelectItem<T>[], startIndex: number): Promise<T | null> {
        const ttyInput = this.input as TtyInput;
        const selectableIndexes = items.flatMap((item, index) => {
            if ("value" in item) {
                return [index];
            }
            return [];
        });
        const labelWidths = groupLabelWidths(items);
        const ruleWidth = Math.min(Math.max(...labelWidths), 24);

        let active = startIndex;
        let renderedLines = 0;

        const draw = (lines: string[]): void => {
            let text = "";
            if (renderedLines > 1) {
                text += `${ESC}[${renderedLines - 1}A`;
            }
            text += `\r${ESC}[J${lines.join("\n")}`;
            this.output.write(text);
            renderedLines = lines.length;
        };

        const buildLines = (): string[] => {
            const width = this.columns() - 1;
            const lines = [
                this.fitLine([
                    { text: this.symbols.question, paint: this.style.accent },
                    { text: " " },
                    { text: question, paint: this.style.bold },
                ], width),
            ];

            for (let index = 0; index < items.length; index += 1) {
                const item = items[index];
                if ("value" in item == false) {
                    lines.push(this.fitLine([{ text: `  ${this.symbols.rule.repeat(ruleWidth)}`, paint: this.style.dim }], width));
                    continue;
                }

                const isActive = index === active;
                const parts: LinePart[] = [];
                if (isActive == true) {
                    parts.push({ text: `${this.symbols.pointer} `, paint: this.style.accent });
                    parts.push({ text: padToWidth(item.label, labelWidths[index]), paint: this.style.accent });
                }
                else {
                    parts.push({ text: "  " });
                    parts.push({ text: padToWidth(item.label, labelWidths[index]) });
                }

                if (item.hint != null && item.hint !== "") {
                    parts.push({ text: `  ${item.hint}`, paint: this.style.dim });
                }
                if (item.notice != null && item.notice !== "") {
                    parts.push({ text: `  ${item.notice}`, paint: this.style[item.noticeTone ?? "warning"] });
                }

                lines.push(this.fitLine(parts, width));
            }

            lines.push(this.fitLine([{ text: "↑↓ move · enter select · esc back", paint: this.style.dim }], width));

            return lines;
        };

        const move = (step: number): void => {
            const position = selectableIndexes.indexOf(active);
            const next = (position + step + selectableIndexes.length) % selectableIndexes.length;
            active = selectableIndexes[next];
        };

        return new Promise<T | null>((resolve, reject) => {
            const finish = (): void => {
                this.keyHandler = null;
                ttyInput.setRawMode?.(false);
                draw([]);
                this.output.write(`${ESC}[?25h`);
            };

            this.keyHandler = (key: string) => {
                if (key === KEY_CTRL_C || key === KEY_CTRL_D) {
                    finish();
                    reject(new PromptClosedError());
                    return;
                }

                if (KEY_ENTER.includes(key) == true) {
                    const picked = items[active] as SelectChoice<T>;
                    finish();
                    this.writeAnswered(question, picked.label);
                    resolve(picked.value);
                    return;
                }

                if (key === ESC) {
                    finish();
                    resolve(null);
                    return;
                }

                if (KEY_UP.includes(key) == true) {
                    move(-1);
                }
                else if (KEY_DOWN.includes(key) == true) {
                    move(1);
                }
                else if (KEY_HOME.includes(key) == true) {
                    active = selectableIndexes[0];
                }
                else if (KEY_END.includes(key) == true) {
                    active = selectableIndexes[selectableIndexes.length - 1];
                }
                else if (/^[1-9]$/.test(key) == true && Number(key) <= selectableIndexes.length) {
                    active = selectableIndexes[Number(key) - 1];
                }
                else {
                    return;
                }

                draw(buildLines());
            };

            ttyInput.setRawMode?.(true);
            this.output.write(`${ESC}[?25l`);
            draw(buildLines());
        });
    }
}
