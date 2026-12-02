// Sign-in callback to signed-in account and back: code exchange, guest upgrade,
// the stored identity, refresh and revoke. The sign-in service and the app's session
// routes are local stand-ins (see SIGN_IN); nothing reaches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, ACCOUNT_AUTH, SIGN_IN, GUEST_AUTH, REFRESH_TOKEN, accountToken, installBrowser, installFetch, json, until, type FetchCall } from "./browser.ts";

const STATE = "s".repeat(32);
const VERIFIER = "v".repeat(64);
const PKCE = {
    createdAt: Date.now(),
    guestUserId: "guest:alice",
    options: { authBaseUrl: SIGN_IN, callbackPath: "/auth/callback", clientId: "origin:https://app.example", redirectUri: "https://app.example/auth/callback", returnTo: "/todos" },
    requestPii: true,
    state: STATE,
    verifier: VERIFIER,
    version: 1
};
const page = installBrowser({ url: `https://app.example/auth/callback?code=CODE123&state=${"x".repeat(32)}`, auth: { authBaseUrl: SIGN_IN }, sessionStorage: { nook_sign_in_pkce: JSON.stringify(PKCE) } });
const firstToken = accountToken({ jti: "first" });
const secondToken = accountToken({ jti: "second" });
let refreshStatus = 200;
// The refresh token the sign-in service hands back on a refresh, if it rotates them.
let rotatedRefreshToken: string | undefined;
const ROTATED = "rotated_aaaaaaaaaaaaaaaaaaaaaaa";
const ROTATED_AGAIN = "rotated_bbbbbbbbbbbbbbbbbbbbbbb";
const { calls } = installFetch((call) => {
    const form = Object.fromEntries(new URLSearchParams(call.body));
    if (call.url.href === `${SIGN_IN}/token` && form.grant_type === "authorization_code") {
        return json({ expires_in: 3600, id_token: firstToken, pairwise_sub: ACCOUNT.pairwiseSub, refresh_token: REFRESH_TOKEN, subject: ACCOUNT.subject });
    }
    if (call.url.href === `${SIGN_IN}/token` && form.grant_type === "refresh_token") {
        return refreshStatus === 200
            ? json({ expires_in: 3600, id_token: secondToken, pairwise_sub: ACCOUNT.pairwiseSub, subject: ACCOUNT.subject, ...(rotatedRefreshToken ? { refresh_token: rotatedRefreshToken } : {}) })
            : json({ error: "invalid_grant" }, { status: refreshStatus });
    }
    if (call.url.href === `${SIGN_IN}/revoke`) return new Response(null, { status: 200 });
    if (call.url.href === "https://app.example/__nook/auth/upgrade") return json({ auth: ACCOUNT_AUTH });
    if (call.url.href === "https://app.example/__nook/auth/session") return json({ auth: GUEST_AUTH });
    if (call.url.href === "https://app.example/__nook/auth/sign-out") return json({ auth: null });
    return undefined;
});
const errors: unknown[][] = [];
console.error = (...args: unknown[]) => { errors.push(args); };
const auth = await import("../../dist/client/auth.js");
const { getAuth } = await import("../../dist/client/internal.js");

const find = (predicate: (call: FetchCall) => boolean) => calls.filter(predicate);
const stored = () => JSON.parse(page.window.localStorage.getItem("nook_identity") ?? "null") as Record<string, unknown> | null;

test("a callback whose state does not match is refused, its parameters are dropped, and the real transaction is kept", async () => {
    await auth.ensureAuthInitialized();
    assert.equal(getAuth().error, "Sign-in state mismatch.");
    assert.equal(getAuth().isSignedIn, false);
    assert.deepEqual(page.window.history.entries.at(-1), { kind: "replace", url: "https://app.example/auth/callback" });
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), JSON.stringify(PKCE));
    assert.deepEqual(find((call) => call.url.origin === SIGN_IN), []);
});

