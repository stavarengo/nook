import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import type { WebSocket } from "ws";
import { WEBSOCKET_AUTH_MAX_BYTES, WEBSOCKET_AUTH_TIMEOUT_MS } from "../../dist/_core/index.js";
import { authenticateWebSocket } from "../../dist/websocket-auth.js";

class FakeSocket extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    terminations = 0;
    terminate() {
        this.terminations += 1;
        this.readyState = 3;
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

const tick = () => new Promise<void>((done) => setImmediate(done));
const frame = (value: unknown) => Buffer.from(JSON.stringify(value));
const connect = (token: unknown) => frame({ op: "auth.connect", token });

// Starts one handshake with mocked timers and records what the callbacks saw.
function start(context: TestContext, options: { headers?: Record<string, string>; verify?: () => Promise<string>; accept?: (value: string) => void } = {}) {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const ws = new FakeSocket();
    const req = { headers: { ...options.headers } } as unknown as IncomingMessage;
    const seen = { verified: 0, accepted: [] as string[], settled: false };
    const done = authenticateWebSocket(ws as unknown as WebSocket, req, async () => {
        seen.verified += 1;
        return options.verify ? options.verify() : String(req.headers["x-nook-token"]);
    }, (value) => {
        seen.accepted.push(value);
        options.accept?.(value);
    });
    void done.then(() => { seen.settled = true; });
    return { ws, req, seen, done };
}

test("a valid auth.connect frame is verified and accepted", async (context) => {
    const { ws, req, seen, done } = start(context);
    assert.equal(ws.listenerCount("message"), 1);
    ws.emit("message", connect("tok.en"), false);
    await done;
    assert.equal(req.headers["x-nook-token"], "tok.en");
    assert.equal(seen.verified, 1);
    assert.deepEqual(seen.accepted, ["tok.en"]);
    assert.equal(ws.listenerCount("message"), 0);
    context.mock.timers.tick(WEBSOCKET_AUTH_TIMEOUT_MS);
    assert.equal(ws.terminations, 0);
    assert.equal(ws.listenerCount("error"), 1);
    ws.emit("close");
    assert.equal(ws.listenerCount("error"), 0);
    assert.equal(ws.terminations, 0);
});

test("a frame of exactly WEBSOCKET_AUTH_MAX_BYTES is admitted", async (context) => {
    const { ws, seen, done } = start(context);
    const overhead = connect("").byteLength;
    const raw = connect("t".repeat(WEBSOCKET_AUTH_MAX_BYTES - overhead));
    assert.equal(raw.byteLength, WEBSOCKET_AUTH_MAX_BYTES);
    ws.emit("message", raw, false);
    await done;
    assert.equal(seen.accepted.length, 1);
    assert.equal(ws.terminations, 0);
});

test("the handshake times out after WEBSOCKET_AUTH_TIMEOUT_MS", async (context) => {
    const { ws, seen, done } = start(context);
    context.mock.timers.tick(WEBSOCKET_AUTH_TIMEOUT_MS - 1);
    assert.equal(ws.terminations, 0);
    context.mock.timers.tick(1);
    await done;
    assert.equal(ws.terminations, 1);
    assert.equal(seen.verified, 0);
    assert.equal(ws.listenerCount("message"), 0);
});

test("any frame that is not one well-formed auth.connect terminates without verifying", async (context) => {
    const rejected: [string, Buffer | Buffer[], boolean][] = [
        ["binary", connect("t"), true],
        ["too large", connect("t".repeat(WEBSOCKET_AUTH_MAX_BYTES)), false],
        ["fragments too large", [Buffer.alloc(9000, 0x20), Buffer.alloc(9000, 0x20)], false],
        ["invalid json", Buffer.from("{"), false],
        ["null", Buffer.from("null"), false],
        ["not an object", Buffer.from('"auth.connect"'), false],
        ["wrong op", frame({ op: "auth.get", token: "t" }), false],
        ["no token", frame({ op: "auth.connect" }), false],
        ["token not a string", connect(5), false],
        ["empty token", connect(""), false],
        ["token with space", connect("a b"), false],
        ["token with comma", connect("a,b"), false]
    ];
    for (const [label, raw, binary] of rejected) {
        await context.test(label, async (subtest) => {
            const { ws, seen, done } = start(subtest);
            ws.emit("message", raw, binary);
            await done;
            assert.equal(ws.terminations, 1);
            assert.equal(seen.verified, 0);
            assert.equal(ws.listenerCount("message"), 0);
        });
    }
});

test("a token sent on a request that already carries a credential header is refused", async (context) => {
    const credentialHeaders: Record<string, string>[] = [{ authorization: "Bearer x" }, { "x-nook-token": "earlier" }];
    for (const headers of credentialHeaders) {
        await context.test(Object.keys(headers)[0] ?? "", async (subtest) => {
            const { ws, req, seen, done } = start(subtest, { headers });
            ws.emit("message", connect("tok"), false);
            await done;
            assert.equal(ws.terminations, 1);
            assert.equal(seen.verified, 0);
            assert.notEqual(req.headers["x-nook-token"], "tok");
        });
    }
});

test("a second frame while verifying terminates and the promise waits for verify", async (context) => {
    const verification = deferred<string>();
    const { ws, seen, done } = start(context, { verify: () => verification.promise });
    ws.emit("message", connect("tok"), false);
    ws.emit("message", connect("tok"), false);
    assert.equal(ws.terminations, 1);
    await tick();
    assert.equal(seen.settled, false);
    verification.resolve("late");
    await done;
    assert.deepEqual(seen.accepted, []);
    assert.equal(ws.terminations, 1);
});

test("a failed verification terminates without accepting", async (context) => {
    const { ws, seen, done } = start(context, { verify: async () => { throw new Error("revoked"); } });
    ws.emit("message", connect("tok"), false);
    await done;
    assert.equal(ws.terminations, 1);
    assert.deepEqual(seen.accepted, []);
    assert.equal(ws.listenerCount("message"), 0);
});

test("an accept callback that throws terminates the socket", async (context) => {
    const { ws, seen, done } = start(context, { accept: () => { throw new Error("handler failed"); } });
    ws.emit("message", connect("tok"), false);
    await done;
    assert.deepEqual(seen.accepted, ["tok"]);
    assert.equal(ws.terminations, 1);
    assert.equal(ws.listenerCount("message"), 0);
});

test("a socket that closes or stops being open during verification is never accepted", async (context) => {
    await context.test("close event", async (subtest) => {
        const verification = deferred<string>();
        const { ws, seen, done } = start(subtest, { verify: () => verification.promise });
        ws.emit("message", connect("tok"), false);
        ws.emit("close");
        assert.equal(ws.terminations, 1);
        verification.resolve("tok");
        await done;
        assert.deepEqual(seen.accepted, []);
    });
    await context.test("closing state", async (subtest) => {
        const verification = deferred<string>();
        const { ws, seen, done } = start(subtest, { verify: () => verification.promise });
        ws.emit("message", connect("tok"), false);
        ws.readyState = 2;
        verification.resolve("tok");
        await done;
        assert.deepEqual(seen.accepted, []);
    });
});

test("a socket error terminates the handshake", async (context) => {
    const { ws, seen, done } = start(context);
    ws.emit("error", new Error("bad frame"));
    await done;
    assert.equal(ws.terminations, 1);
    assert.equal(seen.verified, 0);
});
