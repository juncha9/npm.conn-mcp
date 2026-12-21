import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const temporaryDirectories: string[] = [];

afterEach(async () => {
    for(const directory of temporaryDirectories.splice(0)) {
        await rm(directory, { recursive: true, force: true });
    }
});

async function runCli(options: { argumentsList: string[]; input?: string; environment?: NodeJS.ProcessEnv; installed?: string[]; runtimeVersion?: string; installCliEntry?: boolean }) {
    const directory = await mkdtemp(join(tmpdir(), "conn-mcp-cli-test-"));
    temporaryDirectories.push(directory);
    const record = join(directory, "calls.jsonl");
    const runtimeRecord = join(directory, "runtime-calls.jsonl");
    // One installed conn-mcp carries the entries of the listed kinds.
    const kinds = options.installed ?? ["db", "ssh", "wsl", "s3"];
    if(kinds.length > 0) {
        const root = join(directory, "runtime", ...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "conn-mcp");
        await mkdir(join(root, "lib"), { recursive: true });
        await writeFile(join(root, "package.json"), JSON.stringify({ name: "conn-mcp", version: options.runtimeVersion ?? "1.2.3", type: "module", bin: Object.fromEntries(kinds.map((kind) => [`conn-mcp-${kind}`, `lib/${kind}.js`])) }));
        for(const kind of kinds) await writeFile(join(root, "lib", `${kind}.js`), await readFile(new URL("./fixtures/runtime-cli.js", import.meta.url)));
        if(options.installCliEntry == true) {
            await writeFile(join(root, "lib", "cli.js"), [
                'import { appendFileSync } from "node:fs";',
                'const payload = { args: process.argv.slice(2), delegated: process.env.CONN_MCP_DELEGATED_VERSION ?? null, menu: process.env.CONN_MCP_MENU ?? null };',
                'if(process.env.CONN_MCP_TEST_RUNTIME_RECORD) appendFileSync(process.env.CONN_MCP_TEST_RUNTIME_RECORD, JSON.stringify(payload) + "\\n");',
                'let input = "";',
                'process.stdin.setEncoding("utf8");',
                'process.stdin.on("data", (chunk) => { input += chunk; });',
                'process.stdin.on("end", () => {',
                '    process.stdout.write(`DELEGATED_CLI:${JSON.stringify({ ...payload, input })}\\n`);',
                '    process.exitCode = Number(process.env.CONN_MCP_TEST_EXIT_CODE ?? "0");',
                '});',
            ].join("\n"));
        }
    }
    const environment = { ...process.env };
    for(const key of Object.keys(environment)) {
        if(key.toLowerCase() === "npm_execpath" || key.startsWith("CONN_MCP_TEST_") == true) {
            delete environment[key];
        }
    }
    const child = spawn(process.execPath, [process.env.CONN_MCP_TEST_BUILT_CLI ?? resolve("lib/cli.js"), ...options.argumentsList], {
        env: {
            ...environment,
            npm_execpath: resolve("tests/launcher/fixtures/npm-cli.js"),
            CONN_MCP_TEST_RECORD: record,
            CONN_MCP_TEST_RUNTIME_RECORD: runtimeRecord,
            CONN_MCP_HOME: directory,
            HOME: directory,
            USERPROFILE: directory,
            CODEX_HOME: join(directory, ".codex"),
            APPDATA: join(directory, "AppData"),
            ...options.environment,
        },
        windowsHide: true,
        stdio: "pipe",
    });
    let output = "", stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); output += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); output += String(chunk); });
    child.stdin.end(options.input ?? "");
    const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
    });
    let calls: string[][] = [];
    if(existsSync(record) == true) {
        const content = await readFile(record, "utf8");
        calls = content.trim().split("\n").map((line) => JSON.parse(line) as string[]);
    }
    const runtimeCalls = existsSync(runtimeRecord) ? (await readFile(runtimeRecord, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]) : [];
    return { code, output, stdout, stderr, calls, runtimeCalls };
}

