// Guest sessions: cookie format
// and scope, the stored hash, verification, the upgraded state, and the
// same-origin checks for cookie-authenticated requests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { AppReadTransaction, AppStore, StoredGuestSession } from "../../dist/database/store.js";
import {
    clearGuestSessionCookie,
    createGuestSession,
    guestSessionCookieName,
    isSameOriginGuestRequest,
    navigationCarriesGuestCookie,
    verifyGuestSession,
    verifyGuestSessionInTransaction
} from "../../dist/guest-session.js";
import * as authExports from "../../dist/auth.js";

const HTTP = { appId: "app_1", origin: "http://app.localhost:3000" };
const HTTPS = { appId: "app_1", origin: "https://app.example.com" };
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const nameSuffix = (appId: string, origin: string) => createHash("sha256").update(`${appId}\0${origin}`).digest("hex").slice(0, 24);
const credentialOf = (cookie: string) => cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf(";"));
const txWith = (session: StoredGuestSession | null): Pick<AppReadTransaction, "getGuestSession"> & { lookups: string[] } => {
    const lookups: string[] = [];
    return { lookups, getGuestSession: async (sessionId: string) => { lookups.push(sessionId); return session; } };
};

test("auth.js re-exports the guest-session API", () => {
    assert.equal(authExports.createGuestSession, createGuestSession);
    assert.equal(authExports.verifyGuestSession, verifyGuestSession);
    assert.equal(authExports.isSameOriginGuestRequest, isSameOriginGuestRequest);
});

test("cookie names are scoped to deploy and origin, with __Host- on HTTPS", () => {
    assert.equal(guestSessionCookieName(HTTP), `nook_guest_${nameSuffix("app_1", "http://app.localhost:3000")}`);
    assert.equal(guestSessionCookieName(HTTPS), `__Host-nook_guest_${nameSuffix("app_1", "https://app.example.com")}`);
    assert.equal(guestSessionCookieName({ ...HTTP, origin: "http://app.localhost:3000/some/path?q" }), guestSessionCookieName(HTTP));
    assert.notEqual(guestSessionCookieName({ ...HTTP, appId: "app_2" }), guestSessionCookieName(HTTP));
});

test("scope validation errors", () => {
    assert.throws(() => guestSessionCookieName({ appId: "", origin: HTTP.origin }), { message: "Guest sessions require an app id." });
    assert.throws(() => guestSessionCookieName({ appId: "app\0x", origin: HTTP.origin }), { message: "Guest sessions require an app id." });
    assert.throws(() => guestSessionCookieName({ appId: "app", origin: "ftp://app.localhost" }), { message: "Guest sessions require an HTTP or HTTPS origin." });
    assert.throws(() => guestSessionCookieName({ appId: "app", origin: "http://user:pw@app.localhost" }), { message: "Guest sessions require an HTTP or HTTPS origin." });
});

