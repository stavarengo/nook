import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AUTH_BASE_URL, fixtureFiles, fixtureServer, loadInWorkspace, openSocket, op, waitFor, workspace, writeApp, writeFiles } from "./helpers.ts";

const { startDevServer } = await loadInWorkspace(() => import("../../dist/cli/dev/server.js"));
const { createDevStatusWriter } = await import("../../dist/cli/dev/status.js");
const { clientBundleHash, devManifest, devUrl, DEV_APP_LIMITS } = await import("../../dist/cli/dev/inspect.js");
const { DEFAULT_APP_LIMITS } = await import("../../dist/artifact/shared.js");
const { MemorySourceStore } = await import("../../dist/source-store.js");

const guardPath = fileURLToPath(new URL("../helpers/guard.ts", import.meta.url));
const devModule = new URL("../../dist/cli/dev.js", import.meta.url).href;

function captureConsole(): { lines: string[]; restore(): void } {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    return { lines, restore: () => { console.log = original; } };
}

async function manifestOf(port: number): Promise<Record<string, unknown>> {
    return await (await fetch(`http://127.0.0.1:${port}/__nook/manifest`)).json() as Record<string, unknown>;
}

function freePort(): Promise<number> {
    return new Promise((resolvePort, reject) => {
        const probe = createServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            probe.close(() => resolvePort(typeof address === "object" && address ? address.port : 0));
        });
    });
}

test("startDevServer prints where it runs unless quiet", async () => {
    const dir = writeApp(fixtureFiles());
    const output = captureConsole();
    let server;
    try {
        server = await startDevServer({ appDir: dir, appId: "loud", port: 0, authBaseUrl: AUTH_BASE_URL });
    }
    finally {
        output.restore();
    }
    try {
        assert.deepEqual(output.lines, [
            `Nook app running at http://127.0.0.1:${server.port}`,
            `App: ${dir}`,
            "Auth: protected browser sessions",
            `Inspect: http://127.0.0.1:${server.port}/__nook/manifest (no token, bound to 127.0.0.1)`
        ]);
    }
    finally {
        await server.close();
    }
});

test("startDevServer prints an IPv6 address in brackets", async () => {
    const dir = writeApp(fixtureFiles());
    const output = captureConsole();
    let server;
    try {
        server = await startDevServer({ appDir: dir, appId: "ipv6", host: "::1", port: 0, authBaseUrl: AUTH_BASE_URL });
    }
    finally {
        output.restore();
    }
    try {
        assert.equal(server.url, `http://[::1]:${server.port}`);
        assert.equal(output.lines[0], `Nook app running at http://[::1]:${server.port}`);
        assert.equal(output.lines[3], `Inspect: http://[::1]:${server.port}/__nook/manifest (no token, bound to ::1)`);
    }
    finally {
        await server.close();
    }
});

test("the first inspection request sees the bound address at listen time", async (t) => {
    const emit = HttpServer.prototype.emit;
    let response: string | undefined;
    t.mock.method(HttpServer.prototype, "emit", function (this: HttpServer, event: string | symbol, ...args: unknown[]) {
        if (event === "listening") {
            // Queue the inspection before the listen callback resolves startup, just as a waiting request could be dispatched.
            Reflect.apply(emit, this, ["request", { method: "GET", url: "/__nook/url", headers: {} }, {
                writeHead() {},
                end(body: string) { response = body; }
            }]);
        }
        return Reflect.apply(emit, this, [event, ...args]);
    });
    const server = await startDevServer({ appDir: writeApp(fixtureFiles()), appId: "first-request", port: 0, quiet: true });
    try {
        assert.deepEqual(JSON.parse(response ?? "null"), { basePath: "", url: server.url });
    }
    finally {
        await server.close();
    }
});

test("a local dev identity from `auth as` becomes the default for every client", async () => {
    mkdirSync(join(workspace, ".nook"), { recursive: true });
    writeFileSync(join(workspace, ".nook/auth.json"), JSON.stringify({ displayName: "Alice", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: "guest:alice" }));
    const output = captureConsole();
    let server;
    try {
        server = await startDevServer({ appDir: writeApp(fixtureFiles()), appId: "dev-identity", port: 0, authBaseUrl: AUTH_BASE_URL });
    }
    finally {
        output.restore();
        rmSync(join(workspace, ".nook/auth.json"));
    }
    try {
        assert.equal(output.lines[2], "Auth: guest:alice");
        const socket = await openSocket(`ws://127.0.0.1:${server.port}/__nook/ws`);
        assert.equal(((await socket.take(op("auth.result"))).auth as Record<string, unknown>).userId, "guest:alice", "a socket with no identity of its own connects as the dev identity");
        await socket.close();
        const page = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
        assert.ok(page.includes(`"session":{"auth":{"displayName":"Alice","isAuthenticated":false,"isGuest":true,"isSignedIn":false,"provider":"guest","userId":"guest:alice"}}`));
    }
    finally {
        await server.close();
    }
});