test("the matching callback exchanges the code with the PKCE verifier", async () => {
    page.location.setUrl(`https://app.example/auth/callback?code=CODE123&state=${STATE}`);
    await auth.retryAuth();
    const [exchange] = find((call) => call.url.href === `${SIGN_IN}/token`);
    assert.ok(exchange);
    assert.equal(exchange.method, "POST");
    assert.equal(exchange.headers.get("content-type"), "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(exchange.body)), {
        client_id: "origin:https://app.example",
        code: "CODE123",
        code_verifier: VERIFIER,
        grant_type: "authorization_code",
        redirect_uri: "https://app.example/auth/callback"
    });
});

test("the new account token upgrades the guest session on the app's own origin", () => {
    const [upgrade] = find((call) => call.url.pathname === "/__nook/auth/upgrade");
    assert.ok(upgrade);
    assert.equal(upgrade.url.origin, "https://app.example");
    assert.equal(upgrade.method, "POST");
    assert.equal(upgrade.headers.get("authorization"), `Bearer ${firstToken}`);
    assert.equal(upgrade.headers.get("content-type"), "application/json");
    assert.equal(upgrade.init?.credentials, "same-origin");
    assert.deepEqual(JSON.parse(upgrade.body), { guestUserId: "guest:alice" });
});

test("the account token and refresh grant are stored in localStorage nook_identity, and the tab returns to its route", () => {
    const identity = stored();
    assert.ok(identity);
    assert.equal(typeof identity.receivedAt, "number");
    assert.deepEqual({ ...identity, receivedAt: 0 }, {
        expiresIn: 3600,
        receivedAt: 0,
        refresh: { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN },
        requestPii: true,
        token: firstToken,
        userId: ACCOUNT.subject,
        version: 1
    });
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), null);
    assert.equal(page.window.sessionStorage.getItem("nook_guest_upgrade"), null);
    assert.deepEqual(page.location.replaced, ["/todos"]);
    assert.deepEqual(auth.getIdentity(), { expired: false, token: firstToken, userId: ACCOUNT.subject });
    assert.equal(getAuth().userId, `${ACCOUNT.provider}:${ACCOUNT.subject}`);
    assert.equal(getAuth().isSignedIn, true);
});

const lastRefreshToken = () => Object.fromEntries(new URLSearchParams(find((call) => call.url.href === `${SIGN_IN}/token`).at(-1)?.body ?? "")).refresh_token;

test("a refresh asks the sign-in service with the stored refresh token and stores the new account token", async () => {
    assert.equal(await auth.refreshAccountToken(firstToken), "refreshed");
    const refresh = find((call) => call.url.href === `${SIGN_IN}/token`).at(-1);
    assert.ok(refresh);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(refresh.body)), {
        client_id: "origin:https://app.example",
        grant_type: "refresh_token",
        refresh_token: REFRESH_TOKEN
    });
    assert.equal(stored()?.token, secondToken);
    assert.deepEqual(stored()?.refresh, { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN });
    assert.equal(auth.getIdentity().token, secondToken);
    // The fresh token is not near expiry, so nothing asks again.
    assert.equal(auth.accountTokenNeedsRefresh(), false);
    assert.equal(await auth.refreshAccountTokenIfNeeded(), undefined);
});

test("a rotated refresh token replaces the stored one, the next refresh sends it, and the old one is never revoked", async () => {
    rotatedRefreshToken = ROTATED;
    assert.equal(await auth.refreshAccountToken(secondToken), "refreshed");
    assert.equal(lastRefreshToken(), REFRESH_TOKEN);
    assert.deepEqual(stored()?.refresh, { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: ROTATED });
    rotatedRefreshToken = ROTATED_AGAIN;
    assert.equal(await auth.refreshAccountToken(secondToken), "refreshed");
    assert.equal(lastRefreshToken(), ROTATED);
    assert.equal(stored()?.refresh && (stored()?.refresh as Record<string, unknown>).refreshToken, ROTATED_AGAIN);
    // A malformed rotated token keeps the stored one.
    rotatedRefreshToken = "short";
    assert.equal(await auth.refreshAccountToken(secondToken), "refreshed");
    assert.equal(lastRefreshToken(), ROTATED_AGAIN);
    assert.equal(stored()?.refresh && (stored()?.refresh as Record<string, unknown>).refreshToken, ROTATED_AGAIN);
    assert.deepEqual(find((call) => call.url.href === `${SIGN_IN}/revoke`), []);
    rotatedRefreshToken = undefined;
});

