// The repo's own browser client signs in against the real sign-in service through the whole redirect flow.
// The fake browser does what a real one does to the client's cross-origin fetches: it adds Origin, sends no cookie,
// and hides any response, error statuses included, that CORS does not grant to the page. The app's own session routes
// belong to the app runtime, so this file answers them with the verifier the runtime uses, through `services.signIn`.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { verifyIdentityTokenOutcome } from "../../dist/auth.js";
import { installBrowser } from "../client/browser.ts";
import { guardedFetch } from "../helpers/guard.ts";
import { APP_ORIGIN, PLATFORM, PLATFORM_HOST, claimsOf, platform, routeFetchTo, sessionCookie, startAccountsServer, tokenRequest, toResponse } from "./accounts-helpers.ts";
import { OWNER_PASSWORD, makeTempDir, passwordFile, runNook } from "./helpers.ts";

const page = installBrowser({ url: `${APP_ORIGIN}/notes`, auth: { authBaseUrl: PLATFORM } });
const server = await startAccountsServer();
after(() => server.stop());

const signInService = server.services.signIn;
const verifyOptions = (token: string) => ({ authBaseUrl: PLATFORM, providers: ["local"], origin: APP_ORIGIN, token });
const platformCalls: { path: string; status: number; body: string }[] = [];
const inFlight: Promise<unknown>[] = [];

async function appRoute(request: Request): Promise<Response> {
    const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const path = new URL(request.url).pathname;
    if (path === "/__nook/auth/sign-out" || (path === "/__nook/auth/session" && !token)) {
        return Response.json({ auth: null });
    }
    const outcome = await verifyIdentityTokenOutcome({ ...verifyOptions(token ?? ""), signInService });
    return outcome.status === "verified" ? Response.json({ auth: outcome.auth }) : Response.json({ error: "Sign in again." }, { status: 401 });
}

function browserFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(new URL(input instanceof Request ? input.url : String(input), page.location.href), init);
    const url = new URL(request.url);
    if (url.origin === APP_ORIGIN) return appRoute(request);
    if (url.origin !== PLATFORM) return guardedFetch(input, init);
    const task = (async () => {
        const headers: Record<string, string> = { origin: page.location.origin, "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" };
        request.headers.forEach((value, name) => { headers[name] = value; });
        const body = request.body ? await request.text() : undefined;
        const result = await platform(server.port, `${url.pathname}${url.search}`, { method: request.method, headers, body });
        platformCalls.push({ path: url.pathname, status: result.status, body: body ?? "" });
        if (result.headers["access-control-allow-origin"] !== page.location.origin || result.headers["access-control-allow-credentials"] !== undefined) {
            throw new TypeError("Failed to fetch");
        }
        return toResponse(result);
    })();
    inFlight.push(task.catch(() => undefined));
    return task;
}
globalThis.fetch = browserFetch;

/** Verifies like an app on this server (in process) and like `nook dev` elsewhere (over HTTP); both must agree. */
async function verifyBothWays(token: string) {
    const inProcess = await verifyIdentityTokenOutcome({ ...verifyOptions(token), signInService });
    globalThis.fetch = guardedFetch;
    const restore = routeFetchTo(server.port, PLATFORM_HOST);
    try {
        assert.deepEqual(await verifyIdentityTokenOutcome(verifyOptions(token)), inProcess);
        return inProcess;
    }
    finally {
        restore();
        globalThis.fetch = browserFetch;
    }
}

const unescapeHtml = (text: string) => text.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
let cookie = "";

/** The person's browser: follows the sign-in service's redirects, fills in the sign-in form when shown, and stops at the app. */
async function browse(start: string, password = OWNER_PASSWORD): Promise<string> {
    let location = start;
    for (let step = 0; step < 6; step += 1) {
        const url = new URL(location, PLATFORM);
        if (url.origin !== PLATFORM) return url.href;
        const result = await platform(server.port, `${url.pathname}${url.search}`, { headers: cookie ? { cookie } : {} });
        if (result.status === 303) {
            location = String(result.headers.location);
            continue;
        }
        assert.equal(result.status, 200, result.body);
        // A real browser posts this form with Origin set only because the page says Referrer-Policy: same-origin.
        assert.equal(result.headers["referrer-policy"], "same-origin");
        const target = unescapeHtml(/name="return" value="([^"]*)"/.exec(result.body)?.[1] ?? "");
        const posted = await platform(server.port, "/sign-in", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", origin: PLATFORM, "sec-fetch-site": "same-origin" },
            body: new URLSearchParams({ login: "robin", password, return: target }).toString()
        });
        assert.equal(posted.status, 303, posted.body);
        cookie = sessionCookie(posted);
        location = String(posted.headers.location);
    }
    throw new Error("Too many redirects.");
}

