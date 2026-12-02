import assert from "node:assert/strict";
import { test } from "node:test";
import {
    ACTION_ARGS_MAX_BYTES, ACTION_RESULT_MAX_BYTES, ACTION_TIMEOUT_MS, AUTH_REFRESH_VERSION, CLIENT_TIMING_KINDS,
    CLIENT_TIMINGS_MAX_COUNT, CLIENT_TIMINGS_MIN_GAP_MS, CLIENT_TIMINGS_VERSION, MAX_CLIENT_MESSAGE_BYTES,
    MAX_IN_FLIGHT_WRITES_PER_CONNECTION, MAX_PENDING_WEBSOCKET_AUTH, OPTIMISTIC_AUTH_FIELDS, OPTIMISTIC_VERSION,
    TIMING_BUCKET_BOUNDS_MS, WEBSOCKET_AUTH_MAX_BYTES, WEBSOCKET_AUTH_PROTOCOL, WEBSOCKET_AUTH_TIMEOUT_MS, parseClientFrame
} from "../../dist/_core/index.js";

test("protocol limits and versions", () => {
    assert.equal(ACTION_ARGS_MAX_BYTES, 16384);
    assert.equal(ACTION_RESULT_MAX_BYTES, 49152);
    assert.equal(ACTION_TIMEOUT_MS, 5000);
    assert.equal(WEBSOCKET_AUTH_PROTOCOL, "nook.auth.v1");
    assert.equal(WEBSOCKET_AUTH_TIMEOUT_MS, 5000);
    assert.equal(WEBSOCKET_AUTH_MAX_BYTES, 16384);
    assert.equal(MAX_PENDING_WEBSOCKET_AUTH, 256);
    assert.equal(MAX_IN_FLIGHT_WRITES_PER_CONNECTION, 4);
    assert.equal(MAX_CLIENT_MESSAGE_BYTES, 65536);
    assert.equal(AUTH_REFRESH_VERSION, 1);
    assert.equal(CLIENT_TIMINGS_VERSION, 1);
    assert.equal(OPTIMISTIC_VERSION, 1);
    assert.equal(CLIENT_TIMINGS_MAX_COUNT, 1000);
    assert.equal(CLIENT_TIMINGS_MIN_GAP_MS, 10000);
    assert.deepEqual(TIMING_BUCKET_BOUNDS_MS, [0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000]);
    assert.deepEqual(CLIENT_TIMING_KINDS, ["page_load.first_result", "query.first_result", "mutation.ack", "reconnect.resync"]);
    assert.deepEqual(OPTIMISTIC_AUTH_FIELDS, ["userId", "isSignedIn", "isGuest", "isAuthenticated", "provider", "displayName", "email", "emailVerified", "picture", "subject"]);
});

test("a frame that is not a plain object is invalid without an id", () => {
    for (const value of [null, undefined, "auth.get", 5, [], new Date(), Object.create(null)]) {
        assert.deepEqual(parseClientFrame(value), { kind: "invalid" });
    }
});

test("client.timings routes before any validation and keeps the frame as is", () => {
    const frame = { op: "client.timings", id: { bad: true }, timings: "not checked here" };
    const parsed = parseClientFrame(frame);
    assert.equal(parsed.kind, "timings");
    assert.ok(parsed.kind === "timings" && parsed.frame === frame);
});

test("an invalid request id makes the frame invalid without an id", () => {
    for (const id of [{}, null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.deepEqual(parseClientFrame({ op: "auth.get", id }), { kind: "invalid" });
    }
});

test("an invalid frame with a valid id keeps the id", () => {
    assert.deepEqual(parseClientFrame({ op: "auth.connect", id: 3 }), { id: 3, kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "query.subscribe", id: "r1" }), { id: "r1", kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "nope" }), { kind: "invalid" });
});

test("auth.get drops extra fields", () => {
    assert.deepEqual(parseClientFrame({ op: "auth.get", id: 7, extra: 1 }), { kind: "message", message: { id: 7, op: "auth.get" } });
    assert.deepEqual(parseClientFrame({ op: "auth.get" }), { kind: "message", message: { op: "auth.get" } });
});

test("auth.refresh follows the auth.connect token rules", () => {
    assert.deepEqual(parseClientFrame({ op: "auth.refresh", id: 1, token: "abc.def.ghi" }), {
        kind: "message",
        message: { id: 1, op: "auth.refresh", token: "abc.def.ghi" }
    });
    const max = "t".repeat(WEBSOCKET_AUTH_MAX_BYTES);
    assert.equal(parseClientFrame({ op: "auth.refresh", token: max }).kind, "message");
    for (const token of ["", "a b", "a\tb", "a,b", `${max}t`, 5, undefined]) {
        assert.deepEqual(parseClientFrame({ op: "auth.refresh", id: 1, token }), { id: 1, kind: "invalid" });
    }
});

