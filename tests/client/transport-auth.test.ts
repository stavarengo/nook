// The signed-in socket: subprotocol and first-frame auth, frames held until
// auth.result, token swaps over auth.refresh, and session recovery.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { ACCOUNT, ACCOUNT_AUTH, SIGN_IN, REFRESH_TOKEN, FakeWebSocket, accountToken, installBrowser, installFetch, json, settle, until } from "./browser.ts";

mock.timers.enable({ apis: ["setTimeout"] });
Math.random = () => 0;
const firstToken = accountToken({ jti: "first" });
const secondToken = accountToken({ jti: "second" });
installBrowser({
    url: "https://app.example/",
    auth: { authBaseUrl: SIGN_IN },
    localStorage: {
        nook_identity: JSON.stringify({
            expiresIn: 3600,
            receivedAt: Date.now(),
            refresh: { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN },
            requestPii: true,
            token: firstToken,
            userId: ACCOUNT.subject,
            version: 1
        })
    }
});
const { calls } = installFetch((call) => {
    if (call.url.href === `${SIGN_IN}/token`) {
        return json({ expires_in: 3600, id_token: secondToken, pairwise_sub: ACCOUNT.pairwiseSub, subject: ACCOUNT.subject });
    }
    if (call.url.href === "https://app.example/__nook/auth/session") return json({ auth: ACCOUNT_AUTH });
    return undefined;
});
const transport = await import("../../dist/client/transport.js");
const auth = await import("../../dist/client/auth.js");
const { getAuth } = await import("../../dist/client/internal.js");

const subscription = transport.querySubscription("todos");
let socket: FakeWebSocket;
const frames = (op: string) => socket.sent.filter((frame) => frame.op === op);
const outcome = (promise: Promise<unknown>) => promise.then((ok) => ({ ok }), (error: Error) => ({ error: error.message }));
async function nextSocket(): Promise<FakeWebSocket> {
    await settle();
    socket = FakeWebSocket.latest();
    socket.open();
    return socket;
}

test("a signed-in page starts from its stored token without asking the session route", () => {
    assert.equal(getAuth().userId, `${ACCOUNT.provider}:${ACCOUNT.subject}`);
    assert.equal(getAuth().isLoading, false);
    assert.deepEqual(calls, []);
});

test("the socket uses the nook.auth.v1 subprotocol and sends the token only as its first frame", async () => {
    transport.addQueryListener(subscription, () => undefined);
    await nextSocket();
    assert.equal(socket.url, "wss://app.example/__nook/ws");
    assert.equal(socket.protocols, "nook.auth.v1");
    assert.deepEqual(socket.sent, [{ op: "auth.connect", token: firstToken }]);
});

test("application frames wait for auth.result", async () => {
    const write = transport.request("mutation.run", { name: "add", args: ["Bread"] });
    await settle();
    assert.deepEqual(socket.ops(), ["auth.connect"]);
    socket.receive({ op: "auth.result", ok: true, auth: ACCOUNT_AUTH, authRefresh: 1 });
    await settle();
    assert.deepEqual(socket.ops(), ["auth.connect", "query.subscribe", "mutation.run"]);
    socket.receive({ op: "mutation.result", id: frames("mutation.run")[0].id, ok: true, result: "ok" });
    assert.equal(await write, "ok");
});

test("a refreshed account token reaches the open socket as auth.refresh, without a reconnect", async () => {
    const sockets = FakeWebSocket.instances.length;
    assert.equal(await auth.refreshAccountToken(firstToken), "refreshed");
    const [swap] = frames("auth.refresh");
    assert.deepEqual(swap, { id: swap.id, op: "auth.refresh", token: secondToken });
    socket.receive({ op: "auth.result", id: swap.id, ok: true, auth: ACCOUNT_AUTH });
    assert.equal(FakeWebSocket.instances.length, sockets);
});