const auth = await import("../../dist/client/auth.js");
const { getAuth } = await import("../../dist/client/internal.js");
const stored = () => JSON.parse(page.window.localStorage.getItem("nook_identity") ?? "null") as { token: string; refresh: { refreshToken: string } } | null;

/** signIn() from the app page, the trip through the sign-in service, and the callback the client finishes. */
async function signInThroughClient(password = OWNER_PASSWORD): Promise<string> {
    page.location.setUrl(`${APP_ORIGIN}/notes`);
    const { url } = await auth.signIn({ returnTo: "/notes" });
    assert.equal(page.location.assigned.at(-1), url);
    assert.ok(url.startsWith(`${PLATFORM}/authorize?`));
    const callback = await browse(url, password);
    assert.ok(callback.startsWith(`${APP_ORIGIN}/auth/callback?code=`), callback);
    page.location.setUrl(callback);
    await auth.retryAuth();
    assert.equal(getAuth().error, undefined);
    assert.equal(getAuth().isSignedIn, true);
    return stored()!.token;
}

test("the client signs in through the redirect flow, and both verifiers accept the token", async () => {
    await auth.ensureAuthInitialized();
    assert.equal(getAuth().isSignedIn, false);
    const token = await signInThroughClient();
    assert.equal(getAuth().userId, `local:${server.owner.id}`);
    assert.equal(getAuth().provider, "local");
    assert.equal(page.location.replaced.at(-1), "/notes");
    assert.ok(platformCalls.some((call) => call.path === "/token" && call.status === 200 && call.body.includes("grant_type=authorization_code")));
    const verified = await verifyBothWays(token);
    assert.equal(verified.status, "verified");
    assert.equal(verified.status === "verified" && verified.auth.subject, `local:${server.owner.id}`);
    assert.deepEqual(verified.status === "verified" && verified.auth.identityAliases, [`local:${claimsOf(token).pairwise_sub}`]);
});

test("a refresh rotates the refresh token the client stores; replaying the old one ends the session and the client sees the rejection", async () => {
    const before = stored()!;
    assert.equal(await auth.refreshAccountToken(before.token), "refreshed");
    const after = stored()!;
    assert.notEqual(after.token, before.token);
    assert.notEqual(after.refresh.refreshToken, before.refresh.refreshToken);
    assert.equal((await verifyBothWays(after.token)).status, "verified");

    const replay = await tokenRequest(server.port, { grant_type: "refresh_token", refresh_token: before.refresh.refreshToken, client_id: `origin:${APP_ORIGIN}` }, APP_ORIGIN);
    assert.equal(replay.status, 400);
    assert.deepEqual(await verifyBothWays(after.token), { reason: "revocation-check-revoked", status: "invalid" });
    // The 400 reaches the client only because the error carries CORS too; unreadable, it would count as "unavailable".
    assert.equal(await auth.refreshAccountToken(after.token), "rejected");
});

test("after the client signs out, the token from that session is refused", async () => {
    // The browser session at the sign-in service is still there, so this sign-in needs no password.
    const token = await signInThroughClient("no password is asked for");
    assert.equal((await verifyBothWays(token)).status, "verified");
    await auth.signOut();
    await Promise.all(inFlight);
    assert.ok(platformCalls.some((call) => call.path === "/revoke" && call.status === 200));
    assert.equal(getAuth().isSignedIn, false);
    assert.deepEqual(await verifyBothWays(token), { reason: "revocation-check-revoked", status: "invalid" });
});

test("after an admin password reset, the token from that session is refused and the next sign-in asks for the new password", async () => {
    const token = await signInThroughClient("no password is asked for");
    const reset = await runNook(["admin", "account", "reset-password", "--login", "robin", "--password-file", passwordFile(makeTempDir(), "the reset password"), "--data-dir", server.dataDir]);
    assert.equal(reset.code, 0, reset.stderr);
    assert.deepEqual(await verifyBothWays(token), { reason: "revocation-check-revoked", status: "invalid" });
    const refresh = await tokenRequest(server.port, { grant_type: "refresh_token", refresh_token: stored()!.refresh.refreshToken, client_id: `origin:${APP_ORIGIN}` }, APP_ORIGIN);
    assert.equal(refresh.status, 400);
    const next = await signInThroughClient("the reset password");
    assert.equal((await verifyBothWays(next)).status, "verified");
});