test("the dev command serves an app and names its build dir after the port", { timeout: 30_000 }, async () => {
    const dir = writeApp(fixtureFiles());
    const runDev = async (args: string[]) => {
        const child = spawn(process.execPath, ["--import", guardPath, "--input-type=module", "-e", `const { dev } = await import(${JSON.stringify(devModule)}); await dev(${JSON.stringify(args)});`], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
        try {
            const lines = await waitFor(() => {
                const done = stdout.split("\n").filter(Boolean);
                return done.length >= 4 ? done : undefined;
            }, 20_000).catch((error: unknown) => { throw new Error(`${String(error)}\nstdout: ${stdout}\nstderr: ${stderr}`); });
            return { lines, pid: child.pid ?? 0 };
        }
        finally {
            const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
            child.kill("SIGTERM");
            await exited;
        }
    };

    const anyPort = await runDev([dir, "--port", "0"]);
    const url = anyPort.lines[0]?.replace("Nook app running at ", "") ?? "";
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(anyPort.lines.slice(1), [`App: ${dir}`, "Auth: protected browser sessions", `Inspect: ${url}/__nook/manifest (no token, bound to 127.0.0.1)`]);
    assert.ok(existsSync(join(workspace, `.nook/build/dev-pid-${anyPort.pid}/server.mjs`)), "port 0 builds into a per-process dir");

    const port = await freePort();
    const fixed = await runDev([dir, "--port", String(port), "--host", "0.0.0.0"]);
    assert.equal(fixed.lines[0], `Nook app running at http://0.0.0.0:${port}`);
    assert.equal(fixed.lines[3], `Inspect: http://0.0.0.0:${port}/__nook/manifest (no token, bound to 0.0.0.0)`);
    assert.ok(existsSync(join(workspace, `.nook/build/dev-0_0_0_0-${port}/server.mjs`)), "a custom host is part of the build dir name");
});

test("the status line counts up while the terminal stays on the dev server", () => {
    const stdout = process.stdout as NodeJS.WriteStream & { isTTY: boolean };
    const wasTTY = stdout.isTTY;
    const write = stdout.write;
    const writes: string[] = [];
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    stdout.isTTY = true;
    stdout.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof stdout.write;
    const statusText = () => writes.filter((chunk) => chunk.startsWith("Live"));
    try {
        const status = createDevStatusWriter();
        status.update(new Date(100_000));
        mock.timers.tick(1_000);
        mock.timers.tick(1_000);
        status.update(new Date(55_000));
        mock.timers.tick(1_000);
        assert.equal(statusText().length, 4, "past 30 seconds the line refreshes every 30 seconds, not every second");
        mock.timers.tick(29_000);
        mock.timers.tick(30_000);
        mock.timers.tick(30_000);
        status.finish();
        status.finish();
        status.close();
        mock.timers.tick(60_000);
        const quiet = createDevStatusWriter({ quiet: true });
        quiet.update();
        quiet.close();
        stdout.isTTY = false;
        const piped = createDevStatusWriter();
        piped.update();
        piped.close();
    }
    finally {
        stdout.write = write;
        stdout.isTTY = wasTTY;
        mock.timers.reset();
    }
    assert.deepEqual(statusText(), [
        "Live updated with your changes 0 seconds ago",
        "Live updated with your changes 1 second ago",
        "Live updated with your changes 2 seconds ago",
        "Live updated with your changes under 1 minute ago",
        "Live updated with your changes 1 minute ago",
        "Live updated with your changes 1 minute ago",
        "Live updated with your changes 2 minutes ago"
    ]);
    assert.equal(writes.filter((chunk) => chunk === "\n").length, 1, "finish ends the status line once");
    assert.ok(writes.includes("\u001b[2K") && writes.includes("\u001b[1G"), "each render clears the line and returns the cursor");
});

test("file changes rebuild the app and tell clients to refresh", { timeout: 30_000 }, async () => {
    const dir = writeApp(fixtureFiles());
    const server = await startDevServer({ appDir: dir, appId: "hot", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const socket = await openSocket(`ws://127.0.0.1:${server.port}/__nook/ws?nook_guest=alice`);
    const errors = () => server.logs.entries.filter((entry) => entry.level === "error");
    try {
        await socket.take(op("auth.result"));
        socket.send({ args: ["kept"], id: 1, name: "add", op: "mutation.run" });
        await socket.take(op("mutation.result", 1));
        const before = await manifestOf(server.port);

        writeFiles(dir, {
            "client/index.tsx": "export function App() { return <main>Rebuilt client</main>; }\n",
            "server/index.ts": fixtureServer.replace(`whoami: query(`, `extra: query(async () => "extra"),\n    whoami: query(`)
        });
        await socket.take(op("refresh"), 20_000);
        const after = await manifestOf(server.port);
        assert.ok((after.queries as string[]).includes("extra"));
        assert.notEqual(after.updatedAt, before.updatedAt);
        assert.notEqual(after.clientBundleHash, before.clientBundleHash);
        const client = Buffer.from(await (await fetch(`http://127.0.0.1:${server.port}/client.js`)).arrayBuffer());
        assert.match(client.toString("utf8"), /Rebuilt client/);
        assert.equal(after.clientBundleHash, clientBundleHash(client));
        assert.equal(server.app.queries?.extra !== undefined, true);
        socket.send({ id: 2, name: "list", op: "query.subscribe" });
        assert.deepEqual((await socket.take(op("query.result", 2))).data, ["KEPT"], "data survives a compatible rebuild");

        writeFiles(dir, { "server/index.ts": `${fixtureServer}\nexport const broken = ;\n` });
        const syntax = await waitFor(() => errors()[0], 20_000);
        assert.equal(syntax.message, "dev server rebuild failed");
        assert.match(String((syntax.data as { error: string }).error), /Unexpected ";"/);
        assert.ok(existsSync(join(server.buildDir, "server.mjs")), "the active server bundle is put back for the action worker");
        socket.send({ args: ["still"], id: 3, name: "count", op: "action.run" });
        assert.equal(((await socket.take(op("action.result", 3))).result as { count: number }).count, 1);

        writeFiles(dir, { "server/index.ts": fixtureServer.replace(`import { shout } from "./lib";`, `import { shout } from "./lib";\nconst counter = globalThis;`) });
        const banned = await waitFor(() => errors()[1], 20_000);
        assert.deepEqual(banned.data, { error: "server/index.ts: globalThis is not available in app server code. Keep state in the database through ctx.db instead of on a global." });

        writeFiles(dir, { "server/index.ts": fixtureServer.replace(`schema: { notes: table({ text: string() }) },`, `schema: { other: table({ text: string() }) },`).replace(/ctx\.db\.notes/g, "ctx.db.other") });
        const destructive = await waitFor(() => errors()[2], 20_000);
        assert.deepEqual(destructive.data, { error: "Local schema change rejected. Omitted populated tables: notes: 1 rows. The previous build and data remain active. Keep the old tables while migrating, then delete their rows explicitly before removing the tables. To discard all local database and file data, restart nook dev." });
        assert.deepEqual(Object.keys((await manifestOf(server.port)).schema as Record<string, unknown>), ["notes"]);
        socket.send({ args: ["after rejection"], id: 4, name: "add", op: "mutation.run" });
        assert.equal((await socket.take(op("mutation.result", 4))).result, "AFTER REJECTION");
        assert.equal(socket.frames.filter((frame) => frame.op === "refresh").length, 1, "rejected rebuilds do not refresh clients");
    }
    finally {
        await socket.close();
        await server.close();
    }
});

test("build warnings are logged at startup, and outbound fetch is not one", async () => {
    const serverSource = `import { app, query } from "nook/server";\nexport default app({ name: "Warned", queries: { remote: query(async () => typeof fetch), unindexed: query(async (ctx) => ctx.db.notes.where()) } });\n`;
    const server = await startDevServer({ appDir: writeApp(fixtureFiles({ "server/index.ts": serverSource })), appId: "warned", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    try {
        const warnings = server.logs.entries.filter((entry) => entry.message.startsWith("build warning: "));
        assert.deepEqual(warnings.map((entry) => [entry.level, entry.message]), [["warn", "build warning: server/index.ts: where() reads the whole table and throws when it runs. Declare an index and use withIndex()."]]);
    }
    finally {
        await server.close();
    }
});

test("a server started from a source store serves it without watching files", async () => {
    const store = new MemorySourceStore(new Map(Object.entries(fixtureFiles())));
    const server = await startDevServer({ appDir: resolve(workspace, "not-a-app"), sourceStore: store, appId: "store", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    try {
        assert.match(await (await fetch(`http://127.0.0.1:${server.port}/`)).text(), /<title>Dev Fixture<\/title>/);
        assert.equal(server.appDir, resolve(workspace, "not-a-app"));
    }
    finally {
        await server.close();
    }
});

test("inspect helpers shape the inspection contract", () => {
    assert.deepEqual(DEV_APP_LIMITS, { ...DEFAULT_APP_LIMITS });
    assert.deepEqual(devUrl("http://localhost:1"), { basePath: "", url: "http://localhost:1" });
    assert.equal(clientBundleHash(Buffer.from("abc")), "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const manifest = devManifest({
        build: { app: { endpoints: { e: { handler: () => null, method: "get", path: "/e" } }, mutations: { m: () => null } }, builtAt: "2026-01-01T00:00:00.000Z", clientBundleHash: "sha256:c", favicon: null, tools: {} },
        database: { extra: true },
        databaseManifest: { apiVersion: 1, indexCodecVersion: 1, schemaHash: "sha256:s" },
        description: { url: "http://localhost:1" },
        appId: "d"
    });
    assert.equal(manifest.name, "Nook App");
    assert.deepEqual(manifest.database, { apiVersion: 1, extra: true, fullScanWarning: false, indexCodecVersion: 1, schemaHash: "sha256:s" });
    assert.deepEqual(manifest.endpoints, [{ method: "GET", name: "e", path: "/e", readOnly: false }]);
    assert.deepEqual(manifest.mutationDetails, [{ guards: [], mode: "source-backed", name: "m" }]);
    assert.deepEqual([manifest.actions, manifest.queries, manifest.schema], [[], [], {}]);
});
