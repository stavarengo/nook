// client-timings: latency histograms sent to the server as `client.timings` frames.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { dispatch, FakeWebSocket, installBrowser, type FakeBrowser } from "./browser.ts";

mock.timers.enable({ apis: ["setTimeout"] });
installBrowser({ url: "https://app.example/" });
const { createClientTimings } = await import("../../dist/client/telemetry.js");

// Upper bucket bounds in ms (matching TIMING_BUCKET_BOUNDS_MS); one more bucket holds larger values.
const BOUNDS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
function buckets(counts: Record<number, number>): number[] {
    return Array.from({ length: BOUNDS.length + 1 }, (_, index) => counts[index] ?? 0);
}

type Socket = { readyState: number; frames: unknown[]; send(data: string): void };
function socket(): Socket {
    const frames: unknown[] = [];
    return { readyState: FakeWebSocket.OPEN, frames, send: (data) => frames.push(JSON.parse(data)) };
}
const ACCEPTS = { op: "auth.result", ok: true, auth: {}, clientTimings: 1 } as const;

function setup(): { page: FakeBrowser; clock: { now: number }; timings: ReturnType<typeof createClientTimings> } {
    const page = installBrowser({ url: "https://app.example/" });
    const clock = { now: 0 };
    return { page, clock, timings: createClientTimings({ now: () => clock.now }) };
}

test("sends nothing on a socket whose server did not offer clientTimings", () => {
    const { clock, timings } = setup();
    const target = socket();
    timings.authResult(target, { op: "auth.result", ok: true, auth: {} });
    timings.subscribed("q1");
    clock.now = 30;
    timings.queryResult("q1");
    mock.timers.tick(60_000);
    assert.deepEqual(target.frames, []);
});

test("sends the bucket counts 30 s after a new sample, and only counts", () => {
    const { clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    clock.now = 1000;
    timings.subscribed("q1");
    clock.now = 1030;
    timings.queryResult("q1");
    mock.timers.tick(29_999);
    assert.deepEqual(target.frames, []);
    mock.timers.tick(1);
    assert.deepEqual(target.frames, [{
        op: "client.timings",
        timings: {
            // Navigation start (0) to the first query result: 1030 ms, in the <= 2500 bucket.
            "page_load.first_result": buckets({ 13: 1 }),
            // Subscribe to first result: 30 ms, in the <= 50 bucket.
            "query.first_result": buckets({ 8: 1 })
        }
    }]);
    // No new sample, no new message.
    mock.timers.tick(60_000);
    assert.equal(target.frames.length, 1);
});

test("waits at least 10 s between two messages on one socket", () => {
    const { page, clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    const first = timings.startMutation();
    clock.now = 5;
    first();
    mock.timers.tick(30_000);
    assert.equal(target.frames.length, 1);
    clock.now = 1000;
    const second = timings.startMutation();
    clock.now = 1020;
    second();
    // `pagehide` flushes, but only 1020 ms passed since the last message.
    dispatch(page.window, "pagehide");
    assert.equal(target.frames.length, 1);
    // The flush waits out the rest of the gap: 5 + 10 000 - 1020 = 8985 ms.
    mock.timers.tick(8_984);
    assert.equal(target.frames.length, 1);
    clock.now = 10_005;
    mock.timers.tick(1);
    assert.deepEqual(target.frames[1], { op: "client.timings", timings: { "mutation.ack": buckets({ 7: 1 }) } });
});

test("a page hidden while a sample runs drops that sample, and hiding flushes", () => {
    const { page, clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    const done = timings.startMutation();
    clock.now = 3;
    done();
    timings.subscribed("q1");
    page.document.visibilityState = "hidden";
    dispatch(page.document, "visibilitychange");
    // The hide flushed the finished mutation sample at once.
    assert.deepEqual(target.frames, [{ op: "client.timings", timings: { "mutation.ack": buckets({ 5: 1 }) } }]);
    const startedHidden = timings.startMutation();
    page.document.visibilityState = "visible";
    dispatch(page.document, "visibilitychange");
    clock.now = 50;
    timings.queryResult("q1");
    startedHidden();
    mock.timers.tick(60_000);
    // page_load and the query started before the hide, the mutation while hidden: all dropped.
    assert.equal(target.frames.length, 1);
});

test("the first pointerdown or keydown cancels the page-load timing", () => {
    const { page, clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    dispatch(page.window, "keydown");
    timings.subscribed("q1");
    clock.now = 40;
    timings.queryResult("q1");
    mock.timers.tick(30_000);
    assert.deepEqual(target.frames, [{ op: "client.timings", timings: { "query.first_result": buckets({ 8: 1 }) } }]);
});

test("reconnect.resync spans a close to the last active query's first result after reopening", () => {
    const { clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    dispatch((globalThis as unknown as { window: EventTarget }).window, "pointerdown");
    clock.now = 100;
    timings.socketClosed();
    clock.now = 200;
    timings.socketOpened(["a", "b"]);
    timings.queryResult("a");
    clock.now = 350;
    timings.queryResult("b");
    mock.timers.tick(30_000);
    assert.deepEqual(target.frames, [{ op: "client.timings", timings: { "reconnect.resync": buckets({ 10: 1 }) } }]);
});

test("a query that stops during a resync ends the resync without a sample", () => {
    const { clock, timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    dispatch((globalThis as unknown as { window: EventTarget }).window, "pointerdown");
    timings.socketClosed();
    timings.socketOpened(["a", "b"]);
    timings.queryResult("a");
    timings.stopQuery("b");
    clock.now = 10;
    timings.queryResult("b");
    mock.timers.tick(30_000);
    assert.deepEqual(target.frames, []);
});

test("keeps at most 1000 samples of one kind per message", () => {
    const { timings } = setup();
    const target = socket();
    timings.authResult(target, ACCEPTS);
    for (let index = 0; index < 1001; index += 1) timings.startMutation()();
    mock.timers.tick(30_000);
    assert.deepEqual(target.frames, [{ op: "client.timings", timings: { "mutation.ack": buckets({ 0: 1000 }) } }]);
});

test("sends nothing while the socket is not open", () => {
    const { timings } = setup();
    const target = socket();
    target.readyState = FakeWebSocket.CLOSED;
    timings.authResult(target, ACCEPTS);
    timings.startMutation()();
    mock.timers.tick(60_000);
    dispatch((globalThis as unknown as { window: EventTarget }).window, "pagehide");
    assert.deepEqual(target.frames, []);
});

test("a new socket is not held to the previous socket's 10 s gap", () => {
    const { page, clock, timings } = setup();
    const first = socket();
    timings.authResult(first, ACCEPTS);
    timings.startMutation()();
    dispatch(page.window, "pagehide");
    assert.equal(first.frames.length, 1);
    clock.now = 1000;
    const next = socket();
    timings.startMutation()();
    timings.authResult(next, ACCEPTS);
    dispatch(page.window, "pagehide");
    assert.equal(next.frames.length, 1);
});

test("a host without a clock records nothing", () => {
    installBrowser({ url: "https://app.example/" });
    const timings = createClientTimings({ now: () => Number.NaN });
    const target = socket();
    timings.authResult(target, ACCEPTS);
    timings.startMutation()();
    mock.timers.tick(60_000);
    assert.deepEqual(target.frames, []);
});