test("a refused swap keeps the socket and retries with the current token after a backoff", () => {
    transport.refreshSocketToken(accountToken({ jti: "other" }));
    const refused = frames("auth.refresh").at(-1);
    socket.receive({ op: "error", id: refused?.id, ok: false, error: "Token refused." });
    const count = frames("auth.refresh").length;
    // reconnectDelayMs(1 failure + 2) with Math.random() = 0: 500 ms * 8 * 0.5.
    mock.timers.tick(1999);
    assert.equal(frames("auth.refresh").length, count);
    mock.timers.tick(1);
    const retry = frames("auth.refresh").at(-1);
    assert.deepEqual(retry, { id: retry?.id, op: "auth.refresh", token: secondToken });
    socket.receive({ op: "auth.result", id: retry?.id, ok: true, auth: ACCOUNT_AUTH });
});

test("a swap with no reply in 10 s counts the socket as dead and reconnects", async () => {
    const dead = socket;
    transport.refreshSocketToken(secondToken);
    mock.timers.tick(9_999);
    assert.equal(dead.closeCalls, 0);
    mock.timers.tick(1);
    assert.equal(dead.closeCalls, 1);
    await nextSocket();
    assert.notEqual(socket, dead);
    assert.deepEqual(socket.sent, [{ op: "auth.connect", token: secondToken }]);
});

test("a server that does not accept auth.refresh gets a new connection instead", async () => {
    socket.receive({ op: "auth.result", ok: true, auth: ACCOUNT_AUTH });
    const old = socket;
    transport.refreshSocketToken(secondToken);
    assert.deepEqual(frames("auth.refresh"), []);
    assert.equal(old.closeCalls, 1);
    await nextSocket();
    assert.notEqual(socket, old);
    socket.receive({ op: "auth.result", ok: true, auth: ACCOUNT_AUTH, authRefresh: 1 });
});

test("access.unavailable keeps the session: queued writes fail as not sent and sent ones fail with the server's message", async () => {
    const inFlight = [1, 2, 3, 4].map(() => outcome(transport.request("action.run", { name: "slow", args: [] })));
    const queued = outcome(transport.request("action.run", { name: "queued", args: [] }));
    socket.receive({ op: "error", ok: false, code: "access.unavailable", error: "Nook could not check the session just now." });
    assert.deepEqual(await queued, { error: "The Nook connection closed before this write was sent, so the server did not apply it. The client reconnects on its own. Read the current state, then send it again if it still applies." });
    for (const result of await Promise.all(inFlight)) assert.deepEqual(result, { error: "Nook could not check the session just now." });
    assert.equal(getAuth().isSignedIn, true);
    const before = calls.length;
    socket.serverClose(1008);
    await settle();
    assert.equal(calls.length, before, "a 1008 close after access.unavailable is not a session failure");
    mock.timers.tick(10_000);
    await nextSocket();
    socket.receive({ op: "auth.result", ok: true, auth: ACCOUNT_AUTH, authRefresh: 1 });
});

test("a 1008 close rechecks the session with the account token, then reconnects", async () => {
    const sockets = FakeWebSocket.instances.length;
    const write = outcome(transport.request("action.run", { name: "slow", args: [] }));
    socket.serverClose(1008);
    assert.deepEqual(await write, { error: "The Nook connection closed before this request finished, so its result is unknown: the server may have applied it. The client reconnects on its own, so read the current state before you send it again." });
    await until(() => FakeWebSocket.instances.length > sockets);
    const session = calls.filter((call) => call.url.pathname === "/__nook/auth/session").at(-1);
    assert.ok(session);
    assert.equal(session.method, "POST");
    assert.equal(session.headers.get("authorization"), `Bearer ${secondToken}`);
    assert.equal(FakeWebSocket.instances.length, sockets + 1);
    assert.equal(FakeWebSocket.latest().protocols, "nook.auth.v1");
    assert.equal(getAuth().isSignedIn, true);
});