test("query.subscribe keeps name, args and a true patches flag", () => {
    const parsed = parseClientFrame({ op: "query.subscribe", id: "a", name: "todos", args: [1], patches: true, extra: 1 });
    assert.deepEqual(parsed, { kind: "message", message: { id: "a", name: "todos", args: [1], patches: true, op: "query.subscribe" } });
    assert.ok(parsed.kind === "message");
    assert.equal(JSON.stringify(parsed.message), '{"id":"a","name":"todos","args":[1],"patches":true,"op":"query.subscribe"}');
    assert.deepEqual(parseClientFrame({ op: "query.subscribe", name: "todos", patches: false }), {
        kind: "message",
        message: { name: "todos", op: "query.subscribe" }
    });
});

test("query.subscribe rejects a bad name, args or patches flag", () => {
    for (const frame of [
        { op: "query.subscribe", id: 2 },
        { op: "query.subscribe", id: 2, name: 5 },
        { op: "query.subscribe", id: 2, name: "q", args: "x" },
        { op: "query.subscribe", id: 2, name: "q", args: null },
        { op: "query.subscribe", id: 2, name: "q", patches: "yes" },
        { op: "query.subscribe", id: 2, name: "q", patches: 1 }
    ]) {
        assert.deepEqual(parseClientFrame(frame), { id: 2, kind: "invalid" });
    }
});

test("query.unsubscribe needs a string subscription id", () => {
    assert.deepEqual(parseClientFrame({ op: "query.unsubscribe", id: 4, subscriptionId: "s" }), {
        kind: "message",
        message: { id: 4, op: "query.unsubscribe", subscriptionId: "s" }
    });
    assert.deepEqual(parseClientFrame({ op: "query.unsubscribe", id: 4, subscriptionId: 1 }), { id: 4, kind: "invalid" });
});

test("mutation.run keeps a true ackAfterRefresh flag first", () => {
    const parsed = parseClientFrame({ op: "mutation.run", id: 9, name: "add", args: ["x"], ackAfterRefresh: true });
    assert.ok(parsed.kind === "message");
    assert.equal(JSON.stringify(parsed.message), '{"ackAfterRefresh":true,"id":9,"name":"add","args":["x"],"op":"mutation.run"}');
    assert.deepEqual(parseClientFrame({ op: "mutation.run", name: "add", ackAfterRefresh: false }), {
        kind: "message",
        message: { name: "add", op: "mutation.run" }
    });
    assert.deepEqual(parseClientFrame({ op: "mutation.run", id: 9, name: "add", ackAfterRefresh: 1 }), { id: 9, kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "mutation.run", id: 9, name: "add", args: {} }), { id: 9, kind: "invalid" });
});

test("action.run needs a name and array args", () => {
    assert.deepEqual(parseClientFrame({ op: "action.run", id: 1, name: "send", args: [] }), {
        kind: "message",
        message: { id: 1, name: "send", args: [], op: "action.run" }
    });
    assert.deepEqual(parseClientFrame({ op: "action.run", id: 1 }), { id: 1, kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "action.run", id: 1, name: "send", args: 1 }), { id: 1, kind: "invalid" });
});

test("optimistic.describe keeps args for views and drops them for mutations", () => {
    assert.deepEqual(parseClientFrame({ op: "optimistic.describe", id: 1, kind: "view", name: "list", args: [2] }), {
        kind: "message",
        message: { id: 1, name: "list", args: [2], kind: "view", op: "optimistic.describe" }
    });
    assert.deepEqual(parseClientFrame({ op: "optimistic.describe", id: 1, kind: "mutation", name: "add", args: "ignored" }), {
        kind: "message",
        message: { id: 1, name: "add", kind: "mutation", op: "optimistic.describe" }
    });
    assert.deepEqual(parseClientFrame({ op: "optimistic.describe", id: 1, kind: "view", name: "list", args: "bad" }), { id: 1, kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "optimistic.describe", id: 1, kind: "other", name: "list" }), { id: 1, kind: "invalid" });
    assert.deepEqual(parseClientFrame({ op: "optimistic.describe", id: 1, kind: "view" }), { id: 1, kind: "invalid" });
});
