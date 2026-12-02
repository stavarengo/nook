// storage: upload and delete over the app's /storage routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, accountToken, installBrowser, installFetch, json } from "./browser.ts";

const token = accountToken();
const page = installBrowser({
    url: "https://app.example/files",
    auth: {},
    localStorage: { nook_identity: JSON.stringify({ version: 1, receivedAt: Date.now(), token, userId: ACCOUNT.subject, requestPii: true }) }
});
type Reply = () => Response;
let reply: Reply = () => json({ contentType: "image/png", key: `public/${"a".repeat(32)}`, size: 4, url: "https://app.example/storage/public/aaa" });
const { calls } = installFetch((call) => (call.url.origin === "https://app.example" ? reply() : undefined));
const { storage } = await import("../../dist/client/storage.js");
const { stopAuthAfterConnectionFailure } = await import("../../dist/client/auth.js");
const KEY = `private/${"0123456789abcdef".repeat(2)}`;

test("upload posts the file to /storage with the account token and returns the stored object", async () => {
    const object = await storage.upload(new Blob(["\u0089PNG"], { type: "image/png" }));
    assert.deepEqual(object, { contentType: "image/png", key: `public/${"a".repeat(32)}`, size: 4, url: "https://app.example/storage/public/aaa" });
    const [call] = calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url.href, "https://app.example/storage");
    assert.equal(call.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(call.headers.get("content-type"), "image/png");
    assert.equal(call.init?.credentials, "same-origin");
    assert.equal(call.body, "\u0089PNG");
});

test("a public upload asks for public=true, under the app's base path", async () => {
    page.window.__NOOK_BASE_PATH__ = "/app/";
    await storage.upload(new Blob(["x"]), { public: true });
    const call = calls.at(-1);
    assert.equal(call?.url.href, "https://app.example/app/storage?public=true");
    assert.equal(call?.headers.get("content-type"), null);
    page.window.__NOOK_BASE_PATH__ = undefined;
});

test("a failed upload rejects with the server's code and message, or the status", async () => {
    reply = () => json({ error: { code: "storage.too_large", message: "The file is larger than 10 MB." } }, { status: 413 });
    await assert.rejects(storage.upload(new Blob(["x"])), { message: "The file is larger than 10 MB.", code: "storage.too_large", status: 413 });
    reply = () => new Response("<html>oops</html>", { status: 502 });
    await assert.rejects(storage.upload(new Blob(["x"])), { message: "Storage request failed (502).", code: "unavailable", status: 502 });
});

test("delete sends DELETE for a key storage.upload returned, and treats 404 as done", async () => {
    reply = () => new Response(null, { status: 204 });
    assert.equal(await storage.delete(KEY), undefined);
    const call = calls.at(-1);
    assert.equal(call?.method, "DELETE");
    assert.equal(call?.url.href, `https://app.example/storage/${KEY}`);
    assert.equal(call?.headers.get("authorization"), `Bearer ${token}`);
    reply = () => new Response(null, { status: 404 });
    assert.equal(await storage.delete(KEY), undefined);
    reply = () => json({ error: { code: "storage.forbidden", message: "Not yours." } }, { status: 403 });
    await assert.rejects(storage.delete(KEY), { message: "Not yours.", code: "storage.forbidden", status: 403 });
});

test("delete refuses anything that is not a storage key, without a request", async () => {
    const before = calls.length;
    for (const key of ["public/abc", `PUBLIC/${"a".repeat(32)}`, `private/${"A".repeat(32)}`, `private/${"a".repeat(32)}/x`, "../storage", 42]) {
        await assert.rejects(storage.delete(key as string), { message: "Invalid storage key. Use the key returned by storage.upload()." });
    }
    assert.equal(calls.length, before);
});

test("without access to the app, storage requests fail with the session error and send nothing", async () => {
    const before = calls.length;
    stopAuthAfterConnectionFailure("The app connection could not be opened. Retry to try again.");
    await assert.rejects(storage.upload(new Blob(["x"])), { message: "The app connection could not be opened. Retry to try again." });
    await assert.rejects(storage.delete(KEY), { message: "The app connection could not be opened. Retry to try again." });
    assert.equal(calls.length, before);
});
