import { JWKS_MAX_KID_LENGTH, parseRuntimeEs256Jwks, type RuntimeEs256Jwk } from "./_core/jwks-policy.js";
import { parseIdentitySubject } from "./_core/identity-subject.js";
import type { IncomingMessage } from "node:http";
import { accountIdentityId, createGuestAuth, createSignedOutAuth, decodeBase64UrlJson, decodeIdentityClaims, isGuestAuth, isSignedInAuth, parseIdentityProvider, requireSignedIn, stableSubjectFromClaims, toDisplayName, toGuestName, type Auth, type GuestAuth, type IdentityClaims, type SignedInAuth, type SignedOutAuth } from "./_core/identity.js";
import { errorMessage } from "./_core/errors.js";
import { isPlainObject } from "./_core/json.js";
import { readBoundedResponseText } from "./response-body.js";
export { createGuestAuth, createSignedOutAuth, decodeIdentityClaims, isGuestAuth, isSignedInAuth, requireSignedIn, toDisplayName, toGuestName };
const VERIFY_TIMEOUT_MS = 5_000;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_REFETCH_MIN_INTERVAL_MS = 30 * 1000;
const JWKS_BODY_MAX_BYTES = 64 * 1024;
const SESSION_CHECK_BODY_MAX_BYTES = 4 * 1024;
const VERIFICATION_KEY_CACHE_MAX_KEYS = 128;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAIRWISE_ALIAS_PATTERN = /^ps_[A-Za-z0-9_-]+$/;
class VerifierUnavailableError extends Error {
}
type JwksCacheEntry = {
    fetchedAt: number;
    keys: RuntimeEs256Jwk[];
};
const jwksCache = new Map<string, JwksCacheEntry>();
const jwksInflight = new Map<string, Promise<JwksCacheEntry>>();
const jwksLastFetchAttempt = new Map<string, number>();
const jwksLastFetchError = new Map<string, unknown>();
const verificationKeys = new Map<string, Promise<CryptoKey>>();
export type { Auth, GuestAuth, SignedInAuth, SignedOutAuth };
export type IdentityVerification = {
    auth: SignedInAuth;
    status: "verified";
} | {
    reason: string;
    status: "invalid";
} | {
    error: unknown;
    status: "unavailable";
};
export type AuthOutcomeStatus = "verified" | "invalid-token" | "verifier-unavailable" | "no-token";
export type AuthOutcome = {
    auth: SignedInAuth;
    status: "verified";
} | {
    auth: Auth;
    status: "no-token";
} | {
    auth: SignedOutAuth;
    status: "invalid-token" | "verifier-unavailable";
};
/** The sign-in service origin from `NOOK_AUTH_BASE_URL`. Unset means sign-in is off. */
export function authBaseUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.NOOK_AUTH_BASE_URL?.trim().replace(/\/+$/g, "") || undefined;
}
// Never trust x-forwarded-* here. A canonical URL, which the caller takes from
// its configuration once the Host header matched a known host, wins outright,
// so no request can change the origin cookies and token audiences are bound to.
// Without one, the Host header names the origin over plain http.
export function hostRequestOrigin(req: IncomingMessage, canonicalUrl?: string): string {
    return canonicalUrl ? new URL(canonicalUrl).origin : `http://${req.headers.host || "localhost"}`;
}
function stringClaim(claims: IdentityClaims | null, name: string): string | undefined {
    return typeof claims?.[name] === "string" ? claims[name] : undefined;
}
function booleanClaim(claims: IdentityClaims | null, name: string): boolean | undefined {
    return typeof claims?.[name] === "boolean" ? claims[name] : undefined;
}
function authFromClaims(claims: IdentityClaims, aliases?: string[]): SignedInAuth | null {
    const subject = stableSubjectFromClaims(claims);
    const provider = parseIdentityProvider(claims.nook_provider);
    const pairwiseSub = parseIdentitySubject(claims.pairwise_sub);
    if (!subject || !provider || !pairwiseSub) {
        return null;
    }
    const name = stringClaim(claims, "name")?.trim();
    const email = stringClaim(claims, "email");
    const emailVerified = booleanClaim(claims, "email_verified");
    const picture = stringClaim(claims, "picture");
    return {
        displayName: name || "User",
        ...(email !== undefined ? { email } : {}),
        ...(emailVerified !== undefined ? { emailVerified } : {}),
        identityAliases: aliases ?? [accountIdentityId(provider, pairwiseSub)],
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        ...(picture !== undefined ? { picture } : {}),
        provider,
        subject: accountIdentityId(provider, subject),
        userId: accountIdentityId(provider, subject)
    };
}
function hasValidIdentityClaims(claims: IdentityClaims | null, origin: string, authBaseUrl: string, providers: readonly string[]): boolean {
    if (!claims) {
        return false;
    }
    if (claims.aud !== `origin:${new URL(origin).origin}`) {
        return false;
    }
    if (typeof claims.iss !== "string" || claims.iss.replace(/\/+$/g, "") !== authBaseUrl) {
        return false;
    }
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) {
        return false;
    }
    const provider = parseIdentityProvider(claims.nook_provider);
    if (!provider || !providers.includes(provider)) {
        return false;
    }
    if (typeof claims.sid !== "string" || !SESSION_ID_PATTERN.test(claims.sid)) {
        return false;
    }
    const pairwiseSub = parseIdentitySubject(claims.pairwise_sub);
    return Boolean(claims.identity_version === 2 && stableSubjectFromClaims(claims) && pairwiseSub);
}
function parseJwks(value: unknown): RuntimeEs256Jwk[] {
    try {
        return parseRuntimeEs256Jwks(value);
    }
    catch (error) {
        throw new VerifierUnavailableError(errorMessage(error));
    }
}
function jwkForKid(keys: RuntimeEs256Jwk[], kid: string): RuntimeEs256Jwk | null {
    return keys.find((key) => key.kid === kid) ?? null;
}
function fetchJwks(authBaseUrl: string): Promise<JwksCacheEntry> {
    const inflight = jwksInflight.get(authBaseUrl);
    if (inflight) {
        return inflight;
    }
    const promise = (async () => {
        let response;
        try {
            response = await fetch(new URL("/.well-known/jwks.json", authBaseUrl), {
                signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
            });
        }
        catch (error) {
            throw new VerifierUnavailableError(`JWKS request failed: ${String(error)}`);
        }
        if (!response.ok) {
            throw new VerifierUnavailableError(`JWKS request failed with status ${response.status}.`);
        }
        let value: unknown;
        try {
            const body = await readBoundedResponseText(response, JWKS_BODY_MAX_BYTES, "JWKS response");
            value = JSON.parse(body);
        }
        catch (error) {
            throw new VerifierUnavailableError(`JWKS response was not valid JSON: ${String(error)}`);
        }
        const entry = { fetchedAt: Date.now(), keys: parseJwks(value) };
        jwksCache.set(authBaseUrl, entry);
        jwksLastFetchError.delete(authBaseUrl);
        return entry;
    })()
        .catch((error: unknown) => {
        jwksLastFetchError.set(authBaseUrl, error);
        throw error;
    })
        .finally(() => {
        jwksInflight.delete(authBaseUrl);
    });
    jwksInflight.set(authBaseUrl, promise);
    return promise;
}
async function resolveSigningJwk(authBaseUrl: string, kid: string): Promise<RuntimeEs256Jwk | null> {
    const cached = jwksCache.get(authBaseUrl);
    const cachedKey = cached ? jwkForKid(cached.keys, kid) : null;
    if (cached && cachedKey && Date.now() - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
        return cachedKey;
    }
    const inflight = jwksInflight.get(authBaseUrl);
    if (inflight) {
        return jwkForKid((await inflight).keys, kid);
    }
    const now = Date.now();
    if (now - (jwksLastFetchAttempt.get(authBaseUrl) ?? 0) < JWKS_REFETCH_MIN_INTERVAL_MS) {
        if (cachedKey) {
            return cachedKey;
        }
        const lastError = jwksLastFetchError.get(authBaseUrl);
        if (lastError) {
            throw lastError;
        }
        return null;
    }
    jwksLastFetchAttempt.set(authBaseUrl, now);
    return jwkForKid((await fetchJwks(authBaseUrl)).keys, kid);
}
async function verifySignature(jwk: RuntimeEs256Jwk, signature: BufferSource, signingInput: string): Promise<boolean> {
    let key;
    try {
        const identity = JSON.stringify(jwk);
        let imported = verificationKeys.get(identity);
        if (imported) {
            verificationKeys.delete(identity);
        }
        else {
            imported = crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
            void imported.catch(() => {
                if (verificationKeys.get(identity) === imported) {
                    verificationKeys.delete(identity);
                }
            });
        }
        verificationKeys.set(identity, imported);
        if (verificationKeys.size > VERIFICATION_KEY_CACHE_MAX_KEYS) {
            const oldest = verificationKeys.keys().next().value;
            if (oldest !== undefined) {
                verificationKeys.delete(oldest);
            }
        }
        key = await imported;
    }
    catch (error) {
        throw new VerifierUnavailableError(`JWKS signing key could not be imported: ${String(error)}`);
    }
    return crypto.subtle.verify({ hash: "SHA-256", name: "ECDSA" }, key, signature, Buffer.from(signingInput, "utf8"));
}
function unavailable(message: string): IdentityVerification {
    return { error: new Error(message), status: "unavailable" };
}
/** What a session check answer means for a token whose claims and signature already verified. */
function sessionCheckOutcome(answer: unknown, claims: IdentityClaims): IdentityVerification {
    if (!isPlainObject(answer)) {
        return unavailable("Auth revocation check returned an invalid response.");
    }
    if (answer.status === "login_required") {
        return answer.reason === "revoked" || answer.reason === "expired" || answer.reason === "invalid_token"
            ? { reason: `revocation-check-${answer.reason}`, status: "invalid" }
            : unavailable("Auth revocation check returned an unrecognized denial response.");
    }
    const auth = authFromClaims(claims);
    if (answer.status !== "active" || typeof answer.subject !== "string" || !auth) {
        return unavailable("Auth revocation check returned an invalid success response.");
    }
    const aliasPrefix = `${auth.provider}:`;
    const aliases = answer.aliases;
    if (!Array.isArray(aliases) ||
        aliases.length === 0 ||
        !aliases.every((alias: unknown) => typeof alias === "string" && alias.startsWith(aliasPrefix) && PAIRWISE_ALIAS_PATTERN.test(alias.slice(aliasPrefix.length)))) {
        return unavailable("Auth revocation check returned invalid identity aliases.");
    }
    if (answer.subject !== auth.subject) {
        return { reason: "revocation-check-subject-mismatch", status: "invalid" };
    }
    return { auth: { ...auth, identityAliases: aliases }, status: "verified" };
}
async function signingJwkFromService(service: SignInService, kid: string): Promise<RuntimeEs256Jwk | null> {
    let document: unknown;
    try {
        document = await service.jwks();
    }
    catch (error) {
        throw new VerifierUnavailableError(`The sign-in service keys could not be read: ${String(error)}`);
    }
    return jwkForKid(parseJwks(document), kid);
}
async function checkSessionInProcess(service: SignInService, origin: string, token: string, claims: IdentityClaims): Promise<IdentityVerification> {
    let answer: unknown;
    try {
        answer = await service.checkSession({ claims, origin: new URL(origin).origin, token });
    }
    catch (error) {
        return { error, status: "unavailable" };
    }
    return sessionCheckOutcome(answer, claims);
}
async function checkSessionOverHttp(authBaseUrl: string, origin: string, token: string, claims: IdentityClaims): Promise<IdentityVerification> {
    let response;
    try {
        response = await fetch(new URL("/session/check", authBaseUrl), {
            headers: { Authorization: `Bearer ${token}`, Origin: new URL(origin).origin },
            method: "POST",
            signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
        });
    }
    catch (error) {
        return { error, status: "unavailable" };
    }
    const denied = response.status === 401;
    if (!denied && !response.ok) {
        return unavailable(`Auth revocation check failed with status ${response.status}.`);
    }
    let answer: unknown;
    try {
        if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
            throw new Error(`Auth revocation ${denied ? "denial" : "success"} response was not JSON.`);
        }
        answer = JSON.parse(await readBoundedResponseText(response, SESSION_CHECK_BODY_MAX_BYTES, "Auth verifier response"));
    }
    catch (error) {
        return denied ? { error, status: "unavailable" } : unavailable("Auth revocation check returned an invalid response.");
    }
    const status = isPlainObject(answer) ? answer.status : undefined;
    if (denied && status !== "login_required") {
        return unavailable("Auth revocation check returned an unrecognized denial response.");
    }
    if (!denied && status !== "active") {
        return unavailable("Auth revocation check returned an invalid success response.");
    }
    return sessionCheckOutcome(answer, claims);
}
/** What the verifier asks the session check about a token whose claims and signature verified. */
export type SessionCheckRequest = {
    /** Includes `sid`, the sign-in session behind the token. */
    claims: IdentityClaims;
    /** The app origin the token was issued for. */
    origin: string;
    token: string;
};
/** The session check's answer: the JSON body `POST /session/check` returns. */
export type SessionCheckAnswer = {
    aliases: string[];
    status: "active";
    subject: string;
} | {
    reason: "expired" | "invalid_token" | "revoked";
    status: "login_required";
};
/**
 * A sign-in service running in the same process. A method that throws makes
 * the verifier unavailable, as an unreachable service over HTTP does.
 */
