// Sign-in redirect: PKCE S256 values, the stored transaction, and the
// same-origin rules for returnTo, redirect_uri and the sign-in service URL. The sign-in service
// is never contacted here: `location.assign` is a recording fake.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { SIGN_IN, GUEST_AUTH, installBrowser } from "./browser.ts";

const page = installBrowser({ url: "https://app.example/todos?tab=open#top", auth: { session: { auth: GUEST_AUTH }, authBaseUrl: SIGN_IN } });
const { signIn } = await import("../../dist/client/auth.js");

type Transaction = { createdAt: number; guestUserId: string | null; options: Record<string, string>; requestPii: boolean; state: string; verifier: string; version: number };
const transaction = () => JSON.parse(page.window.sessionStorage.getItem("nook_sign_in_pkce") ?? "null") as Transaction;
const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

test("redirects to the sign-in service's /authorize with an S256 challenge of the stored verifier", async () => {
    const before = Date.now();
    const { bundle, url } = await signIn();
    assert.equal(page.location.assigned.at(-1), url);
    const target = new URL(url);
    assert.equal(`${target.origin}${target.pathname}`, `${SIGN_IN}/authorize`);
    const stored = transaction();
    const challenge = createHash("sha256").update(stored.verifier).digest("base64url");
    assert.deepEqual(params(url), {
        client_id: "origin:https://app.example",
        redirect_uri: "https://app.example/auth/callback",
        state: stored.state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        pii: "true"
    });
    assert.deepEqual(bundle, { challenge, state: stored.state, verifier: stored.verifier });
    assert.match(stored.verifier, /^[A-Za-z0-9._~-]{64}$/);
    assert.match(stored.state, /^[A-Za-z0-9._~-]{32}$/);
    assert.ok(stored.createdAt >= before && stored.createdAt <= Date.now());
    assert.deepEqual({ ...stored, createdAt: 0, state: "", verifier: "" }, {
        createdAt: 0,
        guestUserId: "guest:alice",
        options: {
            authBaseUrl: SIGN_IN,
            callbackPath: "/auth/callback",
            clientId: "origin:https://app.example",
            redirectUri: "https://app.example/auth/callback",
            returnTo: "/todos?tab=open#top"
        },
        requestPii: true,
        state: "",
        verifier: "",
        version: 1
    });
});

test("each sign-in gets a fresh verifier and state", async () => {
    const first = await signIn();
    const second = await signIn();
    assert.notEqual(first.bundle.verifier, second.bundle.verifier);
    assert.notEqual(first.bundle.state, second.bundle.state);
});

test("requestPii false asks for no profile", async () => {
    assert.equal(params((await signIn({ requestPii: false })).url).pii, "false");
    assert.equal(transaction().requestPii, false);
});

test("the sign-in service comes from the page config only, and sign-in fails without it", async () => {
    const assigned = page.location.assigned.length;
    page.window.__NOOK_AUTH__ = { session: { auth: GUEST_AUTH } };
    await assert.rejects(signIn(), { message: "Sign-in is not configured. Set NOOK_AUTH_BASE_URL on the server that serves this app." });
    assert.equal(page.location.assigned.length, assigned);
    page.window.__NOOK_AUTH__ = { session: { auth: GUEST_AUTH }, authBaseUrl: "http://localhost:5200" };
    assert.ok((await signIn()).url.startsWith("http://localhost:5200/authorize?"));
    page.window.__NOOK_AUTH__ = { session: { auth: GUEST_AUTH }, authBaseUrl: SIGN_IN };
});

test("returnTo keeps only same-origin routes", async () => {
    const returnTo = async (value: string) => {
        await signIn({ returnTo: value });
        return transaction().options.returnTo;
    };
    assert.equal(await returnTo("/settings?x=1#y"), "/settings?x=1#y");
    assert.equal(await returnTo("https://app.example/inbox"), "/inbox");
    assert.equal(await returnTo("https://evil.example/steal"), "/todos?tab=open#top");
    assert.equal(await returnTo("//evil.example/steal"), "/todos?tab=open#top");
    assert.equal(await returnTo("/auth/callback"), "/");
});

test("a same-origin redirect_uri sets the callback route", async () => {
    const { url } = await signIn({ redirectUri: "https://app.example/login/done?app=1" });
    assert.equal(params(url).redirect_uri, "https://app.example/login/done?app=1");
    assert.equal(transaction().options.callbackPath, "/login/done?app=1");
});

test("refuses redirect URIs and sign-in addresses that could leave the app origin", async () => {
    const assigned = page.location.assigned.length;
    const stored = page.window.sessionStorage.getItem("nook_sign_in_pkce");
    const refused = async (options: Parameters<typeof signIn>[0], message: string) => {
        await assert.rejects(signIn(options), { message });
    };
    const refusedSignIn = async (authBaseUrl: string) => {
        page.window.__NOOK_AUTH__ = { session: { auth: GUEST_AUTH }, authBaseUrl };
        try {
            await refused({}, SIGN_IN_URL_PROBLEM);
        }
        finally {
            page.window.__NOOK_AUTH__ = { session: { auth: GUEST_AUTH }, authBaseUrl: SIGN_IN };
        }
    };
    const ORIGIN = "Sign-in callback and return routes must stay on the current app origin.";
    const REDIRECT = "Sign-in redirect URI must be an absolute HTTP(S) URL without credentials or fragment.";
    const SIGN_IN_URL_PROBLEM = "Sign-in service URL must be an absolute HTTP(S) origin without credentials, path, query, or fragment.";
    await refused({ redirectUri: "https://evil.example/auth/callback" }, ORIGIN);
    await refused({ redirectUri: "https://app.example/auth/callback?state=forged" }, "Sign-in redirect URI must not use reserved OAuth query parameters.");
    await refused({ redirectUri: "https://app.example/auth/callback#done" }, REDIRECT);
    await refused({ redirectUri: "http://app.example/auth/callback" }, REDIRECT);
    await refused({ redirectUri: "https://user:secret@app.example/auth/callback" }, REDIRECT);
    await refusedSignIn("https://auth.example/v1");
    await refusedSignIn("http://auth.example");
    await refusedSignIn("https://user:secret@auth.example");
    await refusedSignIn("https://auth.example/?tenant=1");
    await refused({ clientId: "x".repeat(513) }, "Sign-in client ID is invalid.");
    assert.equal(page.location.assigned.length, assigned);
    assert.equal(page.window.sessionStorage.getItem("nook_sign_in_pkce"), stored);
});