test("createGuestSession returns a guest identity, the record to store, and its cookie", () => {
    const { auth, cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    assert.match(auth.userId, /^guest:[A-Za-z0-9_-]{32}$/);
    assert.deepEqual(auth, { displayName: "Guest", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: auth.userId });
    const credential = credentialOf(cookie);
    const match = /^v1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(credential);
    assert.ok(match, credential);
    const expiresAt = new Date(NOW + THIRTY_DAYS_MS).toISOString();
    assert.deepEqual(session, {
        expiresAt,
        origin: "http://app.localhost:3000",
        sessionId: match[1],
        tokenHash: createHash("sha256").update(`nook-guest-session-v1\0app_1\0http://app.localhost:3000\0${credential}`).digest("hex"),
        userId: auth.userId
    });
    assert.equal(cookie, `${guestSessionCookieName(HTTP)}=${credential}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Expires=${new Date(expiresAt).toUTCString()}`);
    // The secret half of the credential never appears in the stored record.
    assert.equal(JSON.stringify(session).includes(match[2] ?? "missing"), false);
});

test("HTTPS cookies are Secure and need a root path", () => {
    const { cookie } = createGuestSession({ ...HTTPS, now: NOW });
    assert.ok(cookie.startsWith(`${guestSessionCookieName(HTTPS)}=v1.`));
    assert.ok(cookie.endsWith("; Secure"));
    assert.ok(cookie.includes("; Path=/;"));
    assert.throws(() => createGuestSession({ ...HTTPS, basePath: "/app" }), { message: "HTTPS guest sessions require a dedicated origin with a root cookie path." });
    assert.ok(createGuestSession({ ...HTTPS, basePath: "/" }).cookie.includes("; Path=/;"));
});

test("HTTP cookies can be scoped to an app base path", () => {
    assert.ok(createGuestSession({ ...HTTP, basePath: "/apps/notes/" }).cookie.includes("; Path=/apps/notes;"));
    assert.ok(createGuestSession({ ...HTTP, basePath: "" }).cookie.includes("; Path=/;"));
    for (const basePath of ["apps", "/a;b", "/a b", "/a?b", "/a\"b", "/a\\b"]) {
        assert.throws(() => createGuestSession({ ...HTTP, basePath }), { message: "Guest session cookie paths must be absolute URL paths." }, basePath);
    }
});

test("clearGuestSessionCookie expires the cookie", () => {
    assert.equal(clearGuestSessionCookie(HTTP), `${guestSessionCookieName(HTTP)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
    assert.equal(clearGuestSessionCookie(HTTPS), `${guestSessionCookieName(HTTPS)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure`);
});

test("a stored session verifies from its cookie", async () => {
    const { auth, cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    const tx = txWith(session);
    const verified = await verifyGuestSessionInTransaction({ ...HTTP, cookie: `other=1; ${cookie.split(";")[0]}; theme=dark`, now: NOW + 1000, tx });
    assert.deepEqual(verified, { auth, session, status: "verified" });
    assert.deepEqual(tx.lookups, [session.sessionId]);
});

test("cookies that are absent, oversized, duplicated or malformed never reach the store", async () => {
    const { cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    const name = guestSessionCookieName(HTTP);
    const pair = cookie.split(";")[0] ?? "";
    const tx = txWith(session);
    const verify = (value: string | undefined) => verifyGuestSessionInTransaction({ ...HTTP, cookie: value, now: NOW, tx });
    assert.deepEqual(await verify(undefined), { status: "missing" });
    assert.deepEqual(await verify(""), { status: "missing" });
    assert.deepEqual(await verify("theme=dark"), { status: "missing" });
    assert.deepEqual(await verify(`${pair}; x=${"a".repeat(32 * 1024)}`), { status: "invalid" });
    assert.deepEqual(await verify(`${pair}; ${pair}`), { status: "invalid" });
    assert.deepEqual(await verify(`${name}=v2.abc.def`), { status: "invalid" });
    assert.deepEqual(await verify(`${name}=`), { status: "invalid" });
    assert.deepEqual(tx.lookups, []);
});

test("a cookie whose stored record does not match is invalid", async () => {
    const { cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    const pair = cookie.split(";")[0] ?? "";
    const verify = (stored: StoredGuestSession | null, now = NOW) => verifyGuestSessionInTransaction({ ...HTTP, cookie: pair, now, tx: txWith(stored) });
    assert.deepEqual(await verify(null), { status: "invalid" });
    assert.deepEqual(await verify({ ...session, sessionId: "x".repeat(22) }), { status: "invalid" });
    assert.deepEqual(await verify({ ...session, origin: "http://other.localhost" }), { status: "invalid" });
    assert.deepEqual(await verify({ ...session, expiresAt: "not a date" }), { status: "invalid" });
    assert.deepEqual(await verify(session, Date.parse(session.expiresAt)), { status: "invalid" });
    assert.deepEqual(await verify({ ...session, tokenHash: "A".repeat(64) }), { status: "invalid" });
    assert.deepEqual(await verify({ ...session, tokenHash: "0".repeat(64) }), { status: "invalid" });
    // Same session id with a different secret.
    const forged = pair.replace(/\.[A-Za-z0-9_-]{43}$/, `.${"A".repeat(43)}`);
    assert.deepEqual(await verifyGuestSessionInTransaction({ ...HTTP, cookie: forged, now: NOW, tx: txWith(session) }), { status: "invalid" });
    // The same cookie presented for another app is not even recognised.
    assert.deepEqual(await verifyGuestSessionInTransaction({ ...HTTP, appId: "app_2", cookie: pair, now: NOW, tx: txWith(session) }), { status: "missing" });
});

test("an upgraded session is reported but never authorizes", async () => {
    const { cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    const upgraded = { ...session, upgradedTo: "local:usr_abcdefghijklmnop" };
    const result = await verifyGuestSessionInTransaction({ ...HTTP, cookie: cookie.split(";")[0], now: NOW, tx: txWith(upgraded) });
    assert.deepEqual(result, { session: upgraded, status: "upgraded" });
    assert.equal("auth" in result, false);
});

test("verifyGuestSession reads through the store only when a credential is present", async () => {
    const { auth, cookie, session } = createGuestSession({ ...HTTP, now: NOW });
    const reads: string[] = [];
    const store = {
        read: async <T>(appId: string, fn: (tx: AppReadTransaction) => Promise<T>) => {
            reads.push(appId);
            return fn(txWith(session) as unknown as AppReadTransaction);
        }
    } as unknown as AppStore;
    assert.deepEqual(await verifyGuestSession({ ...HTTP, cookie: "theme=dark", store }), { status: "missing" });
    assert.deepEqual(reads, []);
    assert.deepEqual(await verifyGuestSession({ ...HTTP, cookie: cookie.split(";")[0], now: NOW, store }), { auth, session, status: "verified" });
    assert.deepEqual(reads, ["app_1"]);
});

test("navigationCarriesGuestCookie accepts only same-site top-level document navigations", () => {
    const nav = (site: string | undefined, extra: Record<string, string> = {}) => ({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", ...(site ? { "sec-fetch-site": site } : {}), ...extra });
    for (const site of ["same-origin", "same-site", "none"]) {
        assert.equal(navigationCarriesGuestCookie(nav(site)), true, site);
        assert.equal(navigationCarriesGuestCookie(new Headers(nav(site))), true, `Headers ${site}`);
    }
    assert.equal(navigationCarriesGuestCookie(nav("cross-site")), false);
    assert.equal(navigationCarriesGuestCookie(nav(undefined)), false);
    assert.equal(navigationCarriesGuestCookie(nav("same-origin", { "sec-fetch-mode": "cors" })), false);
    assert.equal(navigationCarriesGuestCookie(nav("same-origin", { "sec-fetch-dest": "iframe" })), false);
    assert.equal(navigationCarriesGuestCookie({}), false);
    assert.equal(navigationCarriesGuestCookie({ ...nav("same-origin"), "sec-fetch-mode": ["navigate", "navigate"] } as never), false);
});

test("isSameOriginGuestRequest", () => {
    const check = (headers: Record<string, string | string[]> | Headers, origin = HTTP.origin) => isSameOriginGuestRequest({ headers: headers as never, origin });
    assert.equal(check({ origin: "http://app.localhost:3000" }), true);
    assert.equal(check({ origin: "http://app.localhost:3000", "sec-fetch-site": "same-origin" }), true);
    assert.equal(check(new Headers({ origin: "http://app.localhost:3000" })), true);
    assert.equal(check({ origin: "http://app.localhost:3000" }, "http://app.localhost:3000/base/"), true);
    assert.equal(check({ origin: "http://evil.localhost:3000" }), false);
    assert.equal(check({ origin: "http://app.localhost:3000", "sec-fetch-site": "same-site" }), false);
    assert.equal(check({ origin: "http://app.localhost:3000", "sec-fetch-site": "cross-site" }), false);
    assert.equal(check({ origin: ["http://app.localhost:3000", "http://app.localhost:3000"] }), false);
    assert.equal(check({ origin: "http://app.localhost:3000", "sec-fetch-site": ["same-origin", "same-origin"] }), false);
    // Without Origin, only Fetch Metadata can prove the request is same-origin.
    assert.equal(check({ "sec-fetch-site": "same-origin" }), true);
    assert.equal(check({ "sec-fetch-site": "none" }), false);
    assert.equal(check({}), false);
    assert.equal(check({ origin: "http://app.localhost:3000" }, "not a url"), false);
    assert.equal(check({ origin: "ftp://app.localhost" }, "ftp://app.localhost"), false);
});
