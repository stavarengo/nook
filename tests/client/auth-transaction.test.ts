// A sign-in transaction started against another sign-in address, such as the
// one the server named before its configuration changed, is discarded: its
// code is never sent anywhere, and a fresh sign-in starts at the current address.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SIGN_IN, GUEST_AUTH, installBrowser, installFetch, json } from "./browser.ts";

const STATE = "s".repeat(32);
const OLD_SIGN_IN = "https://old-sign-in.example.test";
const transaction = (authBaseUrl: string) => JSON.stringify({
    createdAt: Date.now(),
    guestUserId: "guest:alice",
    options: { authBaseUrl, callbackPath: "/auth/callback", clientId: "origin:https://app.example", redirectUri: "https://app.example/auth/callback", returnTo: "/todos" },
    requestPii: true,
    state: STATE,
    verifier: "v".repeat(64),
    version: 1
});
const page = installBrowser({
    url: `https://app.example/auth/callback?code=CODE123&state=${STATE}`,
    auth: { authBaseUrl: SIGN_IN },
    sessionStorage: { nook_sign_in_pkce: transaction(OLD_SIGN_IN) }
});
const { calls } = installFetch((call) => call.url.href === "https://app.example/__nook/auth/session" ? json({ auth: GUEST_AUTH }) : undefined);
console.error = () => undefined;
const auth = await import("../../dist/client/auth.js");
const { getAuth } = await import("../../dist/client/internal.js");

test("a transaction for another sign-in address is removed and its code is never exchanged", async () => {
    await auth.ensureAuthInitialized();
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), null);
    assert.equal(getAuth().error, "Missing sign-in verifier. Start sign-in again.");
    assert.equal(getAuth().isSignedIn, false);
    assert.deepEqual(calls.filter((call) => call.url.origin !== "https://app.example"), []);
    assert.deepEqual(page.window.history.entries.at(-1), { kind: "replace", url: "https://app.example/auth/callback" });
});

test("a transaction is also discarded when the page names no sign-in address", async () => {
    page.window.__NOOK_AUTH__ = {};
    page.window.sessionStorage.setItem("nook_sign_in_pkce", transaction(SIGN_IN));
    page.location.setUrl(`https://app.example/auth/callback?code=CODE456&state=${STATE}`);
    await auth.retryAuth();
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), null);
    assert.equal(getAuth().error, "Missing sign-in verifier. Start sign-in again.");
    assert.deepEqual(calls.filter((call) => call.url.origin !== "https://app.example"), []);
});

test("a callback requires both the profile choice and the guest id from the sign-in transaction", async () => {
    page.window.__NOOK_AUTH__ = { authBaseUrl: SIGN_IN };
    for (const field of ["requestPii", "guestUserId"]) {
        const saved = JSON.parse(transaction(SIGN_IN));
        delete saved[field];
        page.window.sessionStorage.setItem("nook_sign_in_pkce", JSON.stringify(saved));
        page.location.setUrl(`https://app.example/auth/callback?code=CODE456&state=${STATE}`);
        await auth.retryAuth();
        assert.equal(getAuth().error, "Missing sign-in verifier. Start sign-in again.", field);
        assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), null);
        assert.deepEqual(calls.filter((call) => call.url.origin === SIGN_IN), []);
    }
});

test("a new sign-in starts at the configured address", async () => {
    page.window.__NOOK_AUTH__ = { authBaseUrl: SIGN_IN };
    page.location.setUrl("https://app.example/todos");
    const { url } = await auth.signIn();
    assert.ok(url.startsWith(`${SIGN_IN}/authorize?`));
    const stored = JSON.parse(page.window.sessionStorage.getItem("nook_sign_in_pkce") ?? "null") as { options: { authBaseUrl: string } };
    assert.equal(stored.options.authBaseUrl, SIGN_IN);
});
