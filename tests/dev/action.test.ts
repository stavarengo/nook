import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AUTH_BASE_URL, fixtureFiles, loadInWorkspace, openSocket, op, waitFor, writeApp, type TestSocket } from "./helpers.ts";

const { startDevServer } = await loadInWorkspace(() => import("../../dist/cli/dev/server.js"));
const runners = await import("../../dist/cli/dev/runners.js");
const { LogBuffer, StateCell } = await import("../../dist/runtime.js");
const { string, table } = await import("../../dist/server.js");
const { createGuestAuth, createSignedOutAuth } = await import("../../dist/auth.js");
const { ACTION_ARGS_MAX_BYTES, ACTION_RESULT_MAX_BYTES } = await import("../../dist/_core/index.js");

type DevServer = Awaited<ReturnType<typeof startDevServer>>;
let server: DevServer;
const sockets: TestSocket[] = [];

// Each forked action worker is one live process handle in this test process.
const workerCount = () => process.getActiveResourcesInfo().filter((name) => name === "ProcessWrap").length;

async function guest(port: number): Promise<TestSocket> {
    const socket = await openSocket(`ws://127.0.0.1:${port}/__nook/ws?nook_guest=alice`);
    sockets.push(socket);
    await socket.take(op("auth.result"));
    return socket;
}

