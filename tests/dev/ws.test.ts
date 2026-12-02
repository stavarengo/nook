import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { WebSocket } from "ws";
import { AUTH_BASE_URL, fixtureFiles, installIdentityStandIn, loadInWorkspace, openSocket, op, waitFor, writeApp, type Frame, type IdentityStandIn, type TestSocket } from "./helpers.ts";

const { startDevServer, sendJson } = await loadInWorkspace(() => import("../../dist/cli/dev/server.js"));

type DevServer = Awaited<ReturnType<typeof startDevServer>>;
let server: DevServer;
let base: string;
let wsBase: string;
let identity: IdentityStandIn;
const sockets: TestSocket[] = [];

const alice = { displayName: "Alice", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: "guest:alice" };
const signedOut = { displayName: "Signed out", isAuthenticated: false, isGuest: false, isSignedIn: false, provider: null, userId: null };

async function guest(name = "alice"): Promise<TestSocket> {
    const socket = await openSocket(`${wsBase}/__nook/ws?nook_guest=${name}`);
    sockets.push(socket);
    await socket.take(op("auth.result"));
    return socket;
}

async function signedIn(token: string): Promise<{ first: Frame; socket: TestSocket }> {
    const socket = await openSocket(`${wsBase}/__nook/ws`, { protocol: "nook.auth.v1" });
    sockets.push(socket);
    socket.send({ op: "auth.connect", token });
    return { first: await socket.take(op("auth.result")), socket };
}

before(async () => {
    server = await startDevServer({ appDir: writeApp(fixtureFiles({ ".env.nook.server": "GREETING=hello from env\n" })), appId: "ws", port: 0, quiet: true, authBaseUrl: AUTH_BASE_URL });
    base = `http://127.0.0.1:${server.port}`;
    wsBase = `ws://127.0.0.1:${server.port}`;
    identity = await installIdentityStandIn();
});

after(async () => {
    identity.restore();
    await Promise.all(sockets.map((socket) => socket.close()));
    await server.close();
});

test("sendJson writes one JSON text frame", () => {
    const sent: unknown[] = [];
    sendJson({ send: (data: unknown) => sent.push(data) } as unknown as WebSocket, { op: "refresh" });
    assert.deepEqual(sent, [`{"op":"refresh"}`]);
});

test("a guest connection opens with its identity", async () => {
    const socket = await openSocket(`${wsBase}/__nook/ws?nook_guest=alice`);
    sockets.push(socket);
    assert.deepEqual(await socket.take(op("auth.result")), { auth: alice, op: "auth.result" });
    socket.send({ id: "who", op: "auth.get" });
    assert.deepEqual(await socket.take(op("auth.result", "who")), { auth: alice, id: "who", ok: true, op: "auth.result" });
});

test("a connection without an identity, a foreign origin or another path is refused", async () => {
    await assert.rejects(openSocket(`${wsBase}/__nook/ws`), /Unexpected server response: 401/);
    const entry = await waitFor(() => server.logs.entries.find((log) => log.message === "websocket upgrade failed"));
    assert.equal(entry.level, "warn");
    assert.deepEqual(entry.data, { error: "Create a guest session or sign in before connecting." });
    await assert.rejects(openSocket(`${wsBase}/__nook/ws?nook_guest=alice`, { origin: "http://evil.test" }), /Unexpected server response: 403/);
    await assert.rejects(openSocket(`${wsBase}/elsewhere?nook_guest=alice`), /socket hang up|ECONNRESET/);
});

