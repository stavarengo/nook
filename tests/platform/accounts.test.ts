// The accounts module inside the real server: the sign-in service, its pages and the account routes of the control API, over HTTP.
import assert from "node:assert/strict";
import { sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, mock, test } from "node:test";
import { decodeIdentityClaims, verifyIdentityTokenOutcome } from "../../dist/auth.js";
import { accountsModule } from "../../dist/platform/accounts/index.js";
import { safeReturn } from "../../dist/platform/accounts/sign-in.js";
import { issueCredential } from "../../dist/platform/credentials.js";
import type { PlatformServices } from "../../dist/platform/module.js";
import { hashPassword } from "../../dist/platform/passwords.js";
import {
    APP_ORIGIN, MEMBER_PASSWORD, PLATFORM, PLATFORM_HOST, authorizeQuery, claimsOf, formPost, pkce, platform, routeFetchTo, sessionCookie, signInBrowser, signInToApp,
    startAccountsServer as start, tokenRequest, type AccountsServer, type TokenSet
} from "./accounts-helpers.ts";
import { OWNER_PASSWORD, makeTempDir, passwordFile, runNook } from "./helpers.ts";

function signToken(services: PlatformServices, claims: Record<string, unknown>): string {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "ES256", kid: services.secrets.signingKey.kid, typ: "JWT" })}.${encode(claims)}`;
    return `${input}.${sign("sha256", Buffer.from(input), { key: services.secrets.signingKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

function cspOf(headers: Record<string, unknown>): string {
    return String(headers["content-security-policy"]);
}

let server: AccountsServer;
let ownerCookie: string;
before(async () => {
    server = await start();
    ownerCookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
});
after(() => server.stop());

/** The session check's answer through `services.signIn` and through `POST /session/check`, which must agree. */
async function checkBothWays(token: string, origin = APP_ORIGIN): Promise<{ status: number; answer: unknown }> {
    const inProcess = await server.services.signIn.checkSession({ claims: decodeIdentityClaims(token) ?? {}, origin, token });
    const overHttp = await platform(server.port, "/session/check", { method: "POST", headers: { authorization: `Bearer ${token}`, origin } });
    assert.equal(overHttp.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(overHttp.body), inProcess);
    assert.equal(overHttp.status, inProcess.status === "active" ? 200 : 401);
    return { status: overHttp.status, answer: inProcess };
}

/** The verifier apps use, in process and over HTTP; both must reach the same verdict. */
async function verifyBothWays(token: string, origin = APP_ORIGIN) {
    const options = { authBaseUrl: PLATFORM, providers: ["local"], origin, token };
    const inProcess = await verifyIdentityTokenOutcome({ ...options, signInService: server.services.signIn });
    const restore = routeFetchTo(server.port, PLATFORM_HOST);
    try {
        const overHttp = await verifyIdentityTokenOutcome(options);
        assert.deepEqual(overHttp, inProcess);
        return inProcess;
    }
    finally {
        restore();
    }
}

describe("sign-in pages", () => {
    test("the sign-in page is plain HTML under a policy with no script, and its forms post with the page's origin", async () => {
        const result = await platform(server.port, "/sign-in");
        assert.equal(result.status, 200);
        assert.equal(result.headers["content-type"], "text/html; charset=utf-8");
        // The console's stylesheet, fonts and icon, loaded from the console's origin, and no script at all.
        assert.equal(cspOf(result.headers), `default-src 'none'; script-src 'none'; style-src ${PLATFORM}; font-src ${PLATFORM}; img-src ${PLATFORM}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; require-trusted-types-for 'script'`);
        assert.equal(result.headers["referrer-policy"], "same-origin");
        assert.equal(result.headers["x-frame-options"], "DENY");
        assert.doesNotMatch(result.body, /<script|<style/i);
        assert.match(result.body, new RegExp(`<link rel="stylesheet" href="${PLATFORM}/assets/console\\.[0-9a-f]{12}\\.css">`));
        assert.match(result.body, /<meta name="color-scheme" content="dark">/);
        assert.match(result.body, /<form method="post" action="\/sign-in">/);
    });

    test("a wrong password re-renders the form with the login escaped; the right one sets a __Host- session cookie", async () => {
        const wrong = await formPost(server.port, "/sign-in", { login: "<b>Robin</b>\"", password: "not the password at all", return: "" });
        assert.equal(wrong.status, 401);
        assert.match(wrong.body, /Wrong login or password\./);
        assert.ok(!wrong.body.includes("<b>"));
        assert.ok(wrong.body.includes("&#60;b&#62;robin&#60;/b&#62;&#34;"));
        assert.equal(wrong.headers["set-cookie"], undefined);
        assert.ok(!JSON.stringify(server.logs).includes("robin</b>"), "an unknown login stays out of the log");

        const right = await formPost(server.port, "/sign-in", { login: " Robin ", password: OWNER_PASSWORD, return: "/cli/approve?code=ABCD-EFGH" });
        assert.equal(right.status, 303);
        assert.equal(right.headers.location, "/cli/approve?code=ABCD-EFGH");
        assert.match(String(right.headers["set-cookie"]), /^__Host-nook_session=[A-Za-z0-9_-]{43}; Path=\/; Secure; SameSite=Lax; HttpOnly; Max-Age=2592000$/);
        const page = await platform(server.port, "/sign-in", { headers: { cookie: sessionCookie(right) } });
        assert.match(page.body, /You are signed in as <strong>robin<\/strong>/);
    });

    test("a return address that a browser could read as another host is dropped, by the sign-in form and by an already signed-in visit", async () => {
        const hostile = [
            "//evil.example.test/x", "/\\evil.example.test", "https://evil.example.test/", "javascript:alert(1)", "data:text/html,x",
            "/.//evil.example.test/phish", "/./\\evil.example.test", "/a/..//evil.example.test", "/../\\evil.example.test",
            "/%2e//evil.example.test", "/%2E%2E//evil.example.test", "/%2F/evil.example.test", "/%2f%2fevil.example.test", "/%5Cevil.example.test", "/.%2F%2Fevil.example.test",
            "/\t/evil.example.test", "/\n/evil.example.test", "/\r\n/evil.example.test", "\t//evil.example.test", "\n/evil.example.test", " //evil.example.test",
            "//user:pass@evil.example.test/", "/\\user:pass@evil.example.test", `${PLATFORM}@evil.example.test/`, "https://robin:secret@nook.example.test/",
            `/${"a".repeat(5000)}`
        ];
        for (const target of hostile) {
            assert.equal(safeReturn(target, PLATFORM), null, JSON.stringify(target));
        }
        const benign = ["/", "/apps", "/cli/approve?code=ABCD-EFGH", `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge: "x".repeat(43), state: "s".repeat(256) })}`, "/a/./b/../c"];
        for (const target of benign) {
            assert.ok(safeReturn(target, PLATFORM)?.startsWith("/"), JSON.stringify(target));
        }
        assert.equal(safeReturn("/a/./b/../c", PLATFORM), "/a/c");
        for (const target of hostile) {
            const posted = await formPost(server.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD, return: target });
            assert.equal(posted.headers.location, "/sign-in", JSON.stringify(target));
            const visited = await platform(server.port, `/sign-in?${new URLSearchParams({ return: target })}`, { headers: { cookie: ownerCookie } });
            assert.equal(visited.status, 200, JSON.stringify(target));
            assert.equal(visited.headers.location, undefined, JSON.stringify(target));
        }
    });

    test("sign-out ends the browser session", async () => {
        const cookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
        const out = await formPost(server.port, "/sign-out", {}, { cookie });
        assert.equal(out.status, 303);
        assert.match(String(out.headers["set-cookie"]), /^__Host-nook_session=; .*Max-Age=0$/);
        const page = await platform(server.port, "/sign-in", { headers: { cookie } });
        assert.match(page.body, /<h1>Sign in to Nook<\/h1>/);
    });

    test("a cookie-authenticated post that does not come from the page's own origin is refused", async () => {
        const cookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
        const foreign = [
            { origin: APP_ORIGIN, site: "same-site" },
            { origin: PLATFORM, site: "same-site" },
            { origin: "null", site: "same-origin" },
            { origin: APP_ORIGIN, site: "same-origin" }
        ];
        for (const sender of foreign) {
            for (const [path, fields] of [["/sign-in", { login: "robin", password: OWNER_PASSWORD }], ["/sign-out", {}], ["/cli/approve", { code: "ABCD-EFGH" }]] as const) {
                const result = await formPost(server.port, path, fields, { cookie, ...sender });
                assert.equal(result.status, 403, `${path} from ${JSON.stringify(sender)}`);
                assert.equal(result.headers["set-cookie"], undefined);
            }
        }
        const missingOrigin = await platform(server.port, "/sign-out", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } });
        assert.equal(missingOrigin.status, 403);
        assert.match((await platform(server.port, "/sign-in", { headers: { cookie } })).body, /You are signed in as/);
    });

    test("password sign-in is rate-limited per login, and a success resets the count", async () => {
        const fresh = await start();
        try {
            for (let attempt = 0; attempt < 10; attempt += 1) {
                assert.equal((await formPost(fresh.port, "/sign-in", { login: "kim", password: "wrong password!!" })).status, 401);
            }
            const limited = await formPost(fresh.port, "/sign-in", { login: "KIM", password: MEMBER_PASSWORD });
            assert.equal(limited.status, 429);
            assert.equal(limited.headers["retry-after"], "900");
            assert.match(limited.body, /Too many attempts\. Try again in 15 minutes\./);
            assert.equal(limited.headers["set-cookie"], undefined);
            assert.equal((await formPost(fresh.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD })).status, 303);
            for (let attempt = 0; attempt < 9; attempt += 1) {
                await formPost(fresh.port, "/sign-in", { login: "robin", password: "wrong password!!" });
            }
            assert.equal((await formPost(fresh.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD })).status, 303);
            assert.equal((await formPost(fresh.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD })).status, 303);
        }
        finally {
            await fresh.stop();
        }
    });

    test("behind a trusted proxy, sign-in limits follow the client's address, so failures from one address do not lock the owner out", async () => {
        const fresh = await start({ NOOK_TRUSTED_PROXY: "true" });
        try {
            const signIn = (forwardedFor: string, login: string, password: string) => formPost(fresh.port, "/sign-in", { login, password }, { forwardedFor });
            for (let attempt = 0; attempt < 10; attempt += 1) {
                assert.equal((await signIn("203.0.113.9", "robin", "wrong password!!")).status, 401);
            }
            assert.equal((await signIn("203.0.113.9", "robin", OWNER_PASSWORD)).status, 429);
            // The client writes every entry before the one the proxy adds last, so only that one names it.
            assert.equal((await signIn("198.51.100.7, 203.0.113.9", "robin", OWNER_PASSWORD)).status, 429);
            assert.equal((await signIn("203.0.113.9, 198.51.100.7", "robin", OWNER_PASSWORD)).status, 303);
            assert.ok(fresh.logs.some((line) => line.msg === "request" && line.client === "198.51.100.7"));
            // A hundred attempts from anywhere once stopped every sign-in for 15 minutes.
            for (let attempt = 0; attempt < 89; attempt += 1) {
                await signIn("203.0.113.9", "robin", "wrong password!!");
            }
            assert.equal((await signIn("192.0.2.1", "robin", OWNER_PASSWORD)).status, 303);
            // One address gets a hundred attempts per window, whatever logins it tries.
            assert.equal((await signIn("203.0.113.9", "kim", MEMBER_PASSWORD)).status, 429);
        }
        finally {
            await fresh.stop();
        }
    });

    test("without NOOK_TRUSTED_PROXY, X-Forwarded-For is ignored, so changing it does not escape the limit", async () => {
        for (let attempt = 0; attempt < 10; attempt += 1) {
            await formPost(server.port, "/sign-in", { login: "nobody", password: "wrong password!!" }, { forwardedFor: `192.0.2.${attempt}` });
        }
        assert.equal((await formPost(server.port, "/sign-in", { login: "nobody", password: "wrong password!!" }, { forwardedFor: "192.0.2.99" })).status, 429);
        assert.ok(server.logs.some((line) => line.msg === "request" && line.client === "127.0.0.1"));
        assert.ok(!server.logs.some((line) => line.msg === "request" && String(line.client).startsWith("192.0.2.")));
    });
});

