// Server-side auth: identity token verification against a local JWKS and
// session-check stand-in, URL auth outcomes, and the request-origin helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { IncomingMessage } from "node:http";
import {
    authBaseUrlFromEnv,
    authFromUrl,
    authOutcomeAllowsAccess,
    authOutcomeFromUrl,
    createGuestAuth,
    createSignedOutAuth,
    hostRequestOrigin,
    requireSignedIn,
    verifyIdentityToken,
    verifyIdentityTokenOutcome,
    type SessionCheckAnswer,
    type SessionCheckRequest,
    type SignInService
} from "../../dist/auth.js";
import { installStandIn, jsonResponse } from "../helpers/fetch.ts";
import { PAIRWISE, PROVIDER, PROVIDERS, SUBJECT, installAuthStandIn, mintToken, signingKey, validClaims } from "./identity-token.ts";

const ORIGIN = "http://app.localhost:3000";
const key = signingKey("k1");
const otherKey = signingKey("k1");
// auth.js caches JWKS per auth base URL for the life of the process, so each
// test gets its own base URL.
let baseCounter = 0;
const freshBase = (): string => `http://auth-${(baseCounter += 1)}.localhost`;

const expectedAuth = {
    displayName: "Ada",
    email: "ada@example.com",
    emailVerified: true,
    identityAliases: [`${PROVIDER}:${PAIRWISE}`],
    isAuthenticated: true,
    isGuest: false,
    isSignedIn: true,
    picture: "https://example.com/ada.png",
    provider: PROVIDER,
    subject: `${PROVIDER}:${SUBJECT}`,
    userId: `${PROVIDER}:${SUBJECT}`
};

test("a valid token is verified against the JWKS and the session check", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl: `${authBaseUrl}/`, origin: `${ORIGIN}/some/path`, token });
    assert.deepEqual(outcome, { auth: expectedAuth, status: "verified" });
    assert.deepEqual(standIn.requests.map((r) => `${r.method} ${r.url.pathname}`), ["GET /.well-known/jwks.json", "POST /session/check"]);
    const check = standIn.requests[1];
    assert.equal(check?.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(check?.headers.get("origin"), ORIGIN);
    // A second verification reuses the cached JWKS.
    await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token });
    assert.deepEqual(standIn.requests.map((r) => r.url.pathname), ["/.well-known/jwks.json", "/session/check", "/session/check"]);
});

test("tokens that fail a local check never reach the network", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const verify = (token: string | null) => verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token });
    assert.deepEqual(await verify(null), { reason: "missing-token", status: "invalid" });
    assert.deepEqual(await verify(""), { reason: "missing-token", status: "invalid" });
    assert.deepEqual(await verify("a.b"), { reason: "malformed-token", status: "invalid" });
    assert.deepEqual(await verify(mintToken(key, validClaims(authBaseUrl, ORIGIN), { alg: "HS256" })), { reason: "invalid-header", status: "invalid" });
    assert.deepEqual(await verify(mintToken(key, validClaims(authBaseUrl, ORIGIN), { kid: "k".repeat(129) })), { reason: "invalid-header", status: "invalid" });
    const badClaims = [
        { aud: "origin:http://other.localhost" },
        { iss: "http://elsewhere.localhost" },
        { exp: Math.floor(Date.now() / 1000) - 1 },
        { identity_version: 1 },
        { pairwise_sub: "" },
        { nook_sub: "usr_short" },
        { nook_provider: undefined },
        { nook_provider: "guest" },
        { nook_provider: "Example-IdP" },
        // A provider this install does not allow.
        { nook_provider: "local" },
        { sid: undefined },
        { sid: "" },
        { sid: "has space" },
        { sid: "s".repeat(129) }
    ];
    for (const overrides of badClaims) {
        assert.deepEqual(await verify(mintToken(key, validClaims(authBaseUrl, ORIGIN, overrides))), { reason: "invalid-claims", status: "invalid" }, JSON.stringify(overrides));
    }
    assert.deepEqual(standIn.requests, []);
});