describe("built CLI process boundary", () => {
    it.each([
        { kind: "db", args: ["--host", "database.invalid", "--database", "example", "--user", "tester"] },
        { kind: "ssh", args: ["--host", "host.invalid", "--user", "tester"] },
        { kind: "wsl", args: ["--distro", "ExampleLinux"] },
        { kind: "s3", args: ["--bucket", "example-bucket"] },
    ])("routes add $kind to the bundled entry and returns JSON without launching the older installed entry", async ({ kind, args }) => {
        const result = await runCli({ argumentsList: ["add", kind, "example", ...args] });
        expect(result.code, result.output).toBe(1);
        const json = JSON.parse(result.stdout);
        expect(json).toMatchObject({ ok: false, saved: false });
        if(kind === "wsl" && process.platform !== "win32") expect(json.error).toContain("Windows");
        else {
            expect(json.kind).toBe(kind);
            expect(json.error).toContain("No AI service is registered");
        }
        expect(result.calls).toEqual([]);
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("rejects an unknown add kind with one JSON error and no child", async () => {
        const result = await runCli({ argumentsList: ["add", "unknown-kind", "example"] });
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, saved: false });
        expect(result.calls).toEqual([]);
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it.each(["db", "ssh", "s3"])("forwards add %s --help to the bundled kind", async kind => {
        const result = await runCli({ argumentsList: ["add", kind, "--help"] });
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(`Usage: conn-mcp add ${kind} <name>`);
        expect(result.calls).toEqual([]);
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("opens Register without resolving or installing another MCP", async () => {
        const result = await runCli({ argumentsList: ["register"], input: "q\n" });
        expect(result.code).toBe(0);
        expect(result.output).toContain("Register");
        expect(result.calls).toEqual([]);
    });
    it("prints help and version without resolving or launching a package", async () => {
        const help = await runCli({ argumentsList: ["--help"] });
        expect(help.code).toBe(0);
        expect(help.output).toContain("conn-mcp [setup|config]");
        expect(help.calls).toEqual([]);
        const version = await runCli({ argumentsList: ["--version"] });
        const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
        expect(version.output.trim()).toBe(manifest.version);
        expect(version.calls).toEqual([]);
    }, 20_000);

    it.each(["db", "ssh", "s3"])("opens installed %s setup without any npm process", async (id) => {
        const result = await runCli({ argumentsList: [id, "--target", "codex"], input: "quit\n" });
        expect(result.code).toBe(0);
        expect(result.calls).toEqual([]);
        expect(result.runtimeCalls).toEqual([["config", "--target", "codex"]]);
        expect(result.output).toContain(`setup · conn-mcp 1.2.3`);
        expect(result.output).toContain('CHILD_INPUT:"quit\\n"');
    }, 20_000);

    it("launches WSL on Windows and rejects it elsewhere", async () => {
        const result = await runCli({ argumentsList: ["wsl"], input: "quit\n" });
        if(process.platform === "win32") {
            expect(result.code).toBe(0);
            expect(result.calls).toEqual([]);
            expect(result.runtimeCalls).toEqual([["config"]]);
        }
        else {
            expect(result.code).toBe(1);
            expect(result.calls).toEqual([]);
        }
    }, 20_000);

    it("hands piped answers from the menu to the child without losing read-ahead", async () => {
        const result = await runCli({ argumentsList: [], input: "db\nquit\n" });
        expect(result.code).toBe(0);
        expect(result.output).toContain('CHILD_INPUT:"quit\\n"');
    }, 20_000);

    it("propagates a setup failure in direct mode", async () => {
        const result = await runCli({ argumentsList: ["ssh"], environment: { CONN_MCP_TEST_EXIT_CODE: "7" } });
        expect(result.code, JSON.stringify(result)).toBe(7);
    }, 20_000);

    it("installs a missing runtime on the default yes and directly opens its config", async () => {
        const result = await runCli({ argumentsList: ["db", "--target", "cursor"], installed: [], input: "\nquit\n" });
        expect(result.code, result.output).toBe(0);
        expect(result.calls.map((call) => call[0])).toEqual(["install"]);
        expect(result.calls[0]).toContain("conn-mcp@latest");
        expect(result.runtimeCalls).toEqual([["config", "--target", "cursor"]]);
        expect(result.output).toContain('CHILD_INPUT:"quit\\n"');
        expect(result.output).toContain("Opening Database setup · conn-mcp 9.8.7");
    }, 20_000);

    it("preserves menu read-ahead through installation and child handoff", async () => {
        const result = await runCli({ argumentsList: [], installed: [], input: "db\n\nquit\n" });
        expect(result.code, result.output).toBe(0);
        expect(result.calls.map((call) => call[0])).toEqual(["install"]);
        expect(result.output).toContain('CHILD_INPUT:"quit\\n"');
    }, 20_000);

    it("does not open any setup when installation fails and the fallback answer is blank", async () => {
        const result = await runCli({ argumentsList: ["ssh"], installed: [], input: "y\n\n", environment: { CONN_MCP_TEST_FAIL_INSTALL: "1" } });
        expect(result.code).toBe(1);
        expect(result.calls.map((call) => call[0])).toEqual(["install"]);
        expect(result.output).toContain("registry denied installation");
        expect(result.output).toContain("Open setup from this launcher instead? (y/N)");
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("opens the kind's setup from this launcher's own package after approval, without npm exec", async () => {
        const result = await runCli({ argumentsList: ["s3", "--target", "codex"], installed: [], input: "y\ny\nq\n", environment: { CONN_MCP_TEST_FAIL_INSTALL: "1" } });
        expect(result.code, result.output).toBe(0);
        expect(result.calls.map((call) => call[0])).toEqual(["install"]);
        expect(result.output).toContain("Opening S3 setup · conn-mcp");
        expect(result.output).toContain("from this launcher");
        expect(result.output).toContain("S3 connections");
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("leaves cleanly when installation is declined", async () => {
        const result = await runCli({ argumentsList: ["db"], installed: [], input: "n\n" });
        expect(result.code).toBe(0);
        expect(result.calls).toEqual([]);
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("delegates startup to a newer installed runtime cli.js before parsing arguments", async () => {
        const result = await runCli({
            argumentsList: ["register", "--target", "future-client"],
            runtimeVersion: "9.8.7",
            installCliEntry: true,
            input: "q\n",
        });
        expect(result.code, result.output).toBe(0);
        expect(result.calls).toEqual([]);
        expect(result.output).toContain('DELEGATED_CLI:{"args":["register","--target","future-client"],"delegated":"9.8.7","menu":null,"input":"q\\n"}');
    }, 20_000);

    it("does not re-delegate when CONN_MCP_DELEGATED_VERSION already matches the installed runtime", async () => {
        const result = await runCli({
            argumentsList: ["--version"],
            runtimeVersion: "9.8.7",
            installCliEntry: true,
            environment: { CONN_MCP_DELEGATED_VERSION: "9.8.7" },
        });
        const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
        expect(result.code, result.output).toBe(0);
        expect(result.output.trim()).toBe(manifest.version);
        expect(result.runtimeCalls).toEqual([]);
    }, 20_000);

    it("reopens in the newly installed runtime cli.js after updating inside the Runtime menu", async () => {
        const result = await runCli({
            argumentsList: [],
            runtimeVersion: "0.0.1",
            installCliEntry: true,
            environment: { CONN_MCP_TEST_INSTALL_CLI: "1" },
            input: "runtime\nupdate\nregister\n",
        });
        expect(result.code, result.output).toBe(0);
        expect(result.calls.map((call) => call[0])).toEqual(["install"]);
        expect(result.output).toContain("The setup menu will reopen in conn-mcp 9.8.7.");
        expect(result.output).toContain('DELEGATED_CLI:{"args":[],"delegated":"9.8.7","menu":null,"input":"register\\n"}');
    }, 20_000);
});
