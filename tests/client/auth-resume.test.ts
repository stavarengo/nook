// Resuming an expired account session through the sign-in service. A page without a
// configured sign-in address must not resume, so nothing leaves the app origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, SIGN_IN, GUEST_AUTH, accountToken, installBrowser, installFetch, json, until } from "./browser.ts";

const expiredIdentity = () => JSON.stringify({
    expiresIn: 3600,
    receivedAt: Date.now() - 2 * 3600_000,
    requestPii: true,
    token: accountToken({ issuedAtMs: Date.now() - 2 * 3600_000 }),
    userId: ACCOUNT.subject,
    version: 1
});
const page = installBrowser({ url: "https://app.example/todos", auth: {}, localStorage: { nook_identity: expiredIdentity() } });
const { calls } = installFetch((call) => call.url.href === "https://app.example/__nook/auth/session" ? json({ auth: GUEST_AUTH }) : undefined);
const auth = await import("../../dist/client/auth.js");
const { getAuth } = await import("../../dist/client/internal.js");

test("without a configured sign-in address an expired session is not resumed", async () => {
    assert.equal(auth.getIdentity().expired, true);
    await auth.ensureAuthInitialized();
    assert.deepEqual(page.location.assigned, []);
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_resume_attempt"), null);
    assert.equal(getAuth().error, undefined);
    assert.equal(getAuth().isSignedIn, false);
    assert.deepEqual(calls.filter((call) => call.url.origin !== "https://app.example"), []);
});

test("with a configured sign-in address the same session is resumed there", async () => {
    page.window.__NOOK_AUTH__ = { authBaseUrl: SIGN_IN };
    page.window.localStorage.setItem("nook_identity", expiredIdentity());
    await auth.retryAuth();
    await until(() => page.location.assigned.length > 0);
    assert.ok(page.location.assigned[0]?.startsWith(`${SIGN_IN}/authorize?`));
});
