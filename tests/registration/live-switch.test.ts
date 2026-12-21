import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LineTransport } from "@/modules/live/line-transport";
import { serveCatalog, type CatalogInstance } from "@/modules/live/serve";

const request = (id: number, method = "tools/list") => JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) + "\n";

describe("LineTransport", () => {
    it("holds lines, then hands over complete and half-read lines exactly once", async () => {
        const input = new PassThrough(), output = new PassThrough();
        const transport = new LineTransport(input, output);
        const seen: unknown[] = [];
        transport.onmessage = message => seen.push(message);
        await transport.start();
        input.write(request(1));
        await new Promise(resolve => setImmediate(resolve));
        transport.hold();
        input.write(request(2) + `{"jsonrpc":"2.0","id":3,`);
        await new Promise(resolve => setImmediate(resolve));
        expect(seen).toHaveLength(1);
        expect(transport.inFlight).toBe(1);
        const handoff = transport.release();
        expect(handoff.held).toEqual([request(2).trim()]);
        expect(handoff.partial).toBe(`{"jsonrpc":"2.0","id":3,`);
        expect(() => transport.release()).toThrow();
    });

    it("replays initialize without answering the client, then resumes the handed-over lines", async () => {
        const input = new PassThrough(), output = new PassThrough();
        let written = "";
        output.on("data", chunk => { written += chunk; });
        const transport = new LineTransport(input, output, { held: [request(7).trim()], partial: "" });
        const seen: Array<{ id?: unknown; method?: string }> = [];
        transport.onmessage = message => seen.push(message as { id?: unknown; method?: string });
        await transport.start();
        transport.replay({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} } as never);
        await transport.send({ jsonrpc: "2.0", id: seen[0].id as string, result: {} });
        expect(written).toBe("");
        transport.resume();
        expect(seen.map(item => item.id)).toEqual(["conn-takeover-initialize", 7]);
    });
});

describe("version switch", () => {
    let root: string;
    const cleanups: Array<() => void> = [];
    beforeEach(() => {
        // Under node_modules, as an installed package is; a linked checkout never switches.
        root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "conn-mcp-live-")), "node_modules", "pkg");
        fs.mkdirSync(path.join(root, "lib"), { recursive: true });
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    });
    afterEach(() => {
        for(const cleanup of cleanups.splice(0)) cleanup();
        fs.rmSync(path.resolve(root, "..", ".."), { recursive: true, force: true });
    });

    async function start(busy: () => boolean) {
        const input = new PassThrough(), output = new PassThrough();
        const logs: string[] = [];
        const server = new McpServer({ name: "fake", version: "1.0.0" });
        server.registerTool("ping", {}, () => ({ content: [{ type: "text", text: "pong" }] }));
        const instance: CatalogInstance = { server, connectionCount: 0, clientInstructions: "", busy, shutdown: () => {} };
        const exit = vi.fn();
        // serveCatalog listens on the process; take those listeners off again after the test.
        const events = ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"];
        const listeners = (event: string) => process.listeners(event as "SIGINT");
        const before = new Map(events.map(event => [event, listeners(event).length]));
        await serveCatalog({ kind: "db", version: "1.0.0", create: () => instance, log: (_level, message) => logs.push(message), packageRoot: root, input, output, exit, checkIntervalMs: 60_000 });
        cleanups.push(() => {
            for(const event of events) for(const listener of listeners(event).slice(before.get(event))) process.off(event as "SIGINT", listener);
        });
        return { input, output, logs, exit };
    }

    const install = (version: string, takeover: string) => {
        fs.writeFileSync(path.join(root, "lib", "db-takeover.js"), takeover);
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version, padding: version }));
    };

    it("waits while busy and switches once idle", async () => {
        let busy = true;
        const { input, logs } = await start(() => busy);
        install("2.0.0", `export async function takeover(input) { globalThis.__connMcpHandoff = input.release(); }`);
        input.write(request(1));
        await vi.waitFor(() => expect(logs).toContain("mcp server ready on stdio"));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(logs).not.toContain("switched to the installed version");
        busy = false;
        input.write(request(2));
        await vi.waitFor(() => expect(logs).toContain("switched to the installed version"));
        expect((globalThis as { __connMcpHandoff?: { held: string[] } }).__connMcpHandoff?.held).toEqual([request(2).trim()]);
    });

    it("keeps serving and skips a version whose takeover fails before release", async () => {
        const { input, output, logs, exit } = await start(() => false);
        let written = "";
        output.on("data", chunk => { written += chunk; });
        install("3.0.0", `throw new Error("broken build");`);
        input.write(request(5));
        await vi.waitFor(() => expect(logs).toContain("version switch skipped; this server keeps running"));
        await vi.waitFor(() => expect(written).toContain(`"id":5`));
        expect(exit).not.toHaveBeenCalled();
    });
});