before(async () => {
    server = await startDevServer({ appDir: writeApp(fixtureFiles({ ".env.nook.server": "GREETING=hi\n" })), appId: "actions", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
});

after(async () => {
    await Promise.all(sockets.map((socket) => socket.close()));
    await server.close();
});

test("an action runs in a forked worker that reads the database, env and auth over IPC", async () => {
    const socket = await guest(server.port);
    socket.send({ args: ["one"], id: 1, name: "add", op: "mutation.run" });
    socket.send({ args: ["two"], id: 2, name: "add", op: "mutation.run" });
    await socket.take(op("mutation.result", 2));
    socket.send({ args: ["tally"], id: 3, name: "count", op: "action.run" });
    assert.deepEqual(await socket.take(op("action.result", 3)), {
        id: 3,
        ok: true,
        op: "action.result",
        result: { count: 2, greeting: "hi", label: "tally", user: "guest:alice" }
    });
    const log = server.logs.entries.find((entry) => entry.message === "counted notes");
    assert.equal(log?.level, "warn");
    assert.deepEqual(log?.data, { label: "tally" });
    await waitFor(() => workerCount() === 0 || undefined);
});

test("a connection with four writes in flight has a fifth refused at once", async () => {
    const socket = await guest(server.port);
    for (let id = 1; id <= 4; id += 1) {
        socket.send({ args: [], id, name: "spin", op: "action.run" });
    }
    socket.send({ args: ["fifth"], id: 5, name: "add", op: "mutation.run" });
    assert.deepEqual(await socket.take(op("error", 5), 3000), { error: "This connection already has 4 writes running. Wait for one to finish.", id: 5, ok: false, op: "error" });
    await socket.close();
    await waitFor(() => workerCount() === 0 || undefined);
});

test("action failures come back as error frames", async () => {
    const socket = await guest(server.port);
    socket.send({ args: [], id: 1, name: "explode", op: "action.run" });
    assert.deepEqual(await socket.take(op("error", 1)), { error: "action exploded", id: 1, ok: false, op: "error" });
    socket.send({ args: [], id: 2, name: "nope", op: "action.run" });
    assert.deepEqual(await socket.take(op("error", 2)), { error: "Unknown action: nope", id: 2, ok: false, op: "error" });
    socket.send({ args: "not an array", id: 3, name: "count", op: "action.run" });
    assert.deepEqual(await socket.take(op("error", 3)), { error: "Invalid client message.", id: 3, ok: false, op: "error" });
});

test("an action that runs too long is stopped and its worker killed", { timeout: 20_000 }, async () => {
    const socket = await guest(server.port);
    socket.send({ args: [], id: 1, name: "spin", op: "action.run" });
    await waitFor(() => workerCount() > 0 || undefined);
    assert.deepEqual(await socket.take(op("error", 1), 10_000), { error: "Action exceeded 5000ms.", id: 1, ok: false, op: "error" });
    await waitFor(() => workerCount() === 0 || undefined, 3_000);
    socket.send({ args: ["after"], id: 2, name: "count", op: "action.run" });
    assert.equal((await socket.take(op("action.result", 2))).ok, true);
});

test("closing the socket kills its running action", async () => {
    const socket = await guest(server.port);
    socket.send({ args: [], id: 1, name: "spin", op: "action.run" });
    await waitFor(() => workerCount() > 0 || undefined);
    await socket.close();
    await waitFor(() => workerCount() === 0 || undefined, 3_000);
});

test("closing the server stops running actions and refuses new connections", async () => {
    const own = await startDevServer({ appDir: writeApp(fixtureFiles()), appId: "actions-close", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    const socket = await guest(own.port);
    const closed = new Promise<number>((resolve) => socket.ws.once("close", (code) => resolve(code)));
    socket.send({ args: [], id: 1, name: "spin", op: "action.run" });
    await waitFor(() => workerCount() > 0 || undefined);
    const started = Date.now();
    await own.close();
    assert.ok(Date.now() - started < 4_000, "close does not wait out the action timeout");
    assert.equal(await closed, 1005);
    await waitFor(() => workerCount() === 0 || undefined, 3_000);
    await assert.rejects(fetch(`http://127.0.0.1:${own.port}/`));
    await assert.rejects(openSocket(`ws://127.0.0.1:${own.port}/__nook/ws?nook_guest=alice`));
});

test("runners call own handlers against a StateCell", async () => {
    const schema = { notes: table({ text: string() }) };
    const stateCell = new StateCell(schema, { appId: "runners" });
    const logs = new LogBuffer({ maxEntries: 10 });
    const auth = createGuestAuth("runner");
    const app = {
        actions: { echo: async (_ctx: unknown, value: unknown) => ({ value }), big: async () => "x".repeat(ACTION_RESULT_MAX_BYTES) },
        mutations: { add: async (ctx: { db: { notes: { insert(row: { text: string }): Promise<{ text: string }> } } }, text: string) => (await ctx.db.notes.insert({ text })).text },
        queries: { who: async (ctx: { auth: { userId: string | null }; env: Record<string, string> }) => `${ctx.auth.userId}:${ctx.env.MODE}` }
    };
    const env = { MODE: "test" };
    const ctx = runners.createContext({ auth, db: {}, env, logs });
    assert.equal(ctx.auth.userId, "guest:runner");
    assert.equal(ctx.env, env);
    ctx.log.info("from context");
    assert.equal(logs.entries.at(-1)?.message, "from context");

    assert.equal(await runners.runQuery({ app, auth, env, logs, name: "who", stateCell }), "guest:runner:test");
    await assert.rejects(runners.runQuery({ app, auth, env, logs, name: "toString", stateCell }), { message: "Unknown query: toString" });
    assert.deepEqual(await runners.runMutation({ app, args: ["hello"], auth, env, logs, name: "add", stateCell }), { changedTables: ["notes"], result: "hello" });
    assert.deepEqual(await runners.runAction({ app, args: [1], auth, env, logs, name: "echo", stateCell }), { value: 1 });
    await assert.rejects(runners.runAction({ app, args: ["x".repeat(ACTION_ARGS_MAX_BYTES)], auth, env, logs, name: "echo", stateCell }), { message: `Action arguments exceed ${ACTION_ARGS_MAX_BYTES} bytes.` });
    await assert.rejects(runners.runAction({ app, args: [], auth, env, logs, name: "big", stateCell }), { message: `Action result exceeds ${ACTION_RESULT_MAX_BYTES} bytes.` });
    const aborted = new AbortController();
    aborted.abort(new Error("stop now"));
    await assert.rejects(runners.runAction({ app, args: [], auth, env, logs, name: "echo", signal: aborted.signal, stateCell }), { message: "stop now" });
    await assert.rejects(runners.runQuery({ app: { ...app, auth: { requireSignIn: true } }, auth: createSignedOutAuth(), env, logs, name: "who", stateCell }), { message: "Sign in is required." });

    const readOnly = await runners.runEndpoint({ auth, endpoint: { handler: async () => ({ ok: 1 }), name: "r", readOnly: true }, env, logs, request: {}, stateCell });
    assert.deepEqual(readOnly, { changedTables: [], result: { body: Buffer.from(`{"ok":1}`), headers: { "Content-Type": "application/json; charset=utf-8" }, status: 200 } });
    await assert.rejects(runners.runEndpoint({ auth, endpoint: { handler: "not a function", name: "gone" }, env, logs, request: {}, stateCell }), { message: "Unknown endpoint: gone" });
});