describe("/authorize", () => {
    test("without a browser session it sends the person to the sign-in page, which allows the post to redirect to the app", async () => {
        const { challenge } = pkce();
        const query = authorizeQuery({ origin: APP_ORIGIN, challenge });
        const first = await platform(server.port, `/authorize?${query}`);
        assert.equal(first.status, 303);
        const signInUrl = new URL(String(first.headers.location), PLATFORM);
        assert.equal(signInUrl.pathname, "/sign-in");
        assert.equal(signInUrl.searchParams.get("return"), `/authorize?${query}`);
        const form = await platform(server.port, `${signInUrl.pathname}${signInUrl.search}`);
        assert.match(cspOf(form.headers), new RegExp(`form-action 'self' ${APP_ORIGIN};`));
        assert.match(form.body, /to continue to <strong>https:\/\/notes-nook\.example\.test<\/strong>/);

        const posted = await formPost(server.port, "/sign-in", { login: "robin", password: OWNER_PASSWORD, return: String(signInUrl.searchParams.get("return")) });
        assert.equal(posted.headers.location, `/authorize?${query}`);
        const authorized = await platform(server.port, String(posted.headers.location), { headers: { cookie: sessionCookie(posted) } });
        assert.equal(authorized.status, 303);
        const callback = new URL(String(authorized.headers.location));
        assert.equal(`${callback.origin}${callback.pathname}`, `${APP_ORIGIN}/auth/callback`);
        assert.match(String(callback.searchParams.get("code")), /^[A-Za-z0-9_-]{43}$/);
        assert.equal(callback.searchParams.get("state"), "s".repeat(32));
    });

    test("refuses a redirect address that is not an active registered app, and a client id that does not match it", async () => {
        const { challenge } = pkce();
        const store = server.services.platform;
        const archived = store.createApp({ ownerId: server.owner.id, slug: "old", name: "Old" });
        store.updateApp(archived.id, { status: "archived" });
        store.createApp({ ownerId: server.owner.id, slug: "other", name: "Other" });
        const cases: Record<string, { origin?: string; redirectUri: string; clientId?: string }> = {
            "unregistered app": { redirectUri: "https://ghost-nook.example.test/auth/callback" },
            "archived app": { redirectUri: "https://old-nook.example.test/auth/callback" },
            "plain http app origin": { redirectUri: "http://notes-nook.example.test/auth/callback" },
            "app origin with a port": { redirectUri: "https://notes-nook.example.test:8443/auth/callback" },
            "the platform itself": { redirectUri: `${PLATFORM}/auth/callback` },
            "another site": { redirectUri: "https://evil.example.test/auth/callback" },
            "a fragment": { redirectUri: `${APP_ORIGIN}/auth/callback#x` },
            "credentials in the address": { redirectUri: "https://user@notes-nook.example.test/auth/callback" },
            "client id of another app": { redirectUri: `${APP_ORIGIN}/auth/callback`, clientId: "origin:https://other-nook.example.test" },
            "client id with a path": { redirectUri: `${APP_ORIGIN}/auth/callback`, clientId: `origin:${APP_ORIGIN}/` },
            "loopback client id for an app address": { redirectUri: `${APP_ORIGIN}/auth/callback`, clientId: "origin:http://localhost:5173" },
            "app client id for a loopback address": { redirectUri: "http://localhost:5173/auth/callback", clientId: `origin:${APP_ORIGIN}` },
            "no client id": { redirectUri: `${APP_ORIGIN}/auth/callback`, clientId: "" }
        };
        for (const [name, { redirectUri, clientId }] of Object.entries(cases)) {
            const origin = URL.parse(redirectUri)?.origin ?? APP_ORIGIN;
            const result = await platform(server.port, `/authorize?${authorizeQuery({ origin, challenge, redirectUri, clientId: clientId ?? `origin:${origin}` })}`, { headers: { cookie: ownerCookie } });
            assert.equal(result.status, 400, name);
            assert.equal(result.headers.location, undefined, name);
            assert.match(result.body, /not allowed to sign people in/, name);
        }
        const other = await platform(server.port, `/authorize?${authorizeQuery({ origin: "https://other-nook.example.test", challenge })}`, { headers: { cookie: ownerCookie } });
        assert.ok(String(other.headers.location).startsWith("https://other-nook.example.test/auth/callback?code="));
    });

    test("loopback clients sign people in only when NOOK_ALLOW_LOOPBACK_CLIENTS is on", async () => {
        const { challenge } = pkce();
        const local = "http://localhost:5173";
        const preflight = (port: number) => platform(port, "/token", { method: "OPTIONS", headers: { origin: local, "access-control-request-method": "POST" } });
        const refused = await platform(server.port, `/authorize?${authorizeQuery({ origin: local, challenge })}`, { headers: { cookie: ownerCookie } });
        assert.equal(refused.status, 400);
        assert.equal((await preflight(server.port)).headers["access-control-allow-origin"], undefined);
        assert.equal((await tokenRequest(server.port, { grant_type: "authorization_code", code: "x", code_verifier: "x", client_id: `origin:${local}`, redirect_uri: `${local}/auth/callback` }, local)).status, 401);

        const open = await start({ NOOK_ALLOW_LOOPBACK_CLIENTS: "true" });
        try {
            const cookie = await signInBrowser(open.port, "robin", OWNER_PASSWORD);
            for (const origin of [local, "http://127.0.0.1:8787", "https://localhost", "http://[::1]:3000"]) {
                const result = await platform(open.port, `/authorize?${authorizeQuery({ origin, challenge })}`, { headers: { cookie } });
                assert.equal(result.status, 303, origin);
                assert.ok(String(result.headers.location).startsWith(`${origin}/auth/callback?code=`), origin);
            }
            assert.equal(claimsOf((await signInToApp(open.port, cookie, local)).id_token).aud, `origin:${local}`);
            assert.equal((await preflight(open.port)).headers["access-control-allow-origin"], local);
        }
        finally {
            await open.stop();
        }
    });

    test("an app's alias hostname signs people in, exchanges codes and gets CORS on its own origin", async () => {
        const aliasOrigin = "https://jot-nook.example.test";
        assert.equal(server.services.platform.addAppAlias(server.app.id, "jot"), true);
        const tokens = await signInToApp(server.port, ownerCookie, aliasOrigin);
        assert.equal(claimsOf(tokens.id_token).aud, `origin:${aliasOrigin}`);
        const keys = await platform(server.port, "/.well-known/jwks.json", { headers: { origin: aliasOrigin } });
        assert.equal(keys.headers["access-control-allow-origin"], aliasOrigin);
    });

    test("a bad PKCE or state parameter goes back to the app as an error, with the state", async () => {
        const { challenge } = pkce();
        for (const query of [
            authorizeQuery({ origin: APP_ORIGIN, challenge: "short" }),
            authorizeQuery({ origin: APP_ORIGIN, challenge }).replace("code_challenge_method=S256", "code_challenge_method=plain")
        ]) {
            const result = await platform(server.port, `/authorize?${query}`, { headers: { cookie: ownerCookie } });
            assert.equal(result.headers.location, `${APP_ORIGIN}/auth/callback?error=invalid_request&state=${"s".repeat(32)}`);
        }
        const stateless = await platform(server.port, `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge, state: "" })}`, { headers: { cookie: ownerCookie } });
        assert.equal(stateless.headers.location, `${APP_ORIGIN}/auth/callback?error=invalid_request`);
    });
});

