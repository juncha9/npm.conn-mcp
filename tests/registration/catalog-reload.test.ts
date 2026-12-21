import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { connectionTools, createCatalogServer } from "@/modules/session-server";

/** A stand-in kind: each connection is an object that counts its closes; one tool echoes its settings. */
interface Fake { env: Record<string, string>; closed: number; release?: () => void }

let directory: string;
let file: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "conn-mcp-reload-"));
    file = path.join(directory, "registry.json");
});
afterEach(async () => {
    for(const close of cleanups.splice(0).reverse()) await close();
    expect(path.basename(directory)).toMatch(/^conn-mcp-reload-/);
    fs.rmSync(directory, { recursive: true, force: true });
});

function writeCatalog(entries: Record<string, Record<string, string>>) {
    fs.writeFileSync(file, JSON.stringify({ version: 2, clients: [], connections: Object.fromEntries(
        Object.entries(entries).map(([name, env]) => [name, { kind: "db", entry: { command: "node", args: [], env }, applied: {} }])) }));
}

async function connect() {
    const created: Fake[] = [];
    const instance = createCatalogServer<Fake>({
        kind: "db", identity: { name: "fake", version: "1.0.0" }, instructions: "fake", file,
        create(env) {
            if(env.DB_FAIL) throw new Error("bad settings");
            const fake: Fake = { env, closed: 0 };
            created.push(fake);
            return { value: fake, summary: { host: env.DB_HOST }, shutdown() { fake.closed += 1; } };
        },
        register(server: McpServer, fake: Fake, connection: string) {
            connectionTools(server, connection).registerTool("db_echo", { inputSchema: { wait: z.boolean().optional() } }, async ({ wait }) => {
                if(wait) await new Promise<void>(resolve => { fake.release = resolve; });
                return { content: [{ type: "text", text: fake.env.DB_HOST }] };
            });
        },
    });
    const client = new Client({ name: "reload-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    cleanups.push(async () => { await client.close().catch(() => {}); await instance.shutdown().catch(() => {}); });
    await instance.server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, instance, created };
}

const texts = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>).map(item => item.text);

describe("catalog reload", () => {
    it("keeps an unchanged connection's resource and replaces a changed one", async () => {
        writeCatalog({ alpha: { DB_HOST: "a" }, beta: { DB_HOST: "b" } });
        const { client, instance, created } = await connect();
        const [alpha, beta] = instance.contexts;
        writeCatalog({ alpha: { DB_HOST: "a" }, beta: { DB_HOST: "b2" } });
        const result = texts(await client.callTool({ name: "beta__db_echo", arguments: {} }));
        expect(result[0]).toContain("changed beta");
        expect(result.at(-1)).toBe("b2");
        expect(instance.contexts[0]).toBe(alpha);
        expect(alpha.closed).toBe(0);
        expect(beta.closed).toBe(1);
        expect(created).toHaveLength(3);
    });

    it("unloads nothing when the file is missing or unreadable", async () => {
        writeCatalog({ alpha: { DB_HOST: "a" } });
        const { client, instance } = await connect();
        fs.writeFileSync(file, "{ truncated");
        expect(texts(await client.callTool({ name: "alpha__db_echo", arguments: {} }))).toEqual(["a"]);
        expect(instance.status.problems).toContain("Kept the connections loaded before this read.");
        fs.unlinkSync(file);
        instance.reload();
        expect(instance.status.connections.map(item => item.name)).toEqual(["alpha"]);
    });

    it("keeps the previous version when new settings fail", async () => {
        writeCatalog({ alpha: { DB_HOST: "a" } });
        const { client, instance } = await connect();
        writeCatalog({ alpha: { DB_HOST: "a", DB_FAIL: "yes" } });
        expect(texts(await client.callTool({ name: "alpha__db_echo", arguments: {} }))).toEqual(["a"]);
        expect(instance.status.skipped).toEqual([{ name: "alpha", reason: "bad settings" }]);
    });

    it("lets a running call finish on a removed connection, then closes it", async () => {
        writeCatalog({ alpha: { DB_HOST: "a" }, beta: { DB_HOST: "b" } });
        const { client, created } = await connect();
        const running = client.callTool({ name: "alpha__db_echo", arguments: { wait: true } });
        await vi.waitFor(() => expect(created[0].release).toBeDefined());
        writeCatalog({ beta: { DB_HOST: "b" } });
        await client.callTool({ name: "beta__db_echo", arguments: {} });
        expect(created[0].closed).toBe(0);
        created[0].release!();
        expect(texts(await running)).toEqual(["a"]);
        await vi.waitFor(() => expect(created[0].closed).toBe(1));
        const tools = (await client.listTools()).tools.map(tool => tool.name);
        expect(tools).not.toContain("alpha__db_echo");
    });

    it("picks up a change on the idle timer without a tool call", async () => {
        writeCatalog({ alpha: { DB_HOST: "a" } });
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            const { instance } = await connect();
            writeCatalog({ alpha: { DB_HOST: "a" }, beta: { DB_HOST: "b" } });
            vi.advanceTimersByTime(30_000);
            expect(instance.status.connections.map(item => item.name)).toEqual(["alpha", "beta"]);
        } finally { vi.useRealTimers(); }
    });
});