test("queries subscribe and every socket refreshes after a write, the writer first", async () => {
    const writer = await guest();
    const reader = await guest("bob");
    writer.send({ args: [], id: 1, name: "list", op: "query.subscribe" });
    const initial = await writer.take(op("query.result", 1));
    const subscriptionId = initial.subscriptionId;
    assert.equal(typeof subscriptionId, "string");
    assert.deepEqual(initial, { data: [], id: 1, name: "list", ok: true, op: "query.result", subscriptionId });
    reader.send({ id: 1, name: "list", op: "query.subscribe" });
    const readerInitial = await reader.take(op("query.result", 1));
    assert.equal(readerInitial.subscriptionId, subscriptionId, "the id depends only on the query and its args");

    writer.send({ args: ["first note"], id: 2, name: "add", op: "mutation.run" });
    const result = await writer.take(op("mutation.result", 2));
    assert.deepEqual(result, { id: 2, ok: true, op: "mutation.result", result: "FIRST NOTE" });
    const refreshed = writer.frames.find((frame) => frame.op === "query.result" && frame.invalidation === true);
    assert.deepEqual(refreshed, { data: ["FIRST NOTE"], invalidation: true, name: "list", op: "query.result", subscriptionId });
    assert.ok(writer.frames.indexOf(refreshed) < writer.frames.indexOf(result), "the writer's refreshed query goes out before the mutation result");
    assert.deepEqual(await reader.take((frame) => frame.op === "query.result" && frame.invalidation === true), refreshed);

    const logs = await (await fetch(`${base}/__nook/logs`)).json() as { data: unknown; level: string; message: string }[];
    assert.ok(logs.some((log) => log.level === "info" && log.message === "added note" && JSON.stringify(log.data) === `{"value":"first note"}`));
});

test("an unsubscribed query stops refreshing", async () => {
    const socket = await guest("carol");
    const watcher = await guest("dave");
    socket.send({ id: 1, name: "list", op: "query.subscribe" });
    const { subscriptionId } = await socket.take(op("query.result", 1));
    watcher.send({ id: 1, name: "list", op: "query.subscribe" });
    await watcher.take(op("query.result", 1));
    socket.send({ id: 2, op: "query.unsubscribe", subscriptionId });
    assert.deepEqual(await socket.take(op("query.unsubscribe.result", 2)), { id: 2, ok: true, op: "query.unsubscribe.result" });
    socket.send({ args: ["second"], id: 3, name: "add", op: "mutation.run" });
    await socket.take(op("mutation.result", 3));
    await watcher.take((frame) => frame.invalidation === true);
    assert.equal(socket.frames.filter((frame) => frame.op === "query.result").length, 1, "only the initial result reached the unsubscribed socket");
});

test("handlers see the server env and the caller", async () => {
    const socket = await guest();
    socket.send({ id: 1, name: "greeting", op: "query.subscribe" });
    assert.equal((await socket.take(op("query.result", 1))).data, "hello from env");
    socket.send({ id: 2, name: "whoami", op: "query.subscribe" });
    assert.equal((await socket.take(op("query.result", 2))).data, "guest:alice");
});

test("bad frames and failing handlers get error replies on an open socket", async () => {
    const socket = await guest();
    socket.send("{not json");
    assert.deepEqual(await socket.take(op("error")), { error: "Invalid JSON message.", ok: false, op: "error" });
    socket.send({ id: 7, op: "query.subscribe" });
    assert.deepEqual(await socket.take(op("error", 7)), { error: "Invalid client message.", id: 7, ok: false, op: "error" });
    socket.send({ id: 8, op: "no.such.op" });
    assert.deepEqual(await socket.take(op("error", 8)), { error: "Invalid client message.", id: 8, ok: false, op: "error" });

    socket.send({ id: 9, name: "fail", op: "query.subscribe" });
    const queryError = await socket.take(op("query.error"));
    assert.deepEqual(queryError, { error: "query exploded", name: "fail", op: "query.error", subscriptionId: queryError.subscriptionId });
    assert.deepEqual(await socket.take(op("error", 9)), { error: "query exploded", id: 9, ok: false, op: "error" });
    socket.send({ id: 10, name: "nope", op: "query.subscribe" });
    assert.deepEqual(await socket.take(op("error", 10)), { error: "Unknown query: nope", id: 10, ok: false, op: "error" });
    socket.send({ args: [], id: 11, name: "nope", op: "mutation.run" });
    assert.deepEqual(await socket.take(op("error", 11)), { error: "Unknown mutation: nope", id: 11, ok: false, op: "error" });
    socket.send({ id: 12, kind: "mutation", name: "add", op: "optimistic.describe" });
    assert.deepEqual(await socket.take(op("error", 12)), { error: "Unknown operation: optimistic.describe", id: 12, ok: false, op: "error" });

    const before = socket.frames.length;
    socket.send({ op: "client.timings", timings: {} });
    socket.send({ id: 13, op: "auth.get" });
    await socket.take(op("auth.result", 13));
    assert.equal(socket.frames.length, before + 1, "client.timings gets no reply");
});