test("sign-out revokes the refresh token at the sign-in service, clears the stored identity and ends the app session", async () => {
    await auth.signOut();
    await until(() => find((call) => call.url.href === `${SIGN_IN}/revoke`).length > 0);
    const [revoke] = find((call) => call.url.href === `${SIGN_IN}/revoke`);
    assert.ok(revoke);
    assert.equal(revoke.method, "POST");
    assert.equal(revoke.init?.keepalive, true);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(revoke.body)), { client_id: "origin:https://app.example", token: ROTATED_AGAIN });
    assert.equal(page.window.localStorage.getItem("nook_identity"), null);
    const [signOut] = find((call) => call.url.pathname === "/__nook/auth/sign-out");
    assert.ok(signOut);
    assert.equal(signOut.headers.get("authorization"), null);
    assert.equal(getAuth().isSignedIn, false);
    assert.equal(getAuth().userId, null);
    assert.deepEqual(auth.getIdentity(), { userId: null });
});

test("a refresh token the sign-in service refuses is dropped, and the account token is kept", async () => {
    const token = accountToken({ jti: "third" });
    page.window.localStorage.setItem("nook_identity", JSON.stringify({
        expiresIn: 3600,
        receivedAt: Date.now(),
        refresh: { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN },
        requestPii: true,
        token,
        userId: ACCOUNT.subject,
        version: 1
    }));
    refreshStatus = 400;
    assert.equal(await auth.refreshAccountToken(token), "rejected");
    assert.equal(stored()?.token, token);
    assert.equal(stored()?.refresh, undefined);
    assert.equal(await auth.refreshAccountToken(token), "none");
});

const OTHER_SIGN_IN_GRANT = { authBaseUrl: "https://auth.example.test", clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN };

test("a refresh grant for another sign-in address, another app origin or a plain-http remote sign-in service is dropped unsent", async () => {
    const token = accountToken({ jti: "fourth" });
    for (const refresh of [
        OTHER_SIGN_IN_GRANT,
        { authBaseUrl: SIGN_IN, clientId: "origin:https://evil.example", refreshToken: REFRESH_TOKEN },
        { authBaseUrl: "http://auth.example", clientId: "origin:https://app.example", refreshToken: REFRESH_TOKEN },
        { authBaseUrl: SIGN_IN, clientId: "origin:https://app.example", refreshToken: "short" }
    ]) {
        page.window.localStorage.setItem("nook_identity", JSON.stringify({ expiresIn: 3600, receivedAt: Date.now(), refresh, requestPii: true, token, userId: ACCOUNT.subject, version: 1 }));
        const before = calls.length;
        assert.equal(await auth.refreshAccountToken(token), "none");
        assert.equal(calls.length, before);
        assert.equal(stored()?.refresh, undefined);
        assert.equal(stored()?.token, token);
    }
});

test("signing out with a grant for another sign-in address revokes nothing", async () => {
    page.window.localStorage.setItem("nook_identity", JSON.stringify({ expiresIn: 3600, receivedAt: Date.now(), refresh: OTHER_SIGN_IN_GRANT, requestPii: true, token: accountToken({ jti: "fifth" }), userId: ACCOUNT.subject, version: 1 }));
    const before = calls.length;
    await auth.signOut();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls.slice(before).map((call) => call.url.href), ["https://app.example/__nook/auth/sign-out"]);
    assert.equal(page.window.localStorage.getItem("nook_identity"), null);
});
