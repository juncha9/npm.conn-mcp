import { PassThrough } from "node:stream";

const ESC = "\u001b";
export const KEYS = { ESC, UP: `${ESC}[A`, DOWN: `${ESC}[B`, RIGHT: `${ESC}[C`, ENTER: "\r", CTRL_U: "\u0015" };

/** Types a word as separate keys, the way a person does. */
export const word = (text: string): string[] => [...text];

/**
 * A stream pair that looks like a terminal, with the keys and the frame a form test needs.
 * Stub WT_SESSION in the test so the Unicode pointer is drawn wherever the suite runs.
 */
export function formTerminal(columns = 100) {
    const rawModes: boolean[] = [];
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (mode: boolean) => { rawModes.push(mode); } });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns });
    let written = "";
    output.on("data", (chunk: Buffer) => { written += chunk.toString(); });

    const press = async (...keys: string[]): Promise<void> => {
        for(const key of keys) {
            input.write(key);
            await new Promise((resolve) => { setImmediate(resolve); });
        }
    };
    /** The frame on screen now: what was drawn after the last clear. */
    const frame = (): string => written.slice(written.lastIndexOf(`${ESC}[J`) + 3).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    /** The row the pointer is on. */
    const active = (): string => frame().split("\n").find((line) => line.startsWith("❯ ")) ?? "";
    /** Moves down until the pointer is on the row that starts with `label`. */
    const goTo = async (label: string): Promise<void> => {
        for(let step = 0; step < 40 && active().slice(2).trimStart().startsWith(label) == false; step += 1) {
            await press(KEYS.DOWN);
        }
        if(active().slice(2).trimStart().startsWith(label) == false) {
            throw new Error(`no row "${label}" in:\n${frame()}`);
        }
    };
    return { input, output, press, frame, active, goTo, rawModes, screen: () => written };
}