test("a signed-in connection verifies its identity frame through the auth stand-in", async () => {
    const token = await identity.token(base);
    const { first, socket } = await signedIn(token);
    const auth = first.auth as Record<string, unknown>;
    assert.equal(first.authRefresh, 1);
    assert.deepEqual(auth, {
        displayName: "Ada",
        email: "ada@example.test",
        emailVerified: true,
        identityAliases: ["local:ps_pairwise0001"],
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        provider: "local",
        subject: "local:usr_devtestsubject0001",
        userId: "local:usr_devtestsubject0001"
    });
    socket.send({ id: 1, name: "whoami", op: "query.subscribe" });
    assert.equal((await socket.take(op("query.result", 1))).data, "local:usr_devtestsubject0001");

    await assert.rejects(openSocket(`${wsBase}/__nook/ws?nook_token=${token}`, { protocol: "nook.auth.v1" }), /Unexpected server response: 401/);
    const entry = server.logs.entries.findLast((log) => log.message === "websocket upgrade failed");
    assert.deepEqual(entry?.data, { error: "URL credentials are not accepted by this protocol." });

    const rejected = await openSocket(`${wsBase}/__nook/ws`, { protocol: "nook.auth.v1" });
    const closed = new Promise<void>((resolve) => rejected.ws.once("close", () => resolve()));
    rejected.send({ op: "auth.connect", token: "not a token" });
    await closed;
    assert.deepEqual(rejected.frames, [], "a bad identity frame closes the socket without a reply");
});

test("auth.refresh swaps the token of a signed-in socket only", async () => {
    const { socket } = await signedIn(await identity.token(base));
    socket.send({ id: "r1", op: "auth.refresh", token: await identity.token(base, { exp: Math.floor(Date.now() / 1000) + 7200 }) });
    const refreshed = await socket.take(op("auth.result", "r1"));
    assert.equal(refreshed.ok, true);
    assert.equal((refreshed.auth as Record<string, unknown>).userId, "local:usr_devtestsubject0001");

    socket.send({ id: "r2", op: "auth.refresh", token: await identity.token(base, { nook_sub: "usr_someoneelse000001" }) });
    assert.deepEqual(await socket.take(op("error", "r2")), { error: "The new token was not accepted.", id: "r2", ok: false, op: "error" });

    const guestSocket = await guest();
    guestSocket.send({ id: "r3", op: "auth.refresh", token: "anything" });
    assert.deepEqual(await guestSocket.take(op("error", "r3")), { error: "Only a signed-in connection can refresh its token.", id: "r3", ok: false, op: "error" });
});

test("a sign-in service outage fails the message and keeps the socket signed in", async () => {
    const { first, socket } = await signedIn(await identity.token(base));
    identity.session.status = "down";
    try {
        socket.send({ id: 1, name: "whoami", op: "query.subscribe" });
        assert.deepEqual(await socket.take(op("error", 1)), { error: "Sign-in verification is temporarily unavailable. Try again.", id: 1, ok: false, op: "error" });
    }
    finally {
        identity.session.status = "active";
    }
    socket.send({ id: 2, op: "auth.get" });
    assert.deepEqual(await socket.take(op("auth.result", 2)), { auth: first.auth, id: 2, ok: true, op: "auth.result" });
    assert.equal(socket.frames.filter((frame) => frame.op === "auth.result" && frame.id === undefined).length, 1);
});

test("a revoked session is noticed on the next message and signs the socket out", async () => {
    const { socket } = await signedIn(await identity.token(base));
    identity.session.status = "revoked";
    try {
        socket.send({ id: 1, op: "auth.get" });
        assert.deepEqual(await socket.take((frame) => frame.op === "auth.result" && frame.id === undefined), { auth: signedOut, op: "auth.result" });
        assert.deepEqual(await socket.take(op("auth.result", 1)), { auth: signedOut, id: 1, ok: true, op: "auth.result" });
        socket.send({ id: 2, name: "list", op: "query.subscribe" });
        assert.deepEqual(await socket.take(op("error", 2)), { error: "Create a guest session or sign in before connecting.", id: 2, ok: false, op: "error" });
    }
    finally {
        identity.session.status = "active";
    }
});