test("an unknown kid and a bad signature are invalid", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const unknownKid = mintToken(signingKey("k2"), validClaims(authBaseUrl, ORIGIN));
    assert.deepEqual(await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: unknownKid }), { reason: "unknown-kid", status: "invalid" });
    const forged = mintToken(otherKey, validClaims(authBaseUrl, ORIGIN));
    assert.deepEqual(await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: forged }), { reason: "invalid-signature", status: "invalid" });
    assert.equal(standIn.requests.some((r) => r.url.pathname === "/session/check"), false);
});

test("JWKS failures make the verifier unavailable, and a failed fetch is not retried within 30 s", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwksResponse: () => new Response("down", { status: 500 }) });
    t.after(standIn.restore);
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const first = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token });
    assert.equal(first.status, "unavailable");
    assert.equal(first.status === "unavailable" && first.error instanceof Error ? first.error.message : null, "JWKS request failed with status 500.");
    const second = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token });
    assert.equal(second.status === "unavailable" ? second.error : null, first.status === "unavailable" ? first.error : undefined);
    assert.equal(standIn.requests.length, 1);
    await assert.rejects(verifyIdentityToken({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token }), { message: "JWKS request failed with status 500." });
});

test("a malformed or oversized JWKS document makes the verifier unavailable", async (t) => {
    const cases: Array<[() => Response, string]> = [
        [() => jsonResponse({ keys: [] }), "JWKS document did not contain a bounded signing-key set."],
        [() => jsonResponse([]), "JWKS document was not a bounded object."],
        [() => jsonResponse({ keys: [{ ...key.jwk, alg: "RS256" }] }), "JWKS document contained an invalid signing key."],
        [() => new Response("not json", { headers: { "content-type": "application/json" } }), "JWKS response was not valid JSON: SyntaxError"],
        [() => jsonResponse({ keys: [key.jwk], pad: "x".repeat(64 * 1024) }), "JWKS response was not valid JSON: Error: JWKS response exceeds 65536 bytes."]
    ];
    for (const [jwksResponse, message] of cases) {
        const authBaseUrl = freshBase();
        const standIn = installAuthStandIn(authBaseUrl, { jwksResponse });
        t.after(standIn.restore);
        const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: mintToken(key, validClaims(authBaseUrl, ORIGIN)) });
        assert.equal(outcome.status, "unavailable", message);
        const text = outcome.status === "unavailable" && outcome.error instanceof Error ? outcome.error.message : "";
        assert.ok(text.startsWith(message), `${text} should start with ${message}`);
        standIn.restore();
    }
});

test("a JWKS key that cannot be imported makes the verifier unavailable", async (t) => {
    const authBaseUrl = freshBase();
    const offCurve = { ...key.jwk, x: "A".repeat(43), y: "A".repeat(43) };
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [offCurve] } });
    t.after(standIn.restore);
    const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: mintToken(key, validClaims(authBaseUrl, ORIGIN)) });
    assert.equal(outcome.status, "unavailable");
    const text = outcome.status === "unavailable" && outcome.error instanceof Error ? outcome.error.message : "";
    assert.ok(text.startsWith("JWKS signing key could not be imported: "), text);
});

// A sign-in service in the same process, with the session check's calls recorded.
function inProcessService(answer: () => unknown = () => ({ aliases: [`${PROVIDER}:${PAIRWISE}`], status: "active", subject: `${PROVIDER}:${SUBJECT}` }), jwks: () => unknown = () => ({ keys: [key.jwk] })) {
    const checks: SessionCheckRequest[] = [];
    return {
        checks,
        service: {
            jwks,
            checkSession: async (request: SessionCheckRequest) => {
                checks.push(request);
                return answer() as SessionCheckAnswer;
            }
        }
    };
}

