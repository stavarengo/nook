// optimistic-transport: the transport's wire flow (subscribe, results, patches,
// resync, predictions and acks, reconnect) over a scripted WebSocket.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { FakeWebSocket, GUEST_AUTH, installBrowser } from "./browser.ts";
import type { QueryMetadata } from "../../dist/client/transport.js";
import type { WriteProgram, WriteStep } from "../../dist/_core/index.js";

mock.timers.enable({ apis: ["setTimeout"] });
Math.random = () => 0;
const page = installBrowser({ url: "https://app.example/", auth: { session: { auth: GUEST_AUTH } } });
const transport = await import("../../dist/client/transport.js");

const NOT_SENT_UNCONFIRMED = "This write names a new row that Nook showed before the server created it, and the server did not return that row's id, so the server did not apply this write. Read the current state, then send it again if it still applies. To act on a new row at once, end the mutation that inserts it with `return await ctx.db.<table>.insert(...)`, and no other return.";

type Row = { [key: string]: unknown; id: string };
const row = (id: string, title: string, minute: number): Row => {
    const at = `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
    return { id, title, done: false, createdAt: at, updatedAt: at };
};
const MILK = row("r1", "Milk", 1);
const EGGS = row("r2", "Eggs", 2);
const LIMITS = { maxBytesRead: 1_000_000, maxDirectGets: 100, maxIndexKeyBytes: 1024, maxRowsRead: 1000, maxRowsReturned: 1000, maxValueBytes: 100_000, maxWrites: 100 };
const insertStep: WriteStep = {
    kind: "insert",
    table: "t_todos",
    name: "row",
    value: { kind: "object", entries: [{ key: "title", value: { kind: "argument", index: 0 } }, { key: "done", value: { kind: "literal", value: false } }] },
    fields: { title: { kind: "string" }, done: { kind: "boolean" } },
    indexes: []
};
const ADD_TODO: WriteProgram = { version: 1, limits: LIMITS, steps: [insertStep, { kind: "return", value: { kind: "variable", name: "row" } }] };
const ADD_SILENTLY: WriteProgram = { version: 1, limits: LIMITS, steps: [insertStep] };
const RENAME: WriteProgram = {
    version: 1,
    limits: LIMITS,
    steps: [{ kind: "update", table: "t_todos", id: { kind: "argument", index: 0 }, patch: { kind: "object", entries: [{ key: "title", value: { kind: "literal", value: "Renamed" } }] }, fields: { title: { kind: "string" }, done: { kind: "boolean" } }, indexes: [] }]
};

type Delivery = { value: unknown; metadata?: QueryMetadata };
const deliveries: Delivery[] = [];
const listener = (value: unknown, metadata?: QueryMetadata) => deliveries.push({ value, metadata });
const titles = (value: unknown) => (value as Row[]).map((item) => item.title);
const subscription = transport.querySubscription("todos", { list: "home" });
let socket: FakeWebSocket;
const lastFrame = (op: string) => {
    const frame = socket.sent.filter((candidate) => candidate.op === op).at(-1);
    assert.ok(frame, `no ${op} frame`);
    return frame;
};
let requestId = 0;
const version = (stream: string, sequence: number) => ({ requestId, stream, sequence });

test("query ids: one argument is wrapped into a one-element tuple, the tuple form is not", () => {
    assert.equal(subscription.subscriptionId, 'todos:[{"list":"home"}]');
    assert.deepEqual(subscription.args, [{ list: "home" }]);
    assert.equal(transport.querySubscription("todos").subscriptionId, "todos:[]");
    assert.equal(transport.querySubscriptionTuple("pair", [1, 2]).subscriptionId, "pair:[1,2]");
});

test("the first listener connects and subscribes with patches; the first result reaches it", async () => {
    transport.addQueryListener(subscription, listener);
    await new Promise((resolve) => setImmediate(resolve));
    socket = FakeWebSocket.latest();
    socket.open();
    const frame = lastFrame("query.subscribe");
    requestId = frame.id as number;
    assert.deepEqual(frame, { args: [{ list: "home" }], id: requestId, name: "todos", op: "query.subscribe", patches: true });
    assert.equal(transport.hasQueryValue(subscription.subscriptionId), false);
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", ok: true, id: requestId, data: [MILK], version: version("st1", 1) });
    assert.deepEqual(deliveries.at(-1), { value: [MILK], metadata: { invalidation: false } });
    assert.deepEqual(transport.getQueryValue(subscription.subscriptionId), [MILK]);
});

test("a patch applies to the versioned base; duplicates and older frames are dropped", () => {
    const patch = { op: "query.patch", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, base: version("st1", 1), version: version("st1", 2), operations: [{ op: "splice", path: [], index: 1, deleteCount: 0, items: [EGGS] }] };
    socket.receive(patch);
    assert.deepEqual(deliveries.at(-1), { value: [MILK, EGGS], metadata: { invalidation: true } });
    const count = deliveries.length;
    socket.receive(patch);
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, data: [], version: version("st1", 1) });
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "other", invalidation: true, data: [], version: version("st1", 9) });
    assert.equal(deliveries.length, count);
});

test("a gap in the patch sequence resets the query to loading and subscribes again", () => {
    const subscribes = socket.sent.filter((frame) => frame.op === "query.subscribe").length;
    socket.receive({ op: "query.patch", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, base: version("st1", 3), version: version("st1", 4), operations: [] });
    assert.deepEqual(deliveries.at(-1), { value: undefined, metadata: { invalidation: false } });
    assert.equal(socket.sent.filter((frame) => frame.op === "query.subscribe").length, subscribes + 1);
    const frame = lastFrame("query.subscribe");
    assert.notEqual(frame.id, requestId);
    // Frames for the old request no longer count.
    const count = deliveries.length;
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, data: [], version: version("st1", 5) });
    assert.equal(deliveries.length, count);
    requestId = frame.id as number;
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", ok: true, id: requestId, data: [MILK, EGGS], version: version("st2", 1) });
    assert.deepEqual(deliveries.at(-1), { value: [MILK, EGGS], metadata: { invalidation: false } });
});

test("a query error reaches listeners as an Error, with a default message, and the next value clears it", () => {
    socket.receive({ op: "query.error", subscriptionId: subscription.subscriptionId, name: "todos", error: "Missing index." });
    const failed = deliveries.at(-1);
    assert.deepEqual(failed?.value, [MILK, EGGS]);
    assert.equal(failed?.metadata?.error?.message, "Missing index.");
    assert.equal(transport.getQueryError(subscription.subscriptionId)?.message, "Missing index.");
    socket.receive({ op: "query.error", subscriptionId: subscription.subscriptionId, name: "todos" });
    assert.equal(deliveries.at(-1)?.metadata?.error?.message, "The query failed and the server sent no reason. Read the server-side error with nook logs.");
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, data: [MILK, EGGS], version: version("st3", 1) });
    assert.equal(transport.getQueryError(subscription.subscriptionId), undefined);
    assert.deepEqual(deliveries.at(-1), { value: [MILK, EGGS], metadata: { invalidation: true } });
});

test("a refresh frame reloads the page once", () => {
    socket.receive({ op: "refresh" });
    socket.receive({ op: "refresh", clientBundleHash: "abc" });
    assert.equal(page.location.reloads, 1);
});

let temporaryId = "";
test("with a server that offers predictions, a mutation shows at once and the ack swaps in the server rows", async () => {
    socket.receive({ op: "auth.result", ok: true, auth: GUEST_AUTH, optimistic: 1 });
    const describeView = lastFrame("optimistic.describe");
    assert.deepEqual({ ...describeView, id: 0 }, { id: 0, op: "optimistic.describe", kind: "view", name: "todos", args: [{ list: "home" }] });
    socket.receive({ op: "optimistic.result", id: describeView.id, ok: true, result: { kind: "range", table: "t_todos", sortFields: ["createdAt", "id"], order: "asc", clauses: [] } });
    for (const [name, program] of [["addTodo", ADD_TODO], ["addSilently", ADD_SILENTLY], ["rename", RENAME]] as const) {
        transport.prefetchMutation(name);
        const describe = lastFrame("optimistic.describe");
        assert.deepEqual({ ...describe, id: 0 }, { id: 0, op: "optimistic.describe", kind: "mutation", name });
        socket.receive({ op: "optimistic.result", id: describe.id, ok: true, result: program });
    }
    await new Promise((resolve) => setImmediate(resolve));

    const call = transport.runMutation("addTodo", ["Bread"]);
    const predicted = deliveries.at(-1)?.value as Row[];
    assert.deepEqual(titles(predicted), ["Milk", "Eggs", "Bread"]);
    temporaryId = predicted[2].id;
    assert.match(temporaryId, /^new-/);
    const frame = lastFrame("mutation.run");
    assert.deepEqual(frame, { id: frame.id, op: "mutation.run", name: "addTodo", args: ["Bread"], ackAfterRefresh: true });

    // The refreshed query result arrives before the ack and is held.
    const bread = row("srv-bread", "Bread", 3);
    const count = deliveries.length;
    socket.receive({ op: "query.result", subscriptionId: subscription.subscriptionId, name: "todos", invalidation: true, data: [MILK, EGGS, bread], version: version("st4", 1) });
    assert.equal(deliveries.length, count);
    socket.receive({ op: "mutation.result", id: frame.id, ok: true, result: bread });
    assert.deepEqual(await call, bread);
    assert.deepEqual(deliveries.at(-1)?.value, [MILK, EGGS, bread]);
});

test("a later write that names the predicted row is sent with the server id", async () => {
    const call = transport.runMutation("rename", [temporaryId]);
    assert.deepEqual(lastFrame("mutation.run").args, ["srv-bread"]);
    socket.receive({ op: "mutation.result", id: lastFrame("mutation.run").id, ok: true, result: null });
    await call;
});

test("a write that names a row whose server id was never returned is not sent", async () => {
    const insert = transport.runMutation("addSilently", ["Jam"]);
    const jam = (deliveries.at(-1)?.value as Row[]).find((item) => item.title === "Jam");
    assert.ok(jam);
    socket.receive({ op: "mutation.result", id: lastFrame("mutation.run").id, ok: true, result: null });
    await insert;
    const sent = socket.sent.length;
    await assert.rejects(transport.runMutation("rename", [jam.id]), { message: NOT_SENT_UNCONFIRMED });
    assert.equal(socket.sent.length, sent);
});

test("a failed predicted call rolls its rows back", async () => {
    const before = deliveries.at(-1)?.value;
    const call = transport.runMutation("addTodo", ["Cheese"]);
    assert.ok(titles(deliveries.at(-1)?.value).includes("Cheese"));
    socket.receive({ op: "error", id: lastFrame("mutation.run").id, ok: false, error: "Quota exceeded." });
    await assert.rejects(call, { message: "Quota exceeded." });
    assert.deepEqual(deliveries.at(-1)?.value, before);
});

test("disabling optimistic updates stops predicting, but keeps the ack-after-refresh contract", async () => {
    transport.disableOptimisticUpdates();
    const count = deliveries.length;
    const call = transport.runMutation("addTodo", ["Pears"]);
    assert.equal(deliveries.length, count);
    assert.equal(lastFrame("mutation.run").ackAfterRefresh, true);
    socket.receive({ op: "mutation.result", id: lastFrame("mutation.run").id, ok: true, result: null });
    await call;
});

test("reconnectDelayMs doubles from 500 ms up to 10 s, scaled by a random factor in [0.5, 1]", () => {
    Math.random = () => 0;
    assert.deepEqual([0, 1, 2, 3, 4, 5, 30].map(transport.reconnectDelayMs), [250, 500, 1000, 2000, 4000, 5000, 5000]);
    Math.random = () => 0.999_999;
    assert.equal(transport.reconnectDelayMs(0), 500);
    assert.equal(transport.reconnectDelayMs(10), 10_000);
    Math.random = () => 0;
});

test("a closed socket reconnects after the backoff, resets values to loading, and subscribes again", async () => {
    const before = FakeWebSocket.instances.length;
    socket.serverClose(1006);
    mock.timers.tick(250);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeWebSocket.instances.length, before + 1);
    assert.deepEqual(deliveries.at(-1), { value: undefined, metadata: { connectionChanged: true, invalidation: false } });
    socket = FakeWebSocket.latest();
    socket.open();
    const frame = lastFrame("query.subscribe");
    assert.deepEqual({ ...frame, id: 0 }, { args: [{ list: "home" }], id: 0, name: "todos", op: "query.subscribe", patches: true });
});

test("the last listener leaving unsubscribes", () => {
    transport.removeQueryListener(subscription.subscriptionId, listener);
    assert.deepEqual(socket.sent.at(-1), { op: "query.unsubscribe", subscriptionId: subscription.subscriptionId });
    assert.equal(transport.hasQueryValue(subscription.subscriptionId), false);
});
