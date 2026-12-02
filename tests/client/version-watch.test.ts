// version-watch: reload the page when the app shell names a newer client bundle.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { dispatch, installBrowser, installFetch, type FakeBrowser } from "./browser.ts";

mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });

const shell = (hash: string) => `<!doctype html><title>Todos</title><script type="module" src="/client.js?v=${hash}"></script>`;
let served = shell("abc");
let status = 200;
let offline = false;
let page: FakeBrowser = installBrowser({ url: "https://app.example/todos", scriptSrc: "https://app.example/client.js?v=abc" });
const { calls } = installFetch((call) => {
    if (call.url.origin !== "https://app.example") return undefined;
    if (offline) throw new TypeError("fetch failed");
    return new Response(served, { status, headers: { "content-type": "text/html" } });
});
const { watchForNewVersion } = await import("../../dist/client/version-watch.js");

function freshPage(bundleUrl: string | undefined, basePath?: string): FakeBrowser {
    page = installBrowser({ url: "https://app.example/todos", basePath });
    calls.length = 0;
    watchForNewVersion(bundleUrl);
    return page;
}

async function focus(): Promise<void> {
    dispatch(page.window, "focus");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
}

test("at import it watches the bundle named by the page's client.js script tag", async () => {
    served = shell("def");
    await focus();
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url.href, "https://app.example/");
    assert.equal(call.method, "GET");
    assert.equal(call.headers.get("accept"), "text/html");
    assert.equal(call.init?.cache, "no-store");
    assert.equal(call.init?.credentials, "same-origin");
    assert.equal(page.location.reloads, 1);
});

test("the same bundle hash does not reload", async () => {
    served = shell("abc");
    const current = freshPage("https://app.example/client.js?v=abc");
    await focus();
    assert.equal(calls.length, 1);
    assert.equal(current.location.reloads, 0);
});

test("checks at most once per 10 s", async () => {
    served = shell("abc");
    freshPage("https://app.example/client.js?v=abc");
    await focus();
    await focus();
    assert.equal(calls.length, 1);
    mock.timers.tick(9_999);
    await focus();
    assert.equal(calls.length, 1);
    mock.timers.tick(1);
    await focus();
    assert.equal(calls.length, 2);
});

test("a hidden page sends nothing; becoming visible checks", async () => {
    served = shell("new");
    const current = freshPage("https://app.example/client.js?v=abc");
    current.document.visibilityState = "hidden";
    dispatch(current.document, "visibilitychange");
    await focus();
    assert.equal(calls.length, 0);
    current.document.visibilityState = "visible";
    dispatch(current.document, "visibilitychange");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(current.location.reloads, 1);
});

test("pageshow checks only for a page restored from the back/forward cache", async () => {
    served = shell("new");
    const current = freshPage("https://app.example/client.js?v=abc");
    dispatch(current.window, "pageshow", { persisted: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 0);
    dispatch(current.window, "pageshow", { persisted: true });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.equal(current.location.reloads, 1);
});

test("a bundle URL without a v hash, or no bundle URL, never checks", async () => {
    freshPage("https://app.example/client.js");
    await focus();
    freshPage(undefined);
    await focus();
    assert.equal(calls.length, 0);
});

test("fetches the shell under the base path", async () => {
    served = shell("abc");
    freshPage("https://app.example/app/client.js?v=abc", "/app/");
    await focus();
    assert.equal(calls[0]?.url.href, "https://app.example/app/");
});

test("compares the decoded shell hash with the loaded hash", async () => {
    served = shell("a%2Fb");
    const current = freshPage("https://app.example/client.js?v=a%2Fb");
    await focus();
    assert.equal(current.location.reloads, 0);
});

test("only a module script tag counts, not text that looks like a bundle path", async () => {
    served = '<!doctype html><title>/client.js?v=zzz</title><script src="/client.js?v=zzz"></script>';
    const current = freshPage("https://app.example/client.js?v=abc");
    await focus();
    assert.equal(calls.length, 1);
    assert.equal(current.location.reloads, 0);
});

test("an error response or a network failure does not reload, and a later focus tries again", async () => {
    served = shell("new");
    status = 503;
    const current = freshPage("https://app.example/client.js?v=abc");
    await focus();
    assert.equal(current.location.reloads, 0);
    status = 200;
    offline = true;
    mock.timers.tick(10_000);
    await focus();
    assert.equal(current.location.reloads, 0);
    offline = false;
    mock.timers.tick(10_000);
    await focus();
    assert.equal(calls.length, 3);
    assert.equal(current.location.reloads, 1);
});