test("an in-process sign-in service verifies a token with no HTTP request", async (t) => {
    const standIn = installStandIn(() => undefined);
    t.after(standIn.restore);
    const authBaseUrl = freshBase();
    const { checks, service } = inProcessService();
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: `${ORIGIN}/some/path`, signInService: service, token });
    assert.deepEqual(outcome, { auth: expectedAuth, status: "verified" });
    assert.equal(checks.length, 1);
    assert.equal(checks[0]?.token, token);
    assert.equal(checks[0]?.origin, ORIGIN);
    assert.equal(checks[0]?.claims.sid, "sess_ada1");
    const viaUrl = await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, signInService: service, token, url: new URL(ORIGIN) });
    assert.equal(viaUrl.status, "verified");
    assert.deepEqual(standIn.requests, []);
});

test("an in-process sign-in service answers like the HTTP one", async (t) => {
    const standIn = installStandIn(() => undefined);
    t.after(standIn.restore);
    const authBaseUrl = freshBase();
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const verify = (service: SignInService) => verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, signInService: service, token });
    const failure = (outcome: Awaited<ReturnType<typeof verify>>) => outcome.status === "unavailable" && outcome.error instanceof Error ? outcome.error.message : outcome;
    assert.deepEqual(await verify(inProcessService(() => ({ reason: "revoked", status: "login_required" })).service), { reason: "revocation-check-revoked", status: "invalid" });
    assert.deepEqual(await verify(inProcessService(() => ({ aliases: [`${PROVIDER}:${PAIRWISE}`], status: "active", subject: `local:${SUBJECT}` })).service), { reason: "revocation-check-subject-mismatch", status: "invalid" });
    assert.equal(failure(await verify(inProcessService(() => ({ reason: "other", status: "login_required" })).service)), "Auth revocation check returned an unrecognized denial response.");
    assert.equal(failure(await verify(inProcessService(() => ({ status: "maybe" })).service)), "Auth revocation check returned an invalid success response.");
    assert.equal(failure(await verify(inProcessService(() => null).service)), "Auth revocation check returned an invalid response.");
    assert.equal(failure(await verify(inProcessService(() => { throw new Error("store offline"); }).service)), "store offline");
    assert.equal(failure(await verify(inProcessService(undefined, () => { throw new Error("no keys"); }).service)), "The sign-in service keys could not be read: Error: no keys");
    assert.equal(failure(await verify(inProcessService(undefined, () => ({ keys: [] })).service)), "JWKS document did not contain a bounded signing-key set.");
    assert.deepEqual(await verify(inProcessService(undefined, () => ({ keys: [signingKey("k9").jwk] })).service), { reason: "unknown-kid", status: "invalid" });
    const { checks, service } = inProcessService();
    assert.deepEqual(await verifyIdentityTokenOutcome({ providers: ["local"], authBaseUrl, origin: ORIGIN, signInService: service, token }), { reason: "invalid-claims", status: "invalid" });
    assert.deepEqual(await verify({ ...service, jwks: async () => ({ keys: [otherKey.jwk] }) }), { reason: "invalid-signature", status: "invalid" });
    assert.equal(checks.length, 0);
    assert.deepEqual(standIn.requests, []);
});

test("the issuer comes from NOOK_AUTH_BASE_URL when no base URL is passed", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, env: { NOOK_AUTH_BASE_URL: ` ${authBaseUrl}// ` }, origin: ORIGIN, token });
    assert.equal(outcome.status, "verified");
});

