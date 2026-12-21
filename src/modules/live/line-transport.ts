import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Readable, Writable } from "node:stream";

/** What one process's reader gives the next: complete lines not yet handled, and the unfinished one. */
export interface Handoff { held: string[]; partial: string }

/** Id of the replayed initialize request; its response is the server's own and never reaches the client. */
const REPLAY_ID = "conn-takeover-initialize";

/**
 * Newline-delimited JSON-RPC over stdio, like the SDK's stdio transport, plus what a version
 * switch needs and the SDK's transport cannot give:
 *  - `hold()` keeps incoming lines instead of handing them to the server, while new code loads
 *  - `release()` stops reading and returns the held lines and any half-read line, once
 *  - it remembers the client's `initialize` request, so a new server can replay it
 *  - it counts requests not answered yet, so a switch waits for an idle moment
 * Exactly one reader is attached to stdin at a time: the old one detaches in `release()`, and
 * stdin stays paused until the new one starts.
 */
export class LineTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    /** The client's initialize request, as received. */
    initialize?: JSONRPCMessage;
    /** Called before each incoming line is handled, while not holding; may call `hold()`. */
    beforeLine?: () => void;
    /** Called after each response is written. */
    afterResponse?: () => void;

    private buffer: string;
    private holding = false;
    private held: string[];
    private released = false;
    private started = false;
    private readonly pending = new Set<string | number>();
    private readonly onData = (chunk: Buffer | string) => this.receive(String(chunk));
    private readonly onError = (error: Error) => this.onerror?.(error);

    constructor(private readonly input: Readable = process.stdin, private readonly output: Writable = process.stdout, handoff?: Handoff) {
        this.buffer = handoff?.partial ?? "";
        this.held = [...(handoff?.held ?? [])];
        // A taken-over reader holds until the new server has replayed initialize, then resumes.
        this.holding = handoff != null;
    }

    /** Requests received and not answered yet. */
    get inFlight(): number { return this.pending.size; }

    async start(): Promise<void> {
        if(this.started) throw new Error("LineTransport already started.");
        this.started = true;
        this.input.on("data", this.onData);
        this.input.on("error", this.onError);
        this.input.resume();
    }

    /**
     * Handles a message as if the client had sent it, before any held line: the initialize
     * replay of a new server. Its response is dropped.
     */
    replay(message: JSONRPCMessage): void {
        const copy = "id" in message && "method" in message ? { ...message, id: REPLAY_ID } : message;
        this.onmessage?.(copy as JSONRPCMessage);
    }

    hold(): void { this.holding = true; }

    /** Hands the held lines to the server, in order, and goes back to reading. */
    resume(): void {
        this.holding = false;
        const lines = this.held.splice(0);
        for(const line of lines) this.handle(line);
    }

    release(): Handoff {
        if(this.released) throw new Error("LineTransport already released.");
        this.released = true;
        this.input.pause();
        this.input.off("data", this.onData);
        this.input.off("error", this.onError);
        const handoff = { held: this.held.splice(0), partial: this.buffer };
        this.buffer = "";
        return handoff;
    }

    async send(message: JSONRPCMessage): Promise<void> {
        if(this.released) return;
        const isResponse = "id" in message && !("method" in message);
        if(isResponse && message.id === REPLAY_ID) return;
        if(isResponse && message.id != null) this.pending.delete(message.id);
        await new Promise<void>(resolve => {
            if(this.output.write(JSON.stringify(message) + "\n")) resolve();
            else this.output.once("drain", resolve);
        });
        if(isResponse) this.afterResponse?.();
    }

    async close(): Promise<void> {
        if(!this.released) {
            this.input.off("data", this.onData);
            this.input.off("error", this.onError);
        }
        this.onclose?.();
    }

    private receive(text: string): void {
        this.buffer += text;
        for(;;) {
            const end = this.buffer.indexOf("\n");
            if(end < 0) return;
            const line = this.buffer.slice(0, end).replace(/\r$/, "");
            this.buffer = this.buffer.slice(end + 1);
            if(line.trim() === "") continue;
            if(!this.holding) this.beforeLine?.();
            if(this.holding) this.held.push(line);
            else this.handle(line);
        }
    }

    private handle(line: string): void {
        let message: JSONRPCMessage;
        try { message = JSONRPCMessageSchema.parse(JSON.parse(line)); }
        catch(error) {
            this.onerror?.(error instanceof Error ? error : new Error("Invalid JSON-RPC message."));
            return;
        }
        if("method" in message && message.method === "initialize" && "id" in message) this.initialize = message;
        if("method" in message && "id" in message) this.pending.add(message.id);
        this.onmessage?.(message);
    }
}