export type SignInService = {
    /** The key document the service publishes at `/.well-known/jwks.json`. */
    jwks(): unknown;
    checkSession(request: SessionCheckRequest): SessionCheckAnswer | Promise<SessionCheckAnswer>;
};
/** Which sign-in service a token must come from, and which providers it may name. */
export type IdentityVerifierOptions = {
    /** The sign-in service origin, which is also the token issuer. Defaults to `NOOK_AUTH_BASE_URL`. */
    authBaseUrl?: string;
    env?: NodeJS.ProcessEnv;
    /** The `nook_provider` values this install accepts. A token naming any other is invalid. */
    providers: readonly string[];
    /** Ask this service directly instead of fetching the key document and calling `/session/check`. */
    signInService?: SignInService;
};
export async function verifyIdentityTokenOutcome({ authBaseUrl, env = process.env, origin, providers, signInService, token }: IdentityVerifierOptions & {
    origin: string;
    token: string | null | undefined;
}): Promise<IdentityVerification> {
    if (!token || typeof token !== "string") {
        return { reason: "missing-token", status: "invalid" };
    }
    const configuredBaseUrl = authBaseUrl ?? authBaseUrlFromEnv(env);
    if (!configuredBaseUrl) {
        return { error: new Error("Sign-in is not configured. Set NOOK_AUTH_BASE_URL to the sign-in service origin."), status: "unavailable" };
    }
    try {
        const baseUrl = configuredBaseUrl.replace(/\/+$/g, "");
        new URL(baseUrl);
        const parts = token.split(".");
        if (parts.length !== 3) {
            return { reason: "malformed-token", status: "invalid" };
        }
        const header = decodeBase64UrlJson(parts[0] ?? "");
        if (header?.alg !== "ES256" ||
            typeof header.kid !== "string" ||
            !header.kid ||
            header.kid.length > JWKS_MAX_KID_LENGTH) {
            return { reason: "invalid-header", status: "invalid" };
        }
        const claims = decodeBase64UrlJson(parts[1] ?? "");
        if (!claims || !hasValidIdentityClaims(claims, origin, baseUrl, providers)) {
            return { reason: "invalid-claims", status: "invalid" };
        }
        const jwk = signInService
            ? await signingJwkFromService(signInService, header.kid)
            : await resolveSigningJwk(baseUrl, header.kid);
        if (!jwk) {
            return { reason: "unknown-kid", status: "invalid" };
        }
        const valid = await verifySignature(jwk, Buffer.from(parts[2] ?? "", "base64url"), `${parts[0]}.${parts[1]}`);
        if (!valid) {
            return { reason: "invalid-signature", status: "invalid" };
        }
        return signInService
            ? checkSessionInProcess(signInService, origin, token, claims)
            : checkSessionOverHttp(baseUrl, origin, token, claims);
    }
    catch (error) {
        if (error instanceof VerifierUnavailableError) {
            return { error, status: "unavailable" };
        }
        return { reason: "invalid-token", status: "invalid" };
    }
}
export async function verifyIdentityToken(options: IdentityVerifierOptions & {
    origin: string;
    token: string | null | undefined;
}): Promise<SignedInAuth | null> {
    const verification = await verifyIdentityTokenOutcome(options);
    if (verification.status === "unavailable") {
        throw verification.error instanceof Error
            ? verification.error
            : new Error(String(verification.error));
    }
    return verification.status === "verified" ? verification.auth : null;
}
export async function authOutcomeFromUrl({ acceptUrlToken = false, allowGuestOverride = false, authBaseUrl = authBaseUrlFromEnv(), defaultAuth = createSignedOutAuth(), onError, origin, providers, signInService, url, token = acceptUrlToken ? url.searchParams.get("nook_token") : null }: Omit<IdentityVerifierOptions, "env"> & {
    /** Only private file downloads accept `nook_token` in the URL. An image or link cannot send a header, and URLs can appear in logs and Referer headers. */
    acceptUrlToken?: boolean;
    allowGuestOverride?: boolean;
    defaultAuth?: Auth;
    onError?: (error: unknown) => void | Promise<void>;
    origin: string;
    url: URL;
    token?: string | null;
}): Promise<AuthOutcome> {
    const guestName = allowGuestOverride
        ? (url.searchParams.get("nook_guest") ?? url.searchParams.get("guest"))
        : null;
    const fallbackAuth = guestName ? createGuestAuth(guestName) : defaultAuth;
    if (!acceptUrlToken && url.searchParams.has("nook_token")) {
        return { auth: createSignedOutAuth(), status: "invalid-token" };
    }
    if (token === null) {
        return { auth: fallbackAuth, status: "no-token" };
    }
    const verification = await verifyIdentityTokenOutcome({ authBaseUrl, origin, providers, signInService, token });
    if (verification.status === "verified") {
        return { auth: verification.auth, status: "verified" };
    }
    if (verification.status === "unavailable") {
        try {
            await onError?.(verification.error);
        }
        catch {
            // A failing observability hook must not alter authorization behavior.
        }
        return { auth: createSignedOutAuth(), status: "verifier-unavailable" };
    }
    return { auth: createSignedOutAuth(), status: "invalid-token" };
}
export function authOutcomeAllowsAccess(outcome: AuthOutcome, policy: "public" | "whitelist"): boolean {
    return outcome.status === "verified" || (policy === "public" && outcome.status === "no-token");
}
export async function authFromUrl(options: Omit<IdentityVerifierOptions, "env"> & {
    acceptUrlToken?: boolean;
    allowGuestOverride?: boolean;
    defaultAuth?: Auth;
    onError?: (error: unknown) => void | Promise<void>;
    origin: string;
    url: URL;
}): Promise<Auth> {
    return (await authOutcomeFromUrl(options)).auth;
}
export { clearGuestSessionCookie, createGuestSession, guestSessionCookieName, isSameOriginGuestRequest, navigationCarriesGuestCookie, verifyGuestSession, verifyGuestSessionInTransaction, type GuestSessionVerification } from "./guest-session.js";
export { authenticateWebSocket } from "./websocket-auth.js";
