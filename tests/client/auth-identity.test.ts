// The stored account identity (localStorage nook_identity): what counts as
// valid, what is removed, and when a token counts as expired.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, accountToken, identityToken, installBrowser } from "./browser.ts";

const page = installBrowser({
    url: "https://app.example/",
    localStorage: {
        nook_identity: JSON.stringify({ version: 2, token: accountToken(), userId: ACCOUNT.subject })
    }
});
const { getIdentity } = await import("../../dist/client/auth.js");
const storage = page.window.localStorage;
const store = (value: Record<string, unknown>) => storage.setItem("nook_identity", JSON.stringify({ version: 1, receivedAt: Date.now(), requestPii: true, userId: ACCOUNT.subject, ...value }));

test("loading the client removes an identity of an unknown version", () => {
    assert.equal(storage.getItem("nook_identity"), null);
    assert.deepEqual(getIdentity(), { userId: null });
});

test("a valid identity returns its raw token and stable subject", () => {
    const token = accountToken();
    store({ token, userId: ACCOUNT.subject });
    assert.deepEqual(getIdentity(), { expired: false, token, userId: ACCOUNT.subject });
});

test("an identity whose stored user differs from the token's subject is removed", () => {
    store({ token: accountToken(), userId: "usr_bbbbbbbbbbbbbbbb" });
    assert.deepEqual(getIdentity(), { userId: null });
    assert.equal(storage.getItem("nook_identity"), null);
});

test("tokens without a version-2 account identity and a provider, or not a JWT, are removed", () => {
    for (const token of [
        identityToken({ identity_version: 1, nook_sub: ACCOUNT.subject, pairwise_sub: ACCOUNT.pairwiseSub, exp: Date.now() / 1000 + 60 }),
        identityToken({ identity_version: 2, nook_sub: "alice", pairwise_sub: ACCOUNT.pairwiseSub }),
        identityToken({ identity_version: 2, nook_sub: ACCOUNT.subject, pairwise_sub: ACCOUNT.pairwiseSub, exp: Date.now() / 1000 + 60 }),
        identityToken({ identity_version: 2, nook_provider: "guest", nook_sub: ACCOUNT.subject, pairwise_sub: ACCOUNT.pairwiseSub, exp: Date.now() / 1000 + 60 }),
        "not-a-token"
    ]) {
        store({ token });
        assert.deepEqual(getIdentity(), { userId: null });
        assert.equal(storage.getItem("nook_identity"), null);
    }
    storage.setItem("nook_identity", "{not json");
    assert.deepEqual(getIdentity(), { userId: null });
    assert.equal(storage.getItem("nook_identity"), null);
});

test("expiry runs on this device's clock: when it was stored plus the token's lifetime", () => {
    // A sign-in service clock an hour behind this device: by `exp` alone the token died 30 minutes ago.
    const signInNow = Date.now() - 60 * 60 * 1000;
    const token = accountToken({ issuedAtMs: signInNow, lifetimeS: 30 * 60 });
    store({ token, receivedAt: Date.now() });
    assert.deepEqual(getIdentity(), { expired: false, token, userId: ACCOUNT.subject });
    // Stored 31 minutes ago on this device: expired, and kept so a refresh can still use it.
    store({ token, receivedAt: Date.now() - 31 * 60 * 1000 });
    assert.deepEqual(getIdentity(), { expired: true, userId: null });
    assert.notEqual(storage.getItem("nook_identity"), null);
    for (const missing of ["receivedAt", "requestPii", "userId"]) {
        store({ token, [missing]: undefined });
        assert.deepEqual(getIdentity(), { userId: null });
    }
});