test("session check answers map to verified, invalid or unavailable", async (t) => {
    const json = (status: number, body: unknown) => () => jsonResponse(body, { status });
    const cases: Array<[() => Response, Record<string, unknown>]> = [
        [json(401, { reason: "revoked", status: "login_required" }), { reason: "revocation-check-revoked", status: "invalid" }],
        [json(401, { reason: "expired", status: "login_required" }), { reason: "revocation-check-expired", status: "invalid" }],
        [json(401, { reason: "invalid_token", status: "login_required" }), { reason: "revocation-check-invalid_token", status: "invalid" }],
        [json(401, { reason: "other", status: "login_required" }), { error: "Auth revocation check returned an unrecognized denial response." }],
        [() => new Response("no", { status: 401 }), { error: "Auth revocation denial response was not JSON." }],
        [json(500, {}), { error: "Auth revocation check failed with status 500." }],
        [json(429, {}), { error: "Auth revocation check failed with status 429." }],
        [json(403, {}), { error: "Auth revocation check failed with status 403." }],
        [json(200, { status: "inactive", subject: `${PROVIDER}:${SUBJECT}` }), { error: "Auth revocation check returned an invalid success response." }],
        [json(200, { aliases: [], status: "active", subject: `${PROVIDER}:${SUBJECT}` }), { error: "Auth revocation check returned invalid identity aliases." }],
        [json(200, { aliases: [`${PROVIDER}:${PAIRWISE}`, "github:1"], status: "active", subject: `${PROVIDER}:${SUBJECT}` }), { error: "Auth revocation check returned invalid identity aliases." }],
        [json(200, { aliases: [`local:${PAIRWISE}`], status: "active", subject: `${PROVIDER}:${SUBJECT}` }), { error: "Auth revocation check returned invalid identity aliases." }],
        [json(200, { aliases: [`${PROVIDER}:${PAIRWISE}`], status: "active", subject: `local:${SUBJECT}` }), { reason: "revocation-check-subject-mismatch", status: "invalid" }],
        [() => new Response("{}", { status: 200 }), { error: "Auth revocation check returned an invalid response." }],
        [json(200, { aliases: [`${PROVIDER}:${PAIRWISE}`], status: "active", subject: `${PROVIDER}:usr_someoneelse123456` }), { reason: "revocation-check-subject-mismatch", status: "invalid" }]
    ];
    for (const [sessionCheck, expected] of cases) {
        const authBaseUrl = freshBase();
        const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] }, sessionCheck });
        t.after(standIn.restore);
        const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: mintToken(key, validClaims(authBaseUrl, ORIGIN)) });
        if ("error" in expected) {
            assert.equal(outcome.status, "unavailable", String(expected.error));
            assert.equal(outcome.status === "unavailable" && outcome.error instanceof Error ? outcome.error.message : null, expected.error);
        }
        else {
            assert.deepEqual(outcome, expected);
        }
        standIn.restore();
    }
});

test("the session check's aliases replace the token's pairwise alias", async (t) => {
    const authBaseUrl = freshBase();
    const aliases = [`${PROVIDER}:ps_a`, `${PROVIDER}:ps_b`];
    const standIn = installAuthStandIn(authBaseUrl, {
        jwks: { keys: [key.jwk] },
        sessionCheck: () => jsonResponse({ aliases, status: "active", subject: `${PROVIDER}:${SUBJECT}` })
    });
    t.after(standIn.restore);
    const claims = validClaims(authBaseUrl, ORIGIN, { name: "  " });
    delete claims.email;
    delete claims.email_verified;
    delete claims.picture;
    const auth = await verifyIdentityToken({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: mintToken(key, claims) });
    assert.deepEqual(auth, {
        displayName: "User",
        identityAliases: aliases,
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        provider: PROVIDER,
        subject: `${PROVIDER}:${SUBJECT}`,
        userId: `${PROVIDER}:${SUBJECT}`
    });
});

test("verifyIdentityToken returns null for an invalid token", async () => {
    assert.equal(await verifyIdentityToken({ providers: PROVIDERS, authBaseUrl: freshBase(), origin: ORIGIN, token: "a.b" }), null);
});

