// write-queue: at most 4 writes in flight per connection, FIFO behind them,
// bounded, and never resent after the connection that would carry them ends.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { FakeWebSocket, GUEST_AUTH, installBrowser } from "./browser.ts";

mock.timers.enable({ apis: ["setTimeout"] });
Math.random = () => 0;
installBrowser({ url: "https://app.example/", auth: { session: { auth: GUEST_AUTH } } });
const transport = await import("../../dist/client/transport.js");

const NOT_SENT_CLOSED = "The Nook connection closed before this write was sent, so the server did not apply it. The client reconnects on its own. Read the current state, then send it again if it still applies.";
const RESULT_UNKNOWN = "The Nook connection closed before this request finished, so its result is unknown: the server may have applied it. The client reconnects on its own, so read the current state before you send it again.";
const NOT_SENT_REPLACED = "The Nook connection was replaced before this write was sent, usually because the signed-in user changed, so the server did not apply it. Read the current state on the new connection before you send it again.";
const REPLACED_UNKNOWN = "The Nook connection was replaced before this request finished, usually because the signed-in user changed, so its result is unknown. Read the current state on the new connection before you send it again.";
const NOT_SENT_USER_CHANGED = "The signed-in user changed before this write was sent, so the server did not apply it. Read the current state before you send it again.";

type Outcome = { ok: unknown } | { error: string };
const outcome = (promise: Promise<unknown>): Promise<Outcome> => promise.then((ok) => ({ ok }), (error: Error) => ({ error: error.message }));
const writes = (socket: FakeWebSocket) => socket.sent.filter((frame) => frame.op === "mutation.run" || frame.op === "action.run");
const answered = new Set<unknown>();
function ack(socket: FakeWebSocket, frame: Record<string, unknown>, result: unknown = null): void {
    answered.add(frame.id);
    socket.receive({ op: frame.op === "mutation.run" ? "mutation.result" : "action.result", id: frame.id, ok: true, result });
}
function ackAll(socket: FakeWebSocket): void {
    for (const frame of writes(socket)) if (!answered.has(frame.id)) ack(socket, frame);
}

async function openSocket(): Promise<FakeWebSocket> {
    const before = FakeWebSocket.instances.length;
    await transport.connect();
    assert.equal(FakeWebSocket.instances.length, before + 1);
    const socket = FakeWebSocket.latest();
    socket.open();
    return socket;
}

let socket = await openSocket();

test("the guest socket connects to the app origin without a subprotocol", () => {
    assert.equal(socket.url, "wss://app.example/__nook/ws");
    assert.equal(socket.protocols, undefined);
});

test("sends at most 4 writes at once; later ones wait in call order and go out as slots free", async () => {
    const calls = [1, 2, 3, 4, 5, 6].map((n) => outcome(transport.request("mutation.run", { name: "add", args: [n] })));
    assert.deepEqual(writes(socket).map((frame) => frame.args), [[1], [2], [3], [4]]);
    const ids = writes(socket).map((frame) => frame.id);
    assert.equal(new Set(ids).size, 4);
    ack(socket, writes(socket)[2], "third");
    assert.deepEqual(writes(socket).map((frame) => frame.args), [[1], [2], [3], [4], [5]]);
    ackAll(socket);
    ackAll(socket);
    assert.deepEqual(writes(socket).slice(-2).map((frame) => frame.args), [[5], [6]]);
    assert.deepEqual((await Promise.all(calls))[2], { ok: "third" });
});

test("a queued write keeps the arguments it was called with", async () => {
    const blockers = [1, 2, 3, 4].map(() => transport.request("action.run", { name: "slow", args: [] }));
    const arg = { title: "before" };
    const queued = transport.request("action.run", { name: "save", args: [arg] });
    arg.title = "after";
    ackAll(socket);
    const sent = writes(socket).at(-1);
    assert.deepEqual(sent?.args, [{ title: "before" }]);
    ackAll(socket);
    await Promise.all([...blockers, queued]);
});

test("a server error rejects with its message, or a default", async () => {
    const failing = outcome(transport.request("mutation.run", { name: "bad", args: [] }));
    const silent = outcome(transport.request("mutation.run", { name: "bad", args: [] }));
    const [first, second] = writes(socket).slice(-2);
    answered.add(first.id).add(second.id);
    socket.receive({ op: "error", id: first.id, ok: false, error: "Title is required." });
    socket.receive({ op: "error", id: second.id, ok: false });
    assert.deepEqual(await failing, { error: "Title is required." });
    assert.deepEqual(await silent, { error: "The request failed and the server sent no reason. Read the server-side error with nook logs." });
});

test("arguments that are not JSON reject the call instead of throwing", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.ok("error" in await outcome(transport.runMutation("add", [circular])));
    assert.ok("error" in await outcome(transport.request("action.run", { name: "x", args: [10n] })));
});

test("holds at most 1000 queued writes", async () => {
    const inFlight = [1, 2, 3, 4].map(() => outcome(transport.request("action.run", { name: "slow", args: [] })));
    const queued = Array.from({ length: 1000 }, () => outcome(transport.request("action.run", { name: "queued", args: [] })));
    const overflow = await outcome(transport.request("action.run", { name: "one-too-many", args: [] }));
    assert.deepEqual(overflow, { error: "Too many writes are waiting to be sent (max 1000). Await earlier writes, or put many rows in one mutation." });

    // The socket closes: queued writes were never sent and say so; sent ones have an unknown result.
    socket.serverClose(1006);
    for (const result of await Promise.all(queued)) assert.deepEqual(result, { error: NOT_SENT_CLOSED });
    for (const result of await Promise.all(inFlight)) assert.deepEqual(result, { error: RESULT_UNKNOWN });
});

test("reconnects after the backoff and never resends a failed write", async () => {
    const before = FakeWebSocket.instances.length;
    // reconnectDelayMs(0) with Math.random() = 0: 500 ms * 0.5.
    mock.timers.tick(249);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, before);
    mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, before + 1);
    socket = FakeWebSocket.latest();
    socket.open();
    assert.deepEqual(writes(socket), []);
});

test("a write after the reconnect goes out on the new socket", async () => {
    const call = transport.request("mutation.run", { name: "add", args: ["fresh"] });
    assert.deepEqual(writes(socket).map((frame) => frame.args), [["fresh"]]);
    ackAll(socket);
    assert.equal(await call, null);
});

test("a change of user fails queued writes but not sent ones", async () => {
    const inFlight = [1, 2, 3, 4].map(() => outcome(transport.request("action.run", { name: "slow", args: [] })));
    const queued = outcome(transport.request("action.run", { name: "queued", args: [] }));
    socket.receive({ op: "auth.result", ok: true, auth: { ...GUEST_AUTH, displayName: "Bob", userId: "guest:bob" } });
    assert.deepEqual(await queued, { error: NOT_SENT_USER_CHANGED });
    ackAll(socket);
    for (const result of await Promise.all(inFlight)) assert.deepEqual(result, { ok: null });
});

test("disconnect fails queued writes and rejects sent ones as replaced", async () => {
    const inFlight = [1, 2, 3, 4].map(() => outcome(transport.request("action.run", { name: "slow", args: [] })));
    const queued = outcome(transport.request("action.run", { name: "queued", args: [] }));
    transport.disconnect();
    assert.equal(socket.closeCalls, 1);
    assert.deepEqual(await queued, { error: NOT_SENT_REPLACED });
    for (const result of await Promise.all(inFlight)) assert.deepEqual(result, { error: REPLACED_UNKNOWN });
});