describe("/token, /revoke and the session check", () => {
    test("the code exchange returns an identity token in the shape the verifier accepts, with CORS for the app and no credentials", async () => {
        const tokens = await signInToApp(server.port, ownerCookie);
        assert.equal(tokens.token_type, "Bearer");
        assert.equal(tokens.expires_in, 3600);
        assert.match(tokens.refresh_token, /^[A-Za-z0-9_-]{20,256}$/);
        assert.equal(tokens.subject, server.owner.id);
        const claims = claimsOf(tokens.id_token);
        assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "iat", "identity_version", "iss", "jti", "name", "nook_provider", "nook_sub", "pairwise_sub", "sid", "sub"]);
        assert.equal(claims.iss, PLATFORM);
        assert.equal(claims.aud, `origin:${APP_ORIGIN}`);
        assert.equal(claims.nook_provider, "local");
        assert.equal(claims.nook_sub, server.owner.id);
        assert.equal(claims.identity_version, 2);
        assert.equal(claims.pairwise_sub, tokens.pairwise_sub);
        assert.match(String(claims.pairwise_sub), /^ps_[A-Za-z0-9_-]{43}$/);
        assert.match(String(claims.sid), /^ses_/);
        assert.equal(claims.name, "robin");
        assert.equal(Number(claims.exp) - Number(claims.iat), 3600);

        const { challenge, verifier } = pkce();
        const authorized = await platform(server.port, `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge })}`, { headers: { cookie: ownerCookie } });
        const code = String(new URL(String(authorized.headers.location)).searchParams.get("code"));
        const exchange = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: `origin:${APP_ORIGIN}`, redirect_uri: `${APP_ORIGIN}/auth/callback` };
        const wrongVerifier = await tokenRequest(server.port, { ...exchange, code_verifier: pkce().verifier }, APP_ORIGIN);
        assert.equal(wrongVerifier.status, 400);
        assert.deepEqual(JSON.parse(wrongVerifier.body).error, "invalid_grant");
        assert.equal(wrongVerifier.headers["access-control-allow-origin"], APP_ORIGIN);
        // The failed attempt used the code up.
        assert.equal((await tokenRequest(server.port, exchange, APP_ORIGIN)).status, 400);

        const result = await tokenRequest(server.port, { grant_type: "authorization_code", code: "nothing", code_verifier: verifier, client_id: `origin:${APP_ORIGIN}`, redirect_uri: `${APP_ORIGIN}/auth/callback` }, APP_ORIGIN);
        assert.equal(result.headers["access-control-allow-origin"], APP_ORIGIN);
        assert.equal(result.headers["access-control-allow-credentials"], undefined);
        assert.equal(result.headers.vary, "origin");
    });

    test("a code is bound to its redirect address, client and calling origin", async () => {
        const attempt = async (change: Record<string, string>, origin: string | undefined) => {
            const { challenge, verifier } = pkce();
            const authorized = await platform(server.port, `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge })}`, { headers: { cookie: ownerCookie } });
            const code = String(new URL(String(authorized.headers.location)).searchParams.get("code"));
            return tokenRequest(server.port, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: `origin:${APP_ORIGIN}`, redirect_uri: `${APP_ORIGIN}/auth/callback`, ...change }, origin);
        };
        assert.equal((await attempt({ redirect_uri: `${APP_ORIGIN}/elsewhere` }, APP_ORIGIN)).status, 400);
        assert.equal((await attempt({ client_id: "origin:http://localhost:5173" }, undefined)).status, 401);
        const foreign = await attempt({}, "https://evil.example.test");
        assert.equal(foreign.status, 401);
        assert.equal(foreign.headers["access-control-allow-origin"], undefined);
        assert.equal((await attempt({}, undefined)).status, 200);
        assert.equal((await tokenRequest(server.port, { grant_type: "password", client_id: `origin:${APP_ORIGIN}` }, APP_ORIGIN)).status, 400);
    });

    test("the per-origin subject differs between apps and stays the same for one app; a member signs in to apps", async () => {
        const memberCookie = await signInBrowser(server.port, "kim", MEMBER_PASSWORD);
        const first = await signInToApp(server.port, memberCookie);
        const again = await signInToApp(server.port, memberCookie);
        const pairs = server.services.platform.createApp({ ownerId: server.owner.id, slug: "pairs", name: "Pairs" });
        const elsewhere = await signInToApp(server.port, memberCookie, server.services.config.appUrlTemplate.originFor(pairs.slug));
        assert.equal(first.pairwise_sub, again.pairwise_sub);
        assert.notEqual(first.pairwise_sub, elsewhere.pairwise_sub);
        assert.equal(claimsOf(elsewhere.id_token).nook_sub, server.member.id);
        assert.equal(claimsOf(first.id_token).email, "kim@example.test");
        assert.equal(claimsOf(first.id_token).email_verified, true);
        const private_ = await signInToApp(server.port, memberCookie, APP_ORIGIN, "false");
        assert.equal(claimsOf(private_.id_token).email, undefined);
        assert.equal(claimsOf(private_.id_token).name, undefined);
        const verified = await verifyBothWays(first.id_token);
        assert.equal(verified.status, "verified");
        assert.equal(verified.status === "verified" && verified.auth.userId, `local:${server.member.id}`);
    });

    test("services.signIn and POST /session/check give the same answer for every kind of token", async () => {
        const tokens = await signInToApp(server.port, ownerCookie);
        const claims = claimsOf(tokens.id_token);
        const services = server.services;
        assert.deepEqual(await checkBothWays(tokens.id_token), { status: 200, answer: { status: "active", subject: `local:${server.owner.id}`, aliases: [`local:${tokens.pairwise_sub}`] } });
        const now = Math.floor(Date.now() / 1000);
        const denied = (reason: string) => ({ status: 401, answer: { status: "login_required", reason } });
        assert.deepEqual(await checkBothWays(signToken(services, { ...claims, iat: now - 7200, exp: now - 3600 })), denied("expired"));
        assert.deepEqual(await checkBothWays(tokens.id_token, "https://other-nook.example.test"), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(signToken(services, { ...claims, sid: "ses_unknown" })), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(signToken(services, { ...claims, nook_sub: server.member.id })), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(signToken(services, { ...claims, nook_provider: "other" })), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(signToken(services, { ...claims, iss: "https://elsewhere.example.test" })), denied("invalid_token"));
        const [header, body] = tokens.id_token.split(".");
        const forged = `${header}.${Buffer.from(JSON.stringify({ ...claims, nook_sub: server.member.id })).toString("base64url")}.${tokens.id_token.split(".")[2]}`;
        assert.deepEqual(await checkBothWays(forged), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(`${header}.${body}`), denied("invalid_token"));
        assert.deepEqual(await checkBothWays(`${header}.${body}.AAAA`), denied("invalid_token"));
        assert.deepEqual(await checkBothWays("garbage"), denied("invalid_token"));
        const noOrigin = await platform(server.port, "/session/check", { method: "POST", headers: { authorization: `Bearer ${tokens.id_token}` } });
        assert.deepEqual([noOrigin.status, JSON.parse(noOrigin.body)], [401, { status: "login_required", reason: "invalid_token" }]);
        assert.equal(noOrigin.headers["access-control-allow-origin"], undefined);
    });

    test("a refresh rotates the token; replaying any earlier one ends the session for every token of it", async () => {
        const first = await signInToApp(server.port, ownerCookie);
        const refresh = (token: string) => tokenRequest(server.port, { grant_type: "refresh_token", refresh_token: token, client_id: `origin:${APP_ORIGIN}` }, APP_ORIGIN);
        const second = JSON.parse((await refresh(first.refresh_token)).body) as TokenSet;
        assert.notEqual(second.refresh_token, first.refresh_token);
        assert.equal(claimsOf(second.id_token).sid, claimsOf(first.id_token).sid);
        assert.equal(second.subject, server.owner.id);
        assert.equal(second.pairwise_sub, first.pairwise_sub);
        const third = JSON.parse((await refresh(second.refresh_token)).body) as TokenSet;
        assert.equal((await verifyBothWays(third.id_token)).status, "verified");

        // Two generations old: the store only remembers the previous hash, so the session is found through the token itself.
        const replay = await refresh(first.refresh_token);
        assert.equal(replay.status, 400);
        assert.equal(JSON.parse(replay.body).error, "invalid_grant");
        for (const token of [first.id_token, second.id_token, third.id_token]) {
            assert.deepEqual(await verifyBothWays(token), { reason: "revocation-check-revoked", status: "invalid" });
        }
        assert.equal((await refresh(third.refresh_token)).status, 400);
        assert.ok(server.logs.some((line) => line.msg === "a used refresh token was presented again, so its sign-in session was ended"));

        const other = await signInToApp(server.port, ownerCookie);
        const rotated = JSON.parse((await refresh(other.refresh_token)).body) as TokenSet;
        assert.equal((await refresh(other.refresh_token)).status, 400);
        assert.equal((await refresh(rotated.refresh_token)).status, 400);
        assert.equal((await checkBothWays(rotated.id_token)).status, 401);
        const tampered = `${rotated.refresh_token.slice(0, -1)}${rotated.refresh_token.endsWith("A") ? "B" : "A"}`;
        assert.equal((await refresh(tampered)).status, 400);
    });

    test("revoking the refresh token fails the session check for every token of that session", async () => {
        const first = await signInToApp(server.port, ownerCookie);
        const second = JSON.parse((await tokenRequest(server.port, { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: `origin:${APP_ORIGIN}` }, APP_ORIGIN)).body) as TokenSet;
        const untouched = await signInToApp(server.port, ownerCookie);
        const revoke = (fields: Record<string, string>, origin?: string) => platform(server.port, "/revoke", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) },
            body: new URLSearchParams(fields).toString()
        });
        assert.equal((await revoke({ client_id: "origin:http://localhost:5173", token: second.refresh_token })).status, 200);
        assert.equal((await checkBothWays(second.id_token)).status, 200);
        assert.equal((await revoke({ client_id: `origin:${APP_ORIGIN}`, token: second.refresh_token }, "https://evil.example.test")).status, 401);
        const revoked = await revoke({ client_id: `origin:${APP_ORIGIN}`, token: second.refresh_token }, APP_ORIGIN);
        assert.equal(revoked.status, 200);
        assert.equal(revoked.headers["access-control-allow-origin"], APP_ORIGIN);
        for (const token of [first.id_token, second.id_token]) {
            assert.deepEqual(await checkBothWays(token), { status: 401, answer: { status: "login_required", reason: "revoked" } });
        }
        assert.equal((await checkBothWays(untouched.id_token)).status, 200);
        assert.equal((await revoke({ client_id: `origin:${APP_ORIGIN}`, token: "unknown_token_aaaaaaaaaaaaa" }, APP_ORIGIN)).status, 200);
    });

    test("an admin password reset ends the person's app sessions and browser sessions", async () => {
        server.services.identity.createAccount({ login: "lee", role: "member", passwordHash: await hashPassword(MEMBER_PASSWORD) });
        const cookie = await signInBrowser(server.port, "lee", MEMBER_PASSWORD);
        const tokens = await signInToApp(server.port, cookie);
        assert.equal((await verifyBothWays(tokens.id_token)).status, "verified");
        const reset = await runNook(["admin", "account", "reset-password", "--login", "lee", "--password-file", passwordFile(makeTempDir(), "a brand new password"), "--data-dir", server.dataDir]);
        assert.equal(reset.code, 0, reset.stderr);
        assert.deepEqual(await verifyBothWays(tokens.id_token), { reason: "revocation-check-revoked", status: "invalid" });
        const { challenge } = pkce();
        const authorize = await platform(server.port, `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge })}`, { headers: { cookie } });
        assert.ok(String(authorize.headers.location).startsWith("/sign-in?"));
        assert.equal((await formPost(server.port, "/sign-in", { login: "lee", password: MEMBER_PASSWORD })).status, 401);
        assert.equal((await formPost(server.port, "/sign-in", { login: "lee", password: "a brand new password" })).status, 303);
    });

    test("a password reset also cancels unused codes and CLI sign-ins and ends CLI sessions; the tokens that still work are named", async () => {
        const { identity, platform: store } = server.services;
        const max = identity.createAccount({ login: "max", role: "owner", passwordHash: await hashPassword(MEMBER_PASSWORD) });
        const cookie = await signInBrowser(server.port, "max", MEMBER_PASSWORD);
        const { challenge, verifier } = pkce();
        const authorized = await platform(server.port, `/authorize?${authorizeQuery({ origin: APP_ORIGIN, challenge })}`, { headers: { cookie } });
        const code = String(new URL(String(authorized.headers.location)).searchParams.get("code"));
        const startCli = async () => JSON.parse((await platform(server.port, "/v1/auth/cli-sessions", { method: "POST" })).body) as { sessionId: string; code: string; pollSecret: string };
        const poll = (signIn: { sessionId: string; pollSecret: string }) => platform(server.port, `/v1/auth/cli-sessions/${signIn.sessionId}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pollSecret: signIn.pollSecret }) });
        const collected = await startCli();
        assert.equal((await formPost(server.port, "/cli/approve", { code: collected.code }, { cookie })).status, 200);
        const cliToken = (JSON.parse((await poll(collected)).body) as { token: string }).token;
        const approved = await startCli();
        assert.equal((await formPost(server.port, "/cli/approve", { code: approved.code }, { cookie })).status, 200);
        const pending = await startCli();
        const personal = issueCredential(store, { ownerId: max.id, kind: "personal", name: "ci" });
        const me = (token: string) => platform(server.port, "/v1/me", { headers: { authorization: `Bearer ${token}` } });
        assert.equal((await me(cliToken)).status, 200);

        const reset = await runNook(["admin", "account", "reset-password", "--login", "max", "--password-file", passwordFile(makeTempDir(), "a brand new password"), "--data-dir", server.dataDir]);
        assert.equal(reset.code, 0, reset.stderr);

        const exchange = await tokenRequest(server.port, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: `origin:${APP_ORIGIN}`, redirect_uri: `${APP_ORIGIN}/auth/callback` }, APP_ORIGIN);
        assert.equal(exchange.status, 400);
        assert.equal((await poll(approved)).status, 410);
        const newCookie = await signInBrowser(server.port, "max", "a brand new password");
        assert.equal((await formPost(server.port, "/cli/approve", { code: pending.code }, { cookie: newCookie })).status, 410);
        assert.equal((await me(cliToken)).status, 401);
        assert.equal((await me(personal.token)).status, 200);
        const sessionCredential = store.listCredentials(max.id).find((credential) => credential.kind === "session")!;
        assert.match(reset.stdout, new RegExp(`${personal.credential.id}\\s+personal\\s+ci`));
        assert.ok(!reset.stdout.includes(sessionCredential.id), reset.stdout);
    });

    test("the key document lists the signing key, with CORS only for allowed origins", async () => {
        const allowed = await platform(server.port, "/.well-known/jwks.json", { headers: { origin: APP_ORIGIN } });
        const keys = (JSON.parse(allowed.body) as { keys: { kid: string }[] }).keys;
        assert.deepEqual(keys.map((key) => key.kid), [server.services.secrets.signingKey.kid]);
        assert.deepEqual(JSON.parse(allowed.body), server.services.signIn.jwks());
        assert.equal(allowed.headers["access-control-allow-origin"], APP_ORIGIN);
        const foreign = await platform(server.port, "/.well-known/jwks.json", { headers: { origin: "https://evil.example.test" } });
        assert.equal(foreign.headers["access-control-allow-origin"], undefined);
        const tooLarge = await platform(server.port, "/token", { method: "POST", headers: { origin: APP_ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: "x".repeat(70_000) });
        assert.equal(tooLarge.status, 413);
        assert.equal(tooLarge.headers["access-control-allow-origin"], APP_ORIGIN);
        const wrongMethod = await platform(server.port, "/revoke", { method: "GET", headers: { origin: APP_ORIGIN } });
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers["access-control-allow-origin"], APP_ORIGIN);
        const preflight = await platform(server.port, "/token", { method: "OPTIONS", headers: { origin: APP_ORIGIN, "access-control-request-method": "POST" } });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers["access-control-allow-origin"], APP_ORIGIN);
        assert.equal(preflight.headers["access-control-allow-credentials"], undefined);
    });
});

describe("account routes of the control API", () => {
    const api = (path: string, options: { method?: string; token?: string; cookie?: string; body?: unknown } = {}) => platform(server.port, path, {
        method: options.method ?? "GET",
        headers: {
            ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
            ...(options.cookie ? { cookie: options.cookie } : {}),
            ...(options.body !== undefined ? { "content-type": "application/json" } : {})
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    const ownerToken = () => issueCredential(server.services.platform, { ownerId: server.owner.id, kind: "personal", name: "test" }).token;

    test("tokens: create personal and app-scoped ones, list, use and revoke them", async () => {
        const token = ownerToken();
        const me = await api("/v1/me", { token });
        assert.deepEqual(JSON.parse(me.body).user, { id: server.owner.id, login: "robin", email: null, displayName: null, role: "owner" });

        const personal = await api("/v1/me/tokens", { method: "POST", token, body: { appId: null, name: " ci " } });
        assert.equal(personal.status, 201);
        const created = JSON.parse(personal.body) as { id: string; token: string; kind: string; name: string; appId: string | null };
        assert.deepEqual([created.kind, created.name, created.appId], ["personal", "ci", null]);
        assert.match(created.token, /^nook_personal_/);
        const scoped = JSON.parse((await api("/v1/me/tokens", { method: "POST", token, body: { appId: server.app.id, name: "deploy notes" } })).body) as { id: string; token: string; kind: string; appId: string };
        assert.deepEqual([scoped.kind, scoped.appId], ["app", server.app.id]);

        const listed = JSON.parse((await api("/v1/me/tokens", { token })).body) as { tokens: { id: string; current: boolean }[] };
        assert.ok(listed.tokens.some((item) => item.id === created.id && !item.current));
        assert.ok(listed.tokens.some((item) => item.id === scoped.id));
        assert.ok(!JSON.stringify(listed).includes(created.token));

        assert.equal((await api("/v1/me", { token: scoped.token })).status, 200);
        assert.equal((await api("/v1/me/tokens", { token: scoped.token })).status, 403);
        assert.equal((await api("/v1/me/tokens", { method: "POST", token: scoped.token, body: { appId: null, name: "escalate" } })).status, 403);

        const other = server.services.identity.createAccount({ login: `other${Date.now()}`, role: "owner" });
        const foreignApp = server.services.platform.createApp({ ownerId: other.id, slug: `foreign${Date.now() % 100000}`, name: "Foreign" });
        assert.equal((await api("/v1/me/tokens", { method: "POST", token, body: { appId: foreignApp.id, name: "steal" } })).status, 404);
        assert.equal((await api("/v1/me/tokens", { method: "POST", token, body: { appId: null, name: "" } })).status, 400);
        const before = server.services.platform.listCredentials(server.owner.id).length;
        for (const body of [{ name: "no scope" }, { appId: null, extra: true, name: "unexpected field" }, { app_id: server.app.id, name: "misspelt" }]) {
            const refused = await api("/v1/me/tokens", { method: "POST", token, body });
            assert.equal(refused.status, 400, JSON.stringify(body));
            assert.doesNotMatch(refused.body, /nook_(personal|app)_/);
        }
        for (const body of [`{"name":"ci","appId":"${server.app.id}","appId":null}`, String.raw`{"name":"ci","appId":null,"app\u0049d":null}`, '{"name":"ci","name":"second","appId":null}', "[]", '[{"name":"ci","appId":null}]', '{"name":"ci","appId":{}}', '"ci"']) {
            const refused = await platform(server.port, "/v1/me/tokens", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
            assert.equal(refused.status, 400, body);
            assert.deepEqual(JSON.parse(refused.body), { error: "Send each field once in a flat JSON object." }, body);
        }
        assert.equal(server.services.platform.listCredentials(server.owner.id).length, before, "a refused request issues no token");
        assert.equal((await api("/v1/me/tokens", { method: "POST", token, body: { appId: null, name: 'CI: "notes"' } })).status, 201);
        assert.equal((await api("/v1/me/tokens", { method: "POST", token, body: { appId: null, name: "x".repeat(65) } })).status, 400);
        const otherToken = issueCredential(server.services.platform, { ownerId: other.id, kind: "personal", name: "theirs" });
        assert.equal((await api(`/v1/me/tokens/${otherToken.credential.id}`, { method: "DELETE", token })).status, 404);

        assert.deepEqual(JSON.parse((await api(`/v1/me/tokens/${created.id}`, { method: "DELETE", token })).body), { id: created.id, revoked: true });
        assert.equal((await api("/v1/me", { token: created.token })).status, 401);
        assert.equal((await api(`/v1/me/tokens/${created.id}`, { method: "DELETE", token })).status, 404);

        const ended = await api("/v1/auth/session", { method: "DELETE", token });
        assert.equal(ended.status, 200);
        assert.equal((await api("/v1/me", { token })).status, 401);
    });

    test("a member is refused on every account route, the CLI approval page included", async () => {
        const routes = (await accountsModule.setup(server.services)).routes?.api ?? [];
        const anyone = new Set(["POST /v1/auth/cli-sessions", "POST /v1/auth/cli-sessions/{id}/exchange"]);
        const memberToken = issueCredential(server.services.platform, { ownerId: server.member.id, kind: "personal", name: "member" }).token;
        const authenticated = routes.filter((route) => !anyone.has(`${route.method} ${route.path}`));
        assert.deepEqual(authenticated.map((route) => `${route.method} ${route.path}`).sort(), ["DELETE /v1/auth/session", "DELETE /v1/me/tokens/{id}", "GET /v1/me", "GET /v1/me/tokens", "POST /v1/me/tokens"]);
        for (const route of authenticated) {
            const result = await api(route.path.replace("{id}", "cred_x"), { method: route.method, token: memberToken, body: route.method === "POST" ? { appId: null, name: "m" } : undefined });
            assert.equal(result.status, 403, `${route.method} ${route.path}`);
            assert.deepEqual(JSON.parse(result.body), { error: "Only an owner can use the control API." });
        }
        assert.equal((await api("/v1/me", { token: memberToken })).status, 403);

        const memberCookie = await signInBrowser(server.port, "kim", MEMBER_PASSWORD);
        const created = JSON.parse((await api("/v1/auth/cli-sessions", { method: "POST" })).body) as { code: string };
        const view = await platform(server.port, `/cli/approve?code=${created.code}`, { headers: { cookie: memberCookie } });
        assert.equal(view.status, 403);
        const approve = await formPost(server.port, "/cli/approve", { code: created.code }, { cookie: memberCookie });
        assert.equal(approve.status, 403);
        assert.equal(server.services.platform.findCliSignInByUserCode(created.code)?.status, "pending");
    });

    test("a request carrying only the browser session cookie is refused on every /v1 route and on /token and /revoke", async () => {
        const routes = (await accountsModule.setup(server.services)).routes?.api ?? [];
        for (const route of routes) {
            const path = route.path.replace("{id}", "cli_x");
            const body = route.method === "POST" ? {} : undefined;
            const withCookie = await api(path, { method: route.method, cookie: ownerCookie, body });
            const without = await api(path, { method: route.method, body });
            if (route.path.startsWith("/v1/auth/cli-sessions")) {
                // These need no credential; the cookie must change nothing.
                assert.equal(withCookie.status, without.status, `${route.method} ${route.path}`);
                assert.ok(!withCookie.body.includes("nook_session_"), `${route.method} ${route.path}`);
            }
            else {
                assert.equal(withCookie.status, 401, `${route.method} ${route.path}`);
            }
        }
        for (const path of ["/token", "/revoke"]) {
            const result = await platform(server.port, path, { method: "POST", headers: { cookie: ownerCookie, origin: APP_ORIGIN } });
            assert.equal(result.status, 401, path);
            const withClient = await platform(server.port, path, { method: "POST", headers: { cookie: ownerCookie, origin: APP_ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: `client_id=origin%3A${encodeURIComponent(APP_ORIGIN)}&grant_type=authorization_code` });
            assert.ok(withClient.status === 400 || (path === "/revoke" && withClient.status === 200), path);
            assert.ok(!withClient.body.includes("id_token"), path);
        }
    });

    test("CLI sign-in: an owner approves the code in the browser, and the poll gets a session token exactly once", async () => {
        const started = await api("/v1/auth/cli-sessions", { method: "POST" });
        assert.equal(started.status, 201);
        const session = JSON.parse(started.body) as { sessionId: string; code: string; verificationUrl: string; pollSecret: string; expiresAt: string; intervalSeconds: number };
        assert.match(session.code, /^[B-DF-HJ-NP-TV-XZ2-9]{4}-[B-DF-HJ-NP-TV-XZ2-9]{4}$/);
        assert.equal(session.verificationUrl, `${PLATFORM}/cli/approve`);
        assert.equal(session.intervalSeconds, 2);
        assert.ok(Math.abs(Date.parse(session.expiresAt) - Date.now() - 600_000) < 5000);
        const poll = (secret = session.pollSecret) => api(`/v1/auth/cli-sessions/${session.sessionId}/exchange`, { method: "POST", body: { pollSecret: secret } });
        assert.deepEqual(JSON.parse((await poll()).body), { status: "pending" });
        assert.equal((await poll("wrong")).status, 410);

        // A code in a link is ignored, so nobody can send the owner a link that approves with one click.
        const signedOut = await platform(server.port, `/cli/approve?code=${session.code}`);
        assert.equal(signedOut.headers.location, `/sign-in?${new URLSearchParams({ return: "/cli/approve" })}`);
        const view = await platform(server.port, `/cli/approve?code=${session.code}`, { headers: { cookie: ownerCookie } });
        assert.equal(view.status, 200);
        assert.ok(!view.body.includes(session.code), view.body);
        assert.match(view.body, /Approve only if you just ran <strong>nook auth login<\/strong> yourself\./);
        assert.match(view.body, /<form method="post" action="\/cli\/approve">/);
        assert.match(view.body, /<input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required>/);
        assert.equal(view.headers["referrer-policy"], "same-origin");
        assert.match(cspOf(view.headers), /form-action 'self';/);
        assert.equal((await formPost(server.port, "/cli/approve", { code: "ZZZZ-ZZZZ" }, { cookie: ownerCookie })).status, 410);

        const approved = await formPost(server.port, "/cli/approve", { code: session.code.toLowerCase().replace("-", " ") }, { cookie: ownerCookie });
        assert.equal(approved.status, 200);
        assert.match(approved.body, /Approved\. Return to your terminal\./);
        assert.equal((await formPost(server.port, "/cli/approve", { code: session.code }, { cookie: ownerCookie })).status, 410);

        const exchanged = JSON.parse((await poll()).body) as { status: string; token: string; user: { login: string } };
        assert.equal(exchanged.status, "approved");
        assert.match(exchanged.token, /^nook_session_/);
        assert.equal(exchanged.user.login, "robin");
        assert.equal((await poll()).status, 410);
        const me = JSON.parse((await api("/v1/me", { token: exchanged.token })).body) as { credential: { kind: string } };
        assert.equal(me.credential.kind, "session");
        const credential = server.services.platform.listCredentials(server.owner.id).find((item) => item.kind === "session");
        assert.ok(credential?.expiresAt && Math.abs(credential.expiresAt - Date.now() - 90 * 86_400_000) < 60_000);
    });

    test("starting CLI sign-ins is rate-limited per client address", async () => {
        const fresh = await start({ NOOK_TRUSTED_PROXY: "true" });
        try {
            const startOne = (address: string) => platform(fresh.port, "/v1/auth/cli-sessions", { method: "POST", headers: { "x-forwarded-for": address } });
            for (let index = 0; index < 20; index += 1) {
                assert.equal((await startOne("203.0.113.9")).status, 201);
            }
            const limited = await startOne("203.0.113.9");
            assert.equal(limited.status, 429);
            assert.equal(JSON.parse(limited.body).bucket, "cli-sign-in");
            assert.equal((await startOne("198.51.100.7")).status, 201);
        }
        finally {
            await fresh.stop();
        }
    });
});

describe("housekeeping", () => {
    test("expired sessions, codes and CLI sign-ins are deleted when the module starts and every hour after", async () => {
        const { identity, platform: store, paths } = server.services;
        const tables = ["browser_sessions", "authorization_codes", "sign_in_sessions", "cli_sign_ins"];
        const expired = () => {
            const db = new DatabaseSync(paths.platformDatabase, { readOnly: true });
            try {
                return tables.map((table) => (db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE expires_at <= ?`).get(Date.now()) as { count: number }).count);
            }
            finally {
                db.close();
            }
        };
        const leaveExpiredRows = () => {
            const past = Date.now() - 1000;
            const marker = Math.random().toString(36).slice(2);
            const clientId = `origin:${APP_ORIGIN}`;
            identity.createBrowserSession({ tokenHash: `browser-${marker}`, accountId: server.owner.id, expiresAt: past });
            identity.createAuthorizationCode({ codeHash: `code-${marker}`, accountId: server.owner.id, clientId, redirectUri: `${APP_ORIGIN}/auth/callback`, codeChallenge: "challenge", pii: false, expiresAt: past });
            identity.createSignInSession({ accountId: server.owner.id, clientId, pii: false, refreshHash: `refresh-${marker}`, expiresAt: past });
            store.createCliSignIn({ userCode: marker.slice(0, 8).toUpperCase(), pollSecretHash: marker, expiresAt: past });
        };
        leaveExpiredRows();
        assert.ok(expired().every((count) => count > 0));
        mock.timers.enable({ apis: ["setInterval"] });
        try {
            const parts = await accountsModule.setup(server.services);
            assert.deepEqual(expired(), [0, 0, 0, 0]);
            leaveExpiredRows();
            mock.timers.tick(60 * 60 * 1000);
            assert.deepEqual(expired(), [0, 0, 0, 0]);
            await parts.close?.();
        }
        finally {
            mock.timers.reset();
        }
    });
});