test("authOutcomeFromUrl: no token, guest override, and the default auth", async () => {
    const authBaseUrl = freshBase();
    const url = new URL(`${ORIGIN}/?nook_guest=Ada%20Lovelace`);
    assert.deepEqual(await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, url }), { auth: createSignedOutAuth(), status: "no-token" });
    const guest = await authOutcomeFromUrl({ providers: PROVIDERS, allowGuestOverride: true, authBaseUrl, origin: ORIGIN, url });
    assert.deepEqual(guest, { auth: { displayName: "Ada Lovelace", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: "guest:ada-lovelace" }, status: "no-token" });
    const urlGuest = await authOutcomeFromUrl({ providers: PROVIDERS, allowGuestOverride: true, authBaseUrl, origin: ORIGIN, url: new URL(`${ORIGIN}/?guest=bob`) });
    assert.equal(urlGuest.auth.userId, "guest:bob");
    const defaultAuth = createGuestAuth("dev");
    assert.deepEqual(await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl, defaultAuth, origin: ORIGIN, url: new URL(ORIGIN) }), { auth: defaultAuth, status: "no-token" });
    assert.deepEqual(await authFromUrl({ providers: PROVIDERS, authBaseUrl, defaultAuth, origin: ORIGIN, url: new URL(ORIGIN) }), defaultAuth);
});

test("authOutcomeFromUrl: verified, invalid and unavailable tokens", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const verified = await authOutcomeFromUrl({ providers: PROVIDERS, acceptUrlToken: true, authBaseUrl, origin: ORIGIN, url: new URL(`${ORIGIN}/?nook_token=${token}`) });
    assert.deepEqual(verified, { auth: expectedAuth, status: "verified" });
    const unknownParameter = await authOutcomeFromUrl({ providers: PROVIDERS, acceptUrlToken: true, authBaseUrl, origin: ORIGIN, url: new URL(`${ORIGIN}/?auth_token=${token}`) });
    assert.equal(unknownParameter.status, "no-token");
    const invalid = await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token: "a.b", url: new URL(`${ORIGIN}/?nook_guest=ada`), allowGuestOverride: true });
    assert.deepEqual(invalid, { auth: createSignedOutAuth(), status: "invalid-token" });

    const downBase = freshBase();
    const down = installAuthStandIn(downBase, { jwksResponse: () => new Response("", { status: 503 }) });
    t.after(down.restore);
    const errors: unknown[] = [];
    const unavailable = await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl: downBase, onError: (error) => { errors.push(error); throw new Error("hook failed"); }, origin: ORIGIN, token: mintToken(key, validClaims(downBase, ORIGIN)), url: new URL(ORIGIN) });
    assert.deepEqual(unavailable, { auth: createSignedOutAuth(), status: "verifier-unavailable" });
    assert.equal(errors.length, 1);
    assert.equal(errors[0] instanceof Error ? errors[0].message : null, "JWKS request failed with status 503.");
});

test("a token in the URL counts only when the caller accepts one, and is refused otherwise", async (t) => {
    const authBaseUrl = freshBase();
    const standIn = installAuthStandIn(authBaseUrl, { jwks: { keys: [key.jwk] } });
    t.after(standIn.restore);
    const token = mintToken(key, validClaims(authBaseUrl, ORIGIN));
    const url = new URL(`${ORIGIN}/?nook_token=${token}&nook_guest=ada`);
    assert.deepEqual(await authOutcomeFromUrl({ providers: PROVIDERS, allowGuestOverride: true, authBaseUrl, origin: ORIGIN, url }), { auth: createSignedOutAuth(), status: "invalid-token" });
    assert.deepEqual(await authOutcomeFromUrl({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, token, url }), { auth: createSignedOutAuth(), status: "invalid-token" });
    assert.deepEqual(await authFromUrl({ providers: PROVIDERS, authBaseUrl, origin: ORIGIN, url }), createSignedOutAuth());
    assert.deepEqual(standIn.requests, []);
    const accepted = await authOutcomeFromUrl({ providers: PROVIDERS, acceptUrlToken: true, authBaseUrl, origin: ORIGIN, url: new URL(`${ORIGIN}/?nook_token=${token}`) });
    assert.equal(accepted.status, "verified");
    // A caller that accepts URL tokens still gets the fallback when the URL has none.
    assert.deepEqual(await authOutcomeFromUrl({ providers: PROVIDERS, acceptUrlToken: true, authBaseUrl, origin: ORIGIN, url: new URL(ORIGIN) }), { auth: createSignedOutAuth(), status: "no-token" });
});

test("authOutcomeAllowsAccess", () => {
    const signedOut = createSignedOutAuth();
    assert.equal(authOutcomeAllowsAccess({ auth: expectedAuth as never, status: "verified" }, "whitelist"), true);
    assert.equal(authOutcomeAllowsAccess({ auth: signedOut, status: "no-token" }, "public"), true);
    assert.equal(authOutcomeAllowsAccess({ auth: signedOut, status: "no-token" }, "whitelist"), false);
    assert.equal(authOutcomeAllowsAccess({ auth: signedOut, status: "invalid-token" }, "public"), false);
    assert.equal(authOutcomeAllowsAccess({ auth: signedOut, status: "verifier-unavailable" }, "public"), false);
});

test("without NOOK_AUTH_BASE_URL a token is never verified and nothing is fetched", async () => {
    const standIn = installStandIn(() => undefined);
    try {
        const token = mintToken(key, validClaims("https://auth.example.test", ORIGIN));
        const outcome = await verifyIdentityTokenOutcome({ providers: PROVIDERS, env: {}, origin: ORIGIN, token });
        assert.equal(outcome.status, "unavailable");
        assert.equal(outcome.status === "unavailable" && (outcome.error as Error).message, "Sign-in is not configured. Set NOOK_AUTH_BASE_URL to the sign-in service origin.");
        const fromUrl = await authOutcomeFromUrl({ providers: PROVIDERS, acceptUrlToken: true, origin: ORIGIN, url: new URL(`${ORIGIN}/?nook_token=${token}`) });
        assert.equal(fromUrl.status, "verifier-unavailable");
        assert.deepEqual(standIn.requests, []);
    }
    finally {
        standIn.restore();
    }
});

test("authBaseUrlFromEnv and hostRequestOrigin", () => {
    assert.equal(authBaseUrlFromEnv({}), undefined);
    assert.equal(authBaseUrlFromEnv({ NOOK_AUTH_BASE_URL: "   " }), undefined);
    assert.equal(authBaseUrlFromEnv({ NOOK_AUTH_BASE_URL: " http://auth.localhost:9/// " }), "http://auth.localhost:9");
    const req = (host?: string) => ({ headers: host ? { host, "x-forwarded-proto": "https", "x-forwarded-host": "evil.example" } : {} }) as unknown as IncomingMessage;
    assert.equal(hostRequestOrigin(req("app.localhost:3000")), "http://app.localhost:3000");
    assert.equal(hostRequestOrigin(req("app.example.com"), "https://canonical.example.com/x"), "https://canonical.example.com");
    assert.equal(hostRequestOrigin(req("app.example.com:8080"), "https://canonical.example.com:8443"), "https://canonical.example.com:8443");
    assert.equal(hostRequestOrigin(req(), "https://canonical.example.com/x"), "https://canonical.example.com");
    assert.equal(hostRequestOrigin(req()), "http://localhost");
});

test("requireSignedIn guards a signed-in identity", () => {
    assert.throws(() => requireSignedIn(createSignedOutAuth()), { message: "Sign in to continue." });
    assert.throws(() => requireSignedIn(createGuestAuth("ada")), { message: "Sign in to continue." });
    const signedIn = { ...expectedAuth } as Parameters<typeof requireSignedIn>[0];
    assert.equal(requireSignedIn(signedIn), signedIn);
});
