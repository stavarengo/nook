// Identity / auth state machine: sign-in through the configured sign-in service
// (PKCE create/exchange/callback), guest mode, session resume, storage
// persistence, the public auth API, the SignIn component and the useAuth hook.
import { h } from "preact";
import type { ComponentChildren, VNode } from "preact";
import { useEffect, useState } from "preact/hooks";
import { isExactLoopbackHostname } from "../_core/url-policy.js";
import { AUTH_RESUME_STORAGE_KEY, AUTH_STORAGE_KEY, GUEST_UPGRADE_STORAGE_KEY, PKCE_MAX_AGE_MS, PKCE_STORAGE_KEY, addAuthListener, canAccessApp, authConfig, basePath, browserSessionStorage, browserStorage, accountIdentityFromToken, createAccountAuthFromToken, createSignedOutAuth, currentGuestName, decodeIdentityClaims, emitAuth, encoder, getAuth, identityIdFromTokenResponse, isAuthIdentity, parseJson, readStoredIdentity, removeAuthListener, setAuth, setAuthToken, setAuthResumeStarted, getAuthResumeStarted, storedAuthToken, tokenExpiresAt } from "./internal.js";
import type { AuthValue } from "./internal.js";
import type { JsonRecord } from "../_core/json.js";
import { navigate } from "./router.js";
import { connect, disconnect, reconnect, reconnectDelayMs, reconnectLater, reconnectNow, refreshSocketToken, resetConnectionRecovery, resetQueryCacheAfterAuthChange } from "./transport.js";
let authInitPromise: Promise<void> | null = null;
let authInitialized = false;
let authRevision = 0;
let authController: AbortController | null = null;
let pendingGuestUpgrade: PendingGuestUpgrade | null = null;
let signOutPending = false;
// Automatic retries after a session check could not reach Nook.
let authRetryAttempts = 0;
let authRetryTimer: ReturnType<typeof setTimeout> | null = null;
let refreshInFlight: Promise<RefreshOutcome> | null = null;
const TOKEN_RESPONSE_MAX_BYTES = 64 * 1024;
// Refresh an account token this long before it expires.
const TOKEN_REFRESH_AHEAD_MS = 5 * 60 * 1000;
const TOKEN_REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,256}$/;
const TOKEN_RESPONSE_MAX_CHUNKS = 1024;
const TOKEN_RESPONSE_TIMEOUT_MS = 5_000;
const OAUTH_CALLBACK_PARAMETERS = ["code", "state", "error", "error_description", "error_uri"];
type TokenResponseBodyErrorKind = "invalid" | "size" | "timeout";
type RefreshGrant = {
    authBaseUrl: string;
    clientId: string;
    refreshToken: string;
};
type PendingGuestUpgrade = {
    expiresIn: unknown;
    guestUserId: string | null;
    refresh?: RefreshGrant;
    requestPii: boolean;
    returnTo: string;
    token: string;
};
type ResolvedSignInOptions = {
    authBaseUrl: string;
    callbackPath: string;
    clientId: string;
    redirectUri: string;
    returnTo: string;
};
type PkceTransaction = {
    createdAt: number;
    guestUserId: string | null;
    options: ResolvedSignInOptions;
    requestPii: boolean;
    state: string;
    verifier: string;
    version: 1;
};
type OAuthCallback = {
    kind: "malformed";
} | {
    code: string;
    kind: "success";
    state: string;
} | {
    error: string;
    kind: "error";
    state: string;
};
type SessionOperation = "session" | "upgrade" | "sign-out";
class TokenResponseBodyError extends Error {
    kind: TokenResponseBodyErrorKind;
    constructor(kind: TokenResponseBodyErrorKind) {
        super(kind);
        this.kind = kind;
    }
}
class TerminalTokenResponseError extends Error {
}
/** Nook or the network could not answer. The session itself may be fine. */
function transientAuthError(message: string) {
    return Object.assign(new Error(message), { transient: true });
}
function isTransientAuthError(error: unknown): boolean {
    if (!error || typeof error !== "object" || error instanceof SupersededAuthError) {
        return false;
    }
    if ("transient" in error && error.transient === true) {
        return true;
    }
    if ("status" in error && typeof error.status === "number") {
        return error.status === 408 || error.status === 429 || error.status >= 500;
    }
    // A timeout, or a browser lock that could not be granted.
    return "name" in error && (error.name === "AbortError" || error.name === "TimeoutError");
}
function parseRefreshGrant(value: unknown): RefreshGrant | undefined {
    if (!value || typeof value !== "object") {
        return undefined;
    }
    const candidate = value as JsonRecord;
    if (typeof candidate.authBaseUrl !== "string" ||
        typeof candidate.clientId !== "string" ||
        typeof candidate.refreshToken !== "string" ||
        !REFRESH_TOKEN_PATTERN.test(candidate.refreshToken) ||
        candidate.clientId !== `origin:${window.location.origin}`) {
        return undefined;
    }
    try {
        const signInOrigin = new URL(candidate.authBaseUrl);
        if ((signInOrigin.protocol !== "https:" &&
            !(signInOrigin.protocol === "http:" && isExactLoopbackHostname(signInOrigin.hostname))) ||
            !isConfiguredAuthBaseUrl(candidate.authBaseUrl)) {
            return undefined;
        }
    }
    catch {
        return undefined;
    }
    return {
        authBaseUrl: candidate.authBaseUrl,
        clientId: candidate.clientId,
        refreshToken: candidate.refreshToken
    };
}
/**
 * The refresh grant stored with the account token, if any. A grant this page may
 * not use, such as one from another sign-in address, is dropped without being sent.
 */
function readRefreshGrant() {
    const storage = browserStorage();
    try {
        const stored = parseJson(storage?.getItem(AUTH_STORAGE_KEY) ?? null);
        if (!stored || typeof stored !== "object" || !("refresh" in stored)) {
            return undefined;
        }
        const grant = parseRefreshGrant(stored.refresh);
        if (!grant) {
            const { refresh: _refresh, ...identity } = stored;
            storage?.setItem(AUTH_STORAGE_KEY, JSON.stringify(identity));
        }
        return grant;
    }
    catch {
        return undefined;
    }
}
/** Revokes a refresh token at the sign-in service. Best effort: sign-out does not wait for it. */
function revokeRefreshGrant(grant: RefreshGrant | undefined) {
    if (!grant || typeof fetch !== "function") {
        return;
    }
    void fetch(new URL("/revoke", grant.authBaseUrl), {
        body: new URLSearchParams({ client_id: grant.clientId, token: grant.refreshToken }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        keepalive: true,
        method: "POST"
    }).catch(() => undefined);
}
// A token's expiry on this device's clock (see `tokenExpiresAt`), and its lifetime.
function tokenTiming(token: string | undefined) {
    const claims = decodeIdentityClaims(token);
    let stored: unknown;
    try {
        stored = parseJson(browserStorage()?.getItem(AUTH_STORAGE_KEY) ?? null);
    }
    catch {
        stored = null;
    }
    const receivedAt = stored && typeof stored === "object" && "token" in stored && stored.token === token &&
        "receivedAt" in stored
        ? stored.receivedAt
        : undefined;
    const expiresAt = tokenExpiresAt(claims, receivedAt);
    if (expiresAt === null || !claims) {
        return null;
    }
    const lifetimeMs = typeof claims.iat === "number" && typeof claims.exp === "number"
        ? (claims.exp - claims.iat) * 1000
        : TOKEN_REFRESH_AHEAD_MS * 2;
    return { expiresAt, lifetimeMs };
}
// True in the last five minutes of a token's life, or the last half of a short one.
function tokenNeedsRefresh(token: string | undefined): boolean {
    const timing = tokenTiming(token);
    return (timing !== null &&
        timing.expiresAt - Date.now() <= Math.min(TOKEN_REFRESH_AHEAD_MS, timing.lifetimeMs / 2));
}
function tokenExpired(token: string | undefined): boolean {
    const timing = tokenTiming(token);
    return timing !== null && timing.expiresAt <= Date.now();
}
class SupersededAuthError extends Error {
    constructor() {
        super("The session changed before sign-in finished.");
    }
}
function assertAuthRevision(revision: number) {
    if (revision !== authRevision) {
        throw new SupersededAuthError();
    }
}
async function requestSession(operation: SessionOperation, token: string | undefined, signal: AbortSignal, guestUserId: string | null = null): Promise<AuthValue> {
    const url = new URL(`${basePath()}/__nook/auth/${operation}`, window.location.origin);
    const guestName = currentGuestName();
    if (guestName !== null) {
        url.searchParams.set("nook_guest", guestName);
    }
    const timeoutSignal = AbortSignal.timeout(30_000);
    const requestSignal = AbortSignal.any([signal, timeoutSignal]);
    const sendRequest = () => fetch(url, {
        ...(operation === "upgrade" ? { body: JSON.stringify({ guestUserId }) } : {}),
        credentials: "same-origin",
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(operation === "upgrade" ? { "Content-Type": "application/json" } : {})
        },
        method: "POST",
        signal: requestSignal
    });
    // Keep concurrent tabs from replacing each other's first guest cookie.
    let response: Response;
    try {
        response =
            typeof navigator !== "undefined" && navigator.locks
                ? await navigator.locks.request(`nook-auth:${basePath()}`, { signal: requestSignal }, sendRequest)
                : await sendRequest();
    }
    catch (error) {
        // fetch() rejects with a TypeError when the network fails.
        if (error instanceof TypeError && !signal.aborted) {
            throw transientAuthError("Could not reach this app. Retrying.");
        }
        throw error;
    }
    if (!response.ok) {
        let message = operation === "upgrade"
            ? `Could not finish sign-in (${response.status}). Retry to keep your work.`
            : operation === "sign-out"
                ? `Could not finish sign-out (${response.status}). Retry to start a new guest session.`
                : `Could not load your session (${response.status}). Try again.`;
        try {
            const bytes = await readTokenResponseBytes(response, requestSignal);
            const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
            if (response.status >= 400 &&
                response.status < 500 &&
                body &&
                typeof body === "object" &&
                "error" in body &&
                typeof body.error === "string" &&
                body.error.length > 0 &&
                body.error.length <= 512) {
                message = body.error;
            }
        }
        catch {
            // Keep the status message when an error body is missing or invalid.
        }
        throw Object.assign(new Error(message), { status: response.status });
    }
    let bytes: Uint8Array;
    try {
        bytes = await readTokenResponseBytes(response, requestSignal);
    }
    catch (error) {
        if (error instanceof TokenResponseBodyError && error.kind === "size") {
            throw new Error("Nook returned an invalid session. Try again.");
        }
        // The connection dropped or stalled while the session arrived.
        throw transientAuthError("Nook stopped answering before the session arrived. Retrying.");
    }
    let body: unknown;
    try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    }
    catch {
        throw new Error("Nook returned an invalid session. Try again.");
    }
    if (!body || typeof body !== "object" || !("auth" in body)) {
        throw new Error("Nook returned an invalid session.");
    }
    const requireSignIn = "requireSignIn" in body && typeof body.requireSignIn === "boolean"
        ? body.requireSignIn
        : getAuth().requireSignIn;
    if (body.auth === null && operation !== "upgrade") {
        return { ...createSignedOutAuth(), requireSignIn };
    }
    if (!isAuthIdentity(body.auth) || (requireSignIn && !body.auth.isSignedIn)) {
        throw new Error("Nook returned an invalid session.");
    }
    return { ...body.auth, isLoading: false, requireSignIn };
}
function clearPendingGuestUpgrade() {
    pendingGuestUpgrade = null;
    try {
        browserSessionStorage()?.removeItem(GUEST_UPGRADE_STORAGE_KEY);
    }
    catch {
        // A blocked storage write must not keep the token active in this page.
    }
}
function storePendingGuestUpgrade(value: PendingGuestUpgrade) {
    pendingGuestUpgrade = value;
    try {
        browserSessionStorage()?.setItem(GUEST_UPGRADE_STORAGE_KEY, JSON.stringify(value));
    }
    catch {
        // The current page can still retry when session storage is unavailable.
    }
}
function readPendingGuestUpgrade(allowExpired = false): PendingGuestUpgrade | null {
    let value: unknown = pendingGuestUpgrade;
    if (!value) {
        try {
            value = parseJson(browserSessionStorage()?.getItem(GUEST_UPGRADE_STORAGE_KEY) ?? null);
        }
        catch {
            return null;
        }
    }
    if (!value || typeof value !== "object") {
        return null;
    }
    const candidate = value as JsonRecord;
    const returnTo = typeof candidate.returnTo === "string" ? normalizeReturnTo(candidate.returnTo) : null;
    if (typeof candidate.token !== "string" ||
        typeof candidate.requestPii !== "boolean" ||
        (candidate.guestUserId !== null && typeof candidate.guestUserId !== "string") ||
        !returnTo ||
        !createAccountAuthFromToken(candidate.token)) {
        clearPendingGuestUpgrade();
        return null;
    }
    const refresh = parseRefreshGrant(candidate.refresh);
    const pending: PendingGuestUpgrade = {
        expiresIn: candidate.expiresIn,
        guestUserId: candidate.guestUserId,
        ...(refresh ? { refresh } : {}),
        requestPii: candidate.requestPii,
        returnTo,
        token: candidate.token
    };
    if (!allowExpired && pendingUpgradeExpired(pending)) {
        throw new Error("Sign-in expired before it finished. Sign in again to keep your work.");
    }
    return pending;
}
function pendingUpgradeExpired(pending: PendingGuestUpgrade): boolean {
    const claims = decodeIdentityClaims(pending.token);
    return typeof claims?.exp === "number" && claims.exp * 1000 <= Date.now();
}
async function finishGuestUpgrade(pending: PendingGuestUpgrade, revision: number, signal: AbortSignal) {
    const auth = await requestSession("upgrade", pending.token, signal, pending.guestUserId);
    assertAuthRevision(revision);
    const identity = accountIdentityFromToken(pending.token);
    if (!identity || !auth.isSignedIn || auth.userId !== identity.userId) {
        throw new Error("Nook returned a different account. Sign-in did not finish.");
    }
    const previous = readRefreshGrant();
    if (previous && previous.refreshToken !== pending.refresh?.refreshToken) {
        revokeRefreshGrant(previous);
    }
    persistIdentity(identity.subject, pending.token, pending.expiresIn, pending.requestPii, pending.refresh);
    setAuthToken(pending.token);
    clearPendingGuestUpgrade();
    clearAuthResumeAttempt();
    resetQueryCacheAfterAuthChange();
    setAuth(auth);
    emitAuth();
    // The server has retired the guest cookie. If the browser could not store
    // the account token, a full navigation would drop it and lock this browser
    // out of the transferred data. Stay on this page with the token in memory.
    if (readStoredIdentity().token !== pending.token) {
        console.error("[nook] Could not store the sign-in. Keep this tab open to stay signed in.");
        navigate(pending.returnTo, { replace: true });
        return;
    }
    window.location.replace(pending.returnTo);
}
function callbackPath() {
    return `${basePath()}/auth/callback`.replace(/\/{2,}/g, "/");
}
function currentRoute() {
    return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}
function normalizeReturnTo(value: string | undefined): string | null {
    if (!value) {
        return null;
    }
    try {
        const parsed = new URL(value, window.location.origin);
        if (parsed.origin !== window.location.origin) {
            return null;
        }
        const route = `${parsed.pathname}${parsed.search}${parsed.hash}`;
        if (!route.startsWith("/") || route.startsWith("//")) {
            return null;
        }
        return route;
    }
    catch {
        return null;
    }
}
function fallbackRoute() {
    return basePath() || "/";
}
function deriveRedirectUri(path: string) {
    return new URL(path, window.location.origin).toString();
}
function deriveClientIdFromRedirectUri(redirectUri: string) {
    return `origin:${new URL(redirectUri).origin}`;
}
/** The sign-in service origin the server put in the page, if any. */
function configuredAuthBaseUrl(): string | undefined {
    const { authBaseUrl } = authConfig();
    return typeof authBaseUrl === "string" && authBaseUrl.trim() ? authBaseUrl.trim() : undefined;
}
/** True when `value` is the sign-in service origin this page is configured with. */
function isConfiguredAuthBaseUrl(value: string): boolean {
    const configured = configuredAuthBaseUrl();
    try {
        return configured !== undefined && new URL(value).href === new URL(configured).href;
    }
    catch {
        return false;
    }
}
function resolveSignInOptions(options: SignInOptions = {}): ResolvedSignInOptions {
    const redirectCallbackPath = options.redirectUri
        ? (() => {
            try {
                const redirect = new URL(options.redirectUri);
                return redirect.origin === window.location.origin
                    ? `${redirect.pathname}${redirect.search}`
                    : null;
            }
            catch {
                return null;
            }
        })()
        : null;
    const resolvedCallbackPath = normalizeReturnTo(options.callbackPath) ?? redirectCallbackPath ?? callbackPath();
    const redirectUri = options.redirectUri ?? deriveRedirectUri(resolvedCallbackPath);
    const authBaseUrl = configuredAuthBaseUrl();
    if (!authBaseUrl) {
        throw new Error("Sign-in is not configured. Set NOOK_AUTH_BASE_URL on the server that serves this app.");
    }
    const requestedReturnTo = normalizeReturnTo(options.returnTo) ?? currentRoute();
    return validateSignInOptions({
        authBaseUrl,
        callbackPath: resolvedCallbackPath,
        clientId: options.clientId ?? deriveClientIdFromRedirectUri(redirectUri),
        redirectUri,
        returnTo: requestedReturnTo === resolvedCallbackPath ? fallbackRoute() : requestedReturnTo
    });
}
function validateSignInOptions(value: ResolvedSignInOptions): ResolvedSignInOptions {
    const signInOrigin = new URL(value.authBaseUrl);
    const redirect = new URL(value.redirectUri);
    if ((signInOrigin.protocol !== "https:" && signInOrigin.protocol !== "http:") ||
        (signInOrigin.protocol === "http:" && !isExactLoopbackHostname(signInOrigin.hostname)) ||
        signInOrigin.username ||
        signInOrigin.password ||
        signInOrigin.pathname !== "/" ||
        signInOrigin.search ||
        signInOrigin.hash) {
        throw new Error("Sign-in service URL must be an absolute HTTP(S) origin without credentials, path, query, or fragment.");
    }
    if ((redirect.protocol !== "https:" && redirect.protocol !== "http:") ||
        (redirect.protocol === "http:" && !isExactLoopbackHostname(redirect.hostname)) ||
        redirect.username ||
        redirect.password ||
        redirect.hash) {
        throw new Error("Sign-in redirect URI must be an absolute HTTP(S) URL without credentials or fragment.");
    }
    if (OAUTH_CALLBACK_PARAMETERS.some((name) => redirect.searchParams.has(name))) {
        throw new Error("Sign-in redirect URI must not use reserved OAuth query parameters.");
    }
    if (!value.clientId || value.clientId.length > 512) {
        throw new Error("Sign-in client ID is invalid.");
    }
    const callback = normalizeReturnTo(value.callbackPath);
    const returnTo = normalizeReturnTo(value.returnTo);
    const redirectRoute = `${redirect.pathname}${redirect.search}`;
    if (!callback ||
        !returnTo ||
        redirect.origin !== window.location.origin ||
        redirectRoute !== callback) {
        throw new Error("Sign-in callback and return routes must stay on the current app origin.");
    }
    return {
        authBaseUrl: signInOrigin.toString().replace(/\/+$/g, ""),
        callbackPath: callback,
        clientId: value.clientId,
        redirectUri: redirect.toString(),
        returnTo
    };
}
function parseStoredPkceTransaction(value: unknown): PkceTransaction | null {
    if (!value || typeof value !== "object") {
        return null;
    }
    const candidate = value as JsonRecord;
    if (candidate.version !== 1) {
        return null;
    }
    const options = candidate.options;
    if (!options || typeof options !== "object") {
        return null;
    }
    const resolved = options as JsonRecord;
    if (typeof candidate.createdAt !== "number" ||
        !Number.isFinite(candidate.createdAt) ||
        candidate.createdAt > Date.now() + 60_000 ||
        typeof candidate.requestPii !== "boolean" ||
        (candidate.guestUserId !== null &&
            typeof candidate.guestUserId !== "string") ||
        typeof candidate.state !== "string" ||
        typeof candidate.verifier !== "string" ||
        typeof resolved.authBaseUrl !== "string" ||
        typeof resolved.callbackPath !== "string" ||
        typeof resolved.clientId !== "string" ||
        typeof resolved.redirectUri !== "string" ||
        typeof resolved.returnTo !== "string") {
        return null;
    }
    if (!/^[A-Za-z0-9._~-]{32,256}$/.test(candidate.state) ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(candidate.verifier)) {
        return null;
    }
    try {
        const validatedOptions = {
            authBaseUrl: resolved.authBaseUrl,
            callbackPath: resolved.callbackPath,
            clientId: resolved.clientId,
            redirectUri: resolved.redirectUri,
            returnTo: resolved.returnTo
        };
        const validated = validateSignInOptions(validatedOptions);
        // A transaction started against another sign-in address, such as one the
        // server configured before it changed, must not send its code there.
        if (!isConfiguredAuthBaseUrl(validated.authBaseUrl)) {
            return null;
        }
        return {
            createdAt: candidate.createdAt,
            guestUserId: candidate.guestUserId,
            options: validated,
            requestPii: candidate.requestPii,
            state: candidate.state,
            verifier: candidate.verifier,
            version: 1
        };
    }
    catch {
        return null;
    }
}
/** The stored sign-in transaction. One this page cannot finish is discarded. */
function readStoredPkceTransaction() {
    const storage = browserSessionStorage();
    try {
        const stored = storage?.getItem(PKCE_STORAGE_KEY) ?? null;
        const transaction = parseStoredPkceTransaction(parseJson(stored));
        if (stored !== null && !transaction) {
            storage?.removeItem(PKCE_STORAGE_KEY);
        }
        return transaction;
    }
    catch {
        return null;
    }
}
function randomString(length = 64) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    const random = crypto.getRandomValues(new Uint8Array(length));
    let value = "";
    for (let index = 0; index < random.length; index += 1) {
        value += chars[random[index] % chars.length];
    }
    return value;
}
function bytesToBase64Url(bytes: Uint8Array) {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function createPkceBundle() {
    const verifier = randomString(64);
    const state = randomString(32);
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
    return {
        challenge: bytesToBase64Url(new Uint8Array(digest)),
        state,
        verifier
    };
}
function createSignInUrl(options: ResolvedSignInOptions, bundle: PkceBundle, requestPii: boolean) {
    const url = new URL("/authorize", options.authBaseUrl);
    url.searchParams.set("client_id", options.clientId);
    url.searchParams.set("redirect_uri", options.redirectUri);
    url.searchParams.set("state", bundle.state);
    url.searchParams.set("code_challenge", bundle.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("pii", String(requestPii));
    return url.toString();
}
function persistIdentity(userId: string, token: string, expiresIn: unknown, requestPii: boolean, refresh: RefreshGrant | undefined) {
    const storage = browserStorage();
    if (!storage) {
        return;
    }
    try {
        storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({
            expiresIn,
            receivedAt: Date.now(),
            ...(refresh ? { refresh } : {}),
            requestPii,
            token,
            userId,
            version: 1
        }));
    }
    catch {
        // Storage persistence is best effort; server auth remains authoritative.
    }
}
function storedIdentityRequestsProfile() {
    const storage = browserStorage();
    if (!storage) {
        return true;
    }
    try {
        const identity = parseJson(storage.getItem(AUTH_STORAGE_KEY));
        return !identity || typeof identity !== "object" || !("requestPii" in identity)
            ? true
            : identity.requestPii !== false;
    }
    catch {
        return true;
    }
}
function clearStoredIdentity() {
    const storage = browserStorage();
    if (!storage) {
        return;
    }
    try {
        revokeRefreshGrant(readRefreshGrant());
        storage.removeItem(AUTH_STORAGE_KEY);
    }
    catch {
        // Ignore storage failures; reconnecting as guest is still safe.
    }
}
function clearAuthResumeAttempt() {
    const storage = browserSessionStorage();
    if (!storage) {
        return;
    }
    try {
        storage.removeItem(AUTH_RESUME_STORAGE_KEY);
    }
    catch {
        // Ignore storage failures; resume attempts are best effort.
    }
}
function clearSignInTransaction() {
    const storage = browserSessionStorage();
    let transaction: PkceTransaction | null = null;
    try {
        transaction = parseStoredPkceTransaction(parseJson(storage?.getItem(PKCE_STORAGE_KEY) ?? null));
        storage?.removeItem(PKCE_STORAGE_KEY);
    }
    catch {
        // Session storage can be disabled by the browser.
    }
    if (parseCallback(window.location.href, transaction) &&
        (window.location.pathname === callbackPath() ||
            (transaction && isExactStoredCallback(window.location.href, transaction)))) {
        clearCallbackParams();
    }
}
function parseCallback(url: string = window.location.href, transaction: PkceTransaction | null = readStoredPkceTransaction()): OAuthCallback | null {
    const parsed = new URL(url);
    // Apps can use code, state, and error as their own query parameters. Only
    // the default callback route or a stored sign-in route belongs to OAuth.
    if (parsed.pathname !== callbackPath() &&
        (!transaction || parsed.pathname !== new URL(transaction.options.redirectUri).pathname)) {
        return null;
    }
    const code = parsed.searchParams.get("code");
    const error = parsed.searchParams.get("error");
    const state = parsed.searchParams.get("state");
    if (code === null && error === null && state === null) {
        return null;
    }
    if (!state ||
        state.length > 256 ||
        Boolean(code) === Boolean(error) ||
        (code !== null && code.length > 4096) ||
        (error !== null && error.length > 256)) {
        return { kind: "malformed" };
    }
    return code ? { code, kind: "success", state } : { error: error!, kind: "error", state };
}
function clearCallbackParams(url: string = window.location.href) {
    const next = new URL(url);
    for (const name of OAUTH_CALLBACK_PARAMETERS) {
        next.searchParams.delete(name);
    }
    window.history.replaceState({}, "", next.toString());
}
function isExactStoredCallback(url: string, transaction: PkceTransaction): boolean {
    const actual = new URL(url);
    const expected = new URL(transaction.options.redirectUri);
    for (const parameter of OAUTH_CALLBACK_PARAMETERS) {
        actual.searchParams.delete(parameter);
    }
    return (actual.origin === expected.origin &&
        actual.pathname === expected.pathname &&
        actual.searchParams.toString() === expected.searchParams.toString() &&
        actual.hash === expected.hash);
}
function readTokenResponseChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
    if (signal.aborted) {
        return Promise.reject(new TokenResponseBodyError("timeout"));
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            reject(new TokenResponseBodyError("timeout"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        reader
            .read()
            .then((result) => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        }, () => {
            if (!settled) {
                settled = true;
                reject(new TokenResponseBodyError("invalid"));
            }
        })
            .finally(() => signal.removeEventListener("abort", onAbort));
    });
}
async function readTokenResponseBytes(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > TOKEN_RESPONSE_MAX_BYTES)) {
        void response.body?.cancel("token response too large").catch(() => undefined);
        throw new TokenResponseBodyError("size");
    }
    if (!response.body) {
        return new Uint8Array();
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(TOKEN_RESPONSE_MAX_BYTES);
    let chunks = 0;
    let size = 0;
    let complete = false;
    try {
        while (true) {
            const { done, value } = await readTokenResponseChunk(reader, signal);
            if (done) {
                complete = true;
                return bytes.slice(0, size);
            }
            chunks += 1;
            if (chunks > TOKEN_RESPONSE_MAX_CHUNKS || size + value.byteLength > bytes.byteLength) {
                throw new TokenResponseBodyError("size");
            }
            bytes.set(value, size);
            size += value.byteLength;
        }
    }
    catch (error) {
        throw error instanceof TokenResponseBodyError ? error : new TokenResponseBodyError("invalid");
    }
    finally {
        if (!complete) {
            try {
                void reader.cancel("invalid token response").catch(() => undefined);
            }
            catch {
                // A hostile source cannot prevent lock release with a throwing cancel hook.
            }
        }
        try {
            reader.releaseLock();
        }
        catch {
            // Native cancellation settles pending read requests before returning.
        }
    }
}
async function exchangeCode({ code, codeVerifier, options }: {
    code: string;
    codeVerifier: string;
    options: ResolvedSignInOptions;
}): Promise<JsonRecord> {
    const body = new URLSearchParams({
        client_id: options.clientId,
        code,
        code_verifier: codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: options.redirectUri
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TOKEN_RESPONSE_TIMEOUT_MS);
    try {
        let response: Response;
        try {
            response = await fetch(new URL("/token", options.authBaseUrl), {
                body,
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded"
                },
                method: "POST",
                signal: controller.signal
            });
        }
        catch {
            throw new Error(controller.signal.aborted
                ? "Sign-in token exchange timed out."
                : "Sign-in token exchange was unavailable.");
        }
        let bytes: Uint8Array;
        try {
            bytes = await readTokenResponseBytes(response, controller.signal);
        }
        catch (error) {
            const kind = error instanceof TokenResponseBodyError ? error.kind : "invalid";
            controller.abort();
            const message = kind === "timeout"
                ? "Sign-in token exchange timed out."
                : kind === "size"
                    ? "Sign-in token response exceeded the size limit."
                    : "Sign-in token response could not be read.";
            throw response.ok ? new TerminalTokenResponseError(message) : new Error(message);
        }
        if (!response.ok) {
            throw new Error(`Sign-in token exchange failed (${response.status}).`);
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        }
        catch {
            throw new TerminalTokenResponseError("Sign-in token response was not valid UTF-8 JSON.");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new TerminalTokenResponseError("Sign-in token response was malformed.");
        }
        return parsed as JsonRecord;
    }
    finally {
        clearTimeout(timeout);
    }
}
async function handleSignInCallback(revision: number, signal: AbortSignal): Promise<JsonRecord | null> {
    const parsedPkce = readStoredPkceTransaction();
    const callback = parseCallback(window.location.href, parsedPkce);
    if (!callback) {
        return null;
    }
    // Clear the callback parameters here. Otherwise every reload and retry sees
    // the same code and state, throws again, and never starts a guest session.
    if (!parsedPkce) {
        window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
        clearCallbackParams();
        throw new Error("Missing sign-in verifier. Start sign-in again.");
    }
    if (Date.now() - parsedPkce.createdAt > PKCE_MAX_AGE_MS) {
        window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
        clearCallbackParams();
        throw new Error("Sign-in verifier expired. Start sign-in again.");
    }
    // These callbacks cannot be redeemed. Drop the URL parameters so a retry
    // starts a session instead of throwing again. Keep the sign-in transaction:
    // a forged or misrouted callback must not cancel the real one.
    const rejectCallback = (message: string): never => {
        clearCallbackParams();
        throw new Error(message);
    };
    if (!isExactStoredCallback(window.location.href, parsedPkce)) {
        throw rejectCallback("Sign-in callback route mismatch.");
    }
    if (callback.kind === "malformed") {
        throw rejectCallback("Malformed sign-in callback.");
    }
    if (parsedPkce.state !== callback.state) {
        throw rejectCallback("Sign-in state mismatch.");
    }
    if (callback.kind === "error") {
        const returnTo = parsedPkce.options.returnTo;
        window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
        clearCallbackParams();
        window.location.replace(returnTo);
        return null;
    }
    const clearTerminalTokenResponse = () => {
        window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
        clearCallbackParams();
    };
    let token: JsonRecord;
    try {
        token = await exchangeCode({
            code: callback.code,
            codeVerifier: parsedPkce.verifier,
            options: parsedPkce.options
        });
        assertAuthRevision(revision);
    }
    catch (error) {
        assertAuthRevision(revision);
        if (error instanceof TerminalTokenResponseError) {
            clearTerminalTokenResponse();
        }
        throw error;
    }
    if (!token || typeof token.id_token !== "string") {
        clearTerminalTokenResponse();
        throw new Error("Sign-in token response was missing identity claims.");
    }
    const tokenIdentity = accountIdentityFromToken(token.id_token);
    const localAuth = createAccountAuthFromToken(token.id_token);
    const responsePairwiseSub = identityIdFromTokenResponse({ pairwise_sub: token.pairwise_sub });
    const responseSubject = identityIdFromTokenResponse({ subject: token.subject });
    const responseMatches = tokenIdentity !== null &&
        responsePairwiseSub === tokenIdentity.pairwiseSub &&
        responseSubject === tokenIdentity.subject;
    if (!localAuth || !tokenIdentity || !responseMatches) {
        clearTerminalTokenResponse();
        throw new Error("Sign-in token response did not match the trusted sign-in service.");
    }
    const refresh = parseRefreshGrant({
        authBaseUrl: parsedPkce.options.authBaseUrl,
        clientId: parsedPkce.options.clientId,
        refreshToken: token.refresh_token
    });
    const pending: PendingGuestUpgrade = {
        expiresIn: token.expires_in,
        guestUserId: parsedPkce.guestUserId,
        ...(refresh ? { refresh } : {}),
        requestPii: parsedPkce.requestPii,
        returnTo: parsedPkce.options.returnTo,
        token: token.id_token
    };
    storePendingGuestUpgrade(pending);
    window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
    clearCallbackParams();
    await finishGuestUpgrade(pending, revision, signal);
    return token;
}
/**
 * - `refreshed`: storage and this tab hold a new token.
 * - `unavailable`: the sign-in service could not be reached. Try again later.
 * - `rejected`: the refresh token no longer works. The account must sign in again.
 * - `none`: there is no refresh token.
 */
type RefreshOutcome = "refreshed" | "unavailable" | "rejected" | "none";
export interface SignInOptions {
    callbackPath?: string;
    clientId?: string;
    redirectUri?: string;
    requestPii?: boolean;
    returnTo?: string;
}
export interface PkceBundle {
    challenge: string;
    state: string;
    verifier: string;
}
/**
 * Gets a new account token from the sign-in service with the stored refresh token, with
 * no redirect. Tabs take turns through a lock, and a tab that waited reads the
 * token the other tab stored. `rejectedToken` is a token the server refused:
 * it is refreshed even when it does not look expired.
 */
export function refreshAccountToken(rejectedToken?: string): Promise<RefreshOutcome> {
    refreshInFlight ??= requestTokenRefresh(rejectedToken).finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}
async function requestTokenRefresh(rejectedToken: string | undefined): Promise<RefreshOutcome> {
    const refresh = async (): Promise<RefreshOutcome> => {
        const stored = readStoredIdentity({ allowExpired: true });
        if (!stored.token || !stored.userId) {
            return "none";
        }
        if (!stored.expired && !tokenNeedsRefresh(stored.token) && stored.token !== rejectedToken) {
            // Another tab refreshed while this one waited for the lock.
            adoptRefreshedToken(stored.token);
            return "refreshed";
        }
        const grant = readRefreshGrant();
        if (!grant) {
            return "none";
        }
        let body: JsonRecord;
        try {
            const signal = AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS);
            const response = await fetch(new URL("/token", grant.authBaseUrl), {
                body: new URLSearchParams({
                    client_id: grant.clientId,
                    grant_type: "refresh_token",
                    refresh_token: grant.refreshToken
                }),
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                method: "POST",
                signal
            });
            if (response.status === 400 || response.status === 401) {
                void response.body?.cancel().catch(() => undefined);
                forgetRefreshGrant(grant);
                return "rejected";
            }
            if (!response.ok) {
                void response.body?.cancel().catch(() => undefined);
                return "unavailable";
            }
            const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readTokenResponseBytes(response, signal)));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return "unavailable";
            }
            body = parsed;
        }
        catch {
            return "unavailable";
        }
        const token = typeof body.id_token === "string" ? body.id_token : null;
        const identity = accountIdentityFromToken(token);
        if (!token ||
            !identity ||
            identity.userId !== accountIdentityFromToken(stored.token)?.userId ||
            !createAccountAuthFromToken(token) ||
            identityIdFromTokenResponse({ subject: body.subject }) !== identity.subject ||
            identityIdFromTokenResponse({ pairwise_sub: body.pairwise_sub }) !== identity.pairwiseSub) {
            // A sign-in service that returns another account must not sign this tab in as it.
            forgetRefreshGrant(grant);
            return "rejected";
        }
        if (readRefreshGrant()?.refreshToken !== grant.refreshToken) {
            // Signed out, or another account signed in, while the request ran.
            // Writing this token back would undo that.
            return "none";
        }
        // A sign-in service that rotates refresh tokens has already retired the
        // one just sent, so it is replaced, never revoked.
        const next = typeof body.refresh_token === "string" && REFRESH_TOKEN_PATTERN.test(body.refresh_token)
            ? { ...grant, refreshToken: body.refresh_token }
            : grant;
        persistIdentity(identity.subject, token, body.expires_in, storedIdentityRequestsProfile(), next);
        adoptRefreshedToken(token);
        return "refreshed";
    };
    try {
        // A frozen tab can hold the lock. Waiting is bounded, then this tab tries later.
        return typeof navigator !== "undefined" && navigator.locks
            ? await navigator.locks.request(`nook-auth-refresh:${basePath()}`, { signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS * 2) }, refresh)
            : await refresh();
    }
    catch {
        return "unavailable";
    }
}
/** This tab starts using a newer token of the account it already shows. */
function adoptRefreshedToken(token: string) {
    const auth = getAuth();
    if (!auth.isSignedIn || auth.userId !== accountIdentityFromToken(token)?.userId || storedAuthToken() === token) {
        return;
    }
    setAuthToken(token);
    refreshSocketToken(token);
}
/** Drops a refresh token the sign-in service refused, and keeps the account token. */
function forgetRefreshGrant(grant: RefreshGrant) {
    const storage = browserStorage();
    try {
        const stored = parseJson(storage?.getItem(AUTH_STORAGE_KEY) ?? null);
        if (stored &&
            typeof stored === "object" &&
            "refresh" in stored &&
            parseRefreshGrant(stored.refresh)?.refreshToken === grant.refreshToken) {
            const { refresh: _refresh, ...identity } = stored;
            storage?.setItem(AUTH_STORAGE_KEY, JSON.stringify(identity));
        }
    }
    catch {
        // The sign-in service refuses this token anyway.
    }
}
/** True when this tab's account token expires soon and should be refreshed before use. */
export function accountTokenNeedsRefresh(): boolean {
    return tokenNeedsRefresh(storedAuthToken());
}
/**
 * Refreshes this tab's account token when it expires soon. While the token
 * still works, the refresh runs in the background and the caller does not
 * wait for the sign-in service. Returns a failure only when the token has already
 * expired, because a socket would refuse it.
 */
export async function refreshAccountTokenIfNeeded(): Promise<"unavailable" | "rejected" | undefined> {
    if (!accountTokenNeedsRefresh()) {
        return undefined;
    }
    if (!tokenExpired(storedAuthToken())) {
        void refreshAccountToken();
        return undefined;
    }
    const outcome = await refreshAccountToken();
    if (outcome === "refreshed" || !tokenExpired(storedAuthToken())) {
        return undefined;
    }
    return outcome === "unavailable" ? "unavailable" : "rejected";
}
// An expired account token with a refresh token gets a new one without the
// sign-in redirect. While the sign-in service is out of reach, no redirect starts.
async function refreshExpiredStoredIdentity() {
    if (getAuthResumeStarted() ||
        currentGuestName() !== null ||
        window.location.pathname === callbackPath() ||
        parseCallback()) {
        return;
    }
    const stored = readStoredIdentity({ allowExpired: true });
    if (!stored.token || !stored.expired || !readRefreshGrant()) {
        return;
    }
    if ((await refreshAccountToken()) === "unavailable") {
        throw transientAuthError("Could not reach Nook to restore your sign-in. Retrying.");
    }
}
function clearAuthRetry() {
    if (authRetryTimer !== null) {
        clearTimeout(authRetryTimer);
        authRetryTimer = null;
    }
}
// A session check that could not reach Nook runs again by itself: after a
// backoff, or as soon as the tab wakes up or goes online.
function scheduleAuthRetry() {
    if (authRetryTimer !== null) {
        return;
    }
    authRetryTimer = setTimeout(() => {
        authRetryTimer = null;
        void retryAuth();
    }, reconnectDelayMs(authRetryAttempts++));
    authRetryTimer.unref?.();
}
/**
 * Runs after the first socket that could not open. That is usually the
 * network, but a browser reports a rejected upgrade the same way. This asks
 * the session route without signing the tab out first. A changed or refused
 * session gets the full recheck. Otherwise the tab keeps its identity and
 * data, and the socket retries after a backoff.
 */
export async function checkSessionAfterHandshakeFailure(): Promise<void> {
    const revision = authRevision;
    const before = getAuth();
    let session: AuthValue;
    try {
        if ((await refreshAccountTokenIfNeeded()) === "unavailable") {
            // The token expired and the sign-in service is out of reach too. Keep waiting.
            reconnectLater();
            return;
        }
        session = await requestSession("session", storedAuthToken() || undefined, new AbortController().signal);
    }
    catch (error) {
        if (revision !== authRevision) {
            return;
        }
        if (isTransientAuthError(error)) {
            reconnectLater();
            return;
        }
        return recheckAuthAfterDisconnect();
    }
    if (revision !== authRevision) {
        return;
    }
    if (session.userId === before.userId && session.isSignedIn === before.isSignedIn) {
        reconnectLater();
        return;
    }
    return recheckAuthAfterDisconnect();
}
function authResumeAttemptKey(identity: ReturnType<typeof readStoredIdentity>): string {
    const claims = decodeIdentityClaims(identity.token);
    return ([identity.userId, claims?.jti, claims?.exp].filter(Boolean).join(":") ||
        identity.token!);
}
function beginStoredSessionResume() {
    if (typeof window === "undefined" || getAuthResumeStarted() || !configuredAuthBaseUrl()) {
        return false;
    }
    if (parseCallback()) {
        return false;
    }
    if (window.location.pathname === callbackPath()) {
        return false;
    }
    if (currentGuestName() !== null) {
        return false;
    }
    const identity = readStoredIdentity({ allowExpired: true });
    if (!identity.token || !identity.expired) {
        return false;
    }
    const claims = decodeIdentityClaims(identity.token);
    if (!claims?.pairwise_sub && !claims?.sub) {
        clearStoredIdentity();
        return false;
    }
    const storage = browserSessionStorage();
    const attemptKey = authResumeAttemptKey(identity);
    try {
        if (storage?.getItem(AUTH_RESUME_STORAGE_KEY) === attemptKey) {
            return false;
        }
        storage?.setItem(AUTH_RESUME_STORAGE_KEY, attemptKey);
    }
    catch {
        // Without sessionStorage, the page navigation below is still safe.
    }
    setAuthResumeStarted(true);
    const revision = authRevision;
    setAuth(createSignedOutAuth(true));
    emitAuth();
    const authOptions = { requestPii: storedIdentityRequestsProfile(), returnTo: currentRoute() };
    void signIn(authOptions).catch((error) => {
        if (revision !== authRevision || error instanceof SupersededAuthError) {
            return;
        }
        console.error("[nook] Session resume failed", error);
        setAuthResumeStarted(false);
        clearStoredIdentity();
        clearAuthResumeAttempt();
        setAuth({ ...createSignedOutAuth(), error: "Could not restore sign-in. Try again." });
        emitAuth();
    });
    return true;
}
// The session this page can start with, without a request: the stored account
// token (refreshed before use when it expired), or the guest session the app
// page shipped (`__NOOK_AUTH__.session`).
// The WebSocket handshake checks it, and a rejected handshake rechecks with
// the session route. Sign-in callbacks, guest upgrades, expired tokens, and
// pages without a shipped session ask the session route first.
function readStartingSession(): { auth: AuthValue; token: string } | null {
    if (typeof window === "undefined" ||
        currentGuestName() !== null ||
        window.location.pathname === callbackPath() ||
        parseCallback() ||
        readPendingGuestUpgrade(true)) {
        return null;
    }
    const stored = readStoredIdentity({ allowExpired: true });
    if (stored.token) {
        // An expired token with a refresh token still starts the page signed in:
        // connect() refreshes it before the socket opens.
        const auth = stored.expired && !readRefreshGrant() ? null : createAccountAuthFromToken(stored.token);
        return auth ? { auth, token: stored.token } : null;
    }
    const session = authConfig().session;
    if (!session || typeof session !== "object" || !("auth" in session)) {
        return null;
    }
    const requireSignIn = authConfig().requireSignIn === true;
    if (session.auth === null) {
        return { auth: createSignedOutAuth(), token: "" };
    }
    if (!isAuthIdentity(session.auth) || !session.auth.isGuest || requireSignIn) {
        return null;
    }
    return { auth: { ...session.auth, isLoading: false, requireSignIn }, token: "" };
}
const startingSession = readStartingSession();
if (startingSession) {
    setAuth(startingSession.auth);
    setAuthToken(startingSession.token);
    authInitialized = true;
}
export function ensureAuthInitialized(): Promise<void> {
    if (authInitialized) {
        return Promise.resolve();
    }
    if (authInitPromise) {
        return authInitPromise;
    }
    const revision = ++authRevision;
    authController = new AbortController();
    const signal = authController.signal;
    setAuthToken("");
    setAuth(createSignedOutAuth(true));
    emitAuth();
    authInitPromise = (async () => {
        // An expired pending upgrade is kept for signIn(), which reuses
        // its guest ID. It must not block the session request, or retryAuth() can
        // never recover and the tab stays locked out until it is closed.
        const pending = readPendingGuestUpgrade(true);
        if (pending && !pendingUpgradeExpired(pending)) {
            await finishGuestUpgrade(pending, revision, signal);
            return;
        }
        await refreshExpiredStoredIdentity();
        assertAuthRevision(revision);
        if (beginStoredSessionResume()) {
            return;
        }
        if (await handleSignInCallback(revision, signal)) {
            return;
        }
        assertAuthRevision(revision);
        let token = readStoredIdentity().token;
        let session: AuthValue;
        try {
            session = await requestSession("session", token, signal);
        }
        catch (error) {
            assertAuthRevision(revision);
            if (!token ||
                !error ||
                typeof error !== "object" ||
                !("status" in error) ||
                error.status !== 401) {
                throw error;
            }
            // The token expired or was revoked after it was read. A refresh tells which.
            const refresh = await refreshAccountToken(token);
            assertAuthRevision(revision);
            if (refresh === "unavailable") {
                throw transientAuthError("Could not reach Nook to check your sign-in. Retrying.");
            }
            const refused = token;
            let next = refresh === "refreshed" ? readStoredIdentity().token : undefined;
            if (refresh === "none" && tokenExpired(token) && beginStoredSessionResume()) {
                return;
            }
            try {
                if (!next) {
                    throw Object.assign(new Error("The session route refused the account token."), { status: 401 });
                }
                session = await requestSession("session", next, signal);
            }
            catch (retryError) {
                assertAuthRevision(revision);
                if (!retryError || typeof retryError !== "object" || !("status" in retryError) || retryError.status !== 401) {
                    throw retryError;
                }
                // Clear only the identity this tab tried. Another tab may have signed
                // in to a different account meanwhile.
                const stored = readStoredIdentity({ allowExpired: true }).token;
                if (stored === refused || stored === next) {
                    clearStoredIdentity();
                }
                next = undefined;
                session = await requestSession("session", undefined, signal);
            }
            token = next;
        }
        assertAuthRevision(revision);
        if (session.isSignedIn) {
            const identity = createAccountAuthFromToken(token);
            if (!identity || identity.userId !== session.userId) {
                throw new Error("Nook returned a different account. Sign in again.");
            }
            setAuthToken(token ?? "");
        }
        authRetryAttempts = 0;
        setAuth(session);
        emitAuth();
    })()
        .catch((error) => {
        if (revision !== authRevision || error instanceof SupersededAuthError) {
            return;
        }
        console.error("[nook] Session failed", error);
        const transient = isTransientAuthError(error);
        setAuth({
            ...createSignedOutAuth(),
            error: error instanceof Error ? error.message : "Could not load your session. Try again."
        });
        emitAuth();
        if (transient) {
            scheduleAuthRetry();
        }
    })
        .finally(() => {
        if (revision === authRevision) {
            authInitialized = true;
        }
    });
    return authInitPromise;
}
export async function recheckAuthAfterDisconnect(): Promise<void> {
    clearAuthRetry();
    authController?.abort();
    authRevision += 1;
    signOutPending = false;
    authInitialized = false;
    authInitPromise = null;
    setAuthResumeStarted(false);
    resetQueryCacheAfterAuthChange();
    disconnect();
    await ensureAuthInitialized();
    void connect();
}
// A failed sign-out leaves signOutPending set until a newer auth attempt starts,
// so Retry finishes the sign-out instead of silently restoring the account.
export async function retryAuth(): Promise<void> {
    resetConnectionRecovery();
    if (signOutPending) {
        return signOut();
    }
    return recheckAuthAfterDisconnect();
}
export function stopAuthAfterConnectionFailure(message: string): void {
    authController?.abort();
    authRevision += 1;
    signOutPending = false;
    authInitialized = true;
    authInitPromise = null;
    setAuthResumeStarted(false);
    setAuthToken("");
    disconnect();
    resetQueryCacheAfterAuthChange();
    setAuth({ ...createSignedOutAuth(), error: message });
    emitAuth();
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", (event) => {
        if (event.key === AUTH_STORAGE_KEY || event.key === null) {
            // Another tab refreshed the token of the account this tab shows. Use it
            // in place. A full recheck would blank this tab's data for nothing.
            if (event.key === AUTH_STORAGE_KEY && event.newValue !== null && !signOutPending) {
                const stored = readStoredIdentity();
                if (stored.token && getAuth().isSignedIn && getAuth().userId === accountIdentityFromToken(stored.token)?.userId) {
                    adoptRefreshedToken(stored.token);
                    return;
                }
            }
            if (event.key === null || event.newValue === null) {
                clearPendingGuestUpgrade();
                clearSignInTransaction();
                clearAuthResumeAttempt();
            }
            signOutPending = false;
            void retryAuth();
        }
    });
    // Keeps a long-lived tab signed in and connected. Timers stop while a
    // laptop sleeps and run late in background tabs, so waking up checks too.
    const wake = () => {
        if (authRetryTimer !== null) {
            // A session check could not reach Nook. Try it now.
            clearAuthRetry();
            void retryAuth();
            return;
        }
        if (!canAccessApp()) {
            return;
        }
        const token = storedAuthToken();
        if (token && tokenNeedsRefresh(token)) {
            void refreshAccountToken().then(() => reconnectNow());
            return;
        }
        reconnectNow();
    };
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            wake();
        }
    });
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") {
                wake();
            }
        });
    }
    const tokenCheck = setInterval(() => {
        const token = storedAuthToken();
        if (canAccessApp() && token && tokenNeedsRefresh(token)) {
            void refreshAccountToken();
        }
    }, 60_000);
    // Node test hosts must still exit. Browsers return a number here.
    tokenCheck.unref?.();
}
export function useAuth(): AuthValue {
    const [value, setValue] = useState(getAuth());
    useEffect(() => {
        addAuthListener(setValue);
        // Auth can change between render and listener registration.
        setValue(getAuth());
        void connect();
        return () => {
            removeAuthListener(setValue);
        };
    }, []);
    return value;
}
export async function signIn(options: SignInOptions = {}): Promise<{
    bundle: PkceBundle;
    url: string;
}> {
    const initialization = getAuthResumeStarted() ? Promise.resolve() : ensureAuthInitialized();
    const revision = authRevision;
    await initialization;
    assertAuthRevision(revision);
    const pending = readPendingGuestUpgrade(true);
    if (getAuth().error && !pending) {
        const session = await requestSession("session", readStoredIdentity().token, new AbortController().signal);
        assertAuthRevision(revision);
        setAuth(session);
        emitAuth();
    }
    const currentAuth = getAuth();
    const guestUserId = pending
        ? pending.guestUserId
        : currentAuth.isGuest
            ? currentAuth.userId
            : null;
    const resolved = resolveSignInOptions(options);
    const bundle = await createPkceBundle();
    assertAuthRevision(revision);
    const requestPii = options.requestPii ?? true;
    const url = createSignInUrl(resolved, bundle, requestPii);
    window.sessionStorage.setItem(PKCE_STORAGE_KEY, JSON.stringify({
        createdAt: Date.now(),
        guestUserId,
        options: resolved,
        requestPii,
        state: bundle.state,
        verifier: bundle.verifier,
        version: 1
    }));
    // The new transaction keeps the guest ID and replaces the previous account token.
    clearPendingGuestUpgrade();
    window.location.assign(url);
    return { bundle, url };
}
export async function signOut(): Promise<void> {
    clearAuthRetry();
    authController?.abort();
    const revision = ++authRevision;
    authController = new AbortController();
    authInitialized = false;
    authInitPromise = null;
    signOutPending = true;
    resetConnectionRecovery();
    setAuthResumeStarted(false);
    setAuthToken("");
    clearStoredIdentity();
    clearPendingGuestUpgrade();
    clearSignInTransaction();
    clearAuthResumeAttempt();
    disconnect();
    resetQueryCacheAfterAuthChange();
    setAuth(createSignedOutAuth(true));
    emitAuth();
    authInitPromise = requestSession("sign-out", undefined, authController.signal)
        .then((session) => {
        assertAuthRevision(revision);
        if (session.isSignedIn) {
            throw new Error("Could not finish sign-out. Try again.");
        }
        signOutPending = false;
        setAuth(session);
        emitAuth();
    })
        .catch((error) => {
        if (revision !== authRevision || error instanceof SupersededAuthError) {
            return;
        }
        setAuth({
            ...createSignedOutAuth(),
            error: error instanceof Error ? error.message : "Could not finish sign-out. Try again."
        });
        emitAuth();
    })
        .finally(() => {
        if (revision === authRevision) {
            authInitialized = true;
        }
    });
    await authInitPromise;
    if (revision === authRevision) {
        reconnect();
    }
}
export function getIdentity(): {
    expired?: boolean;
    token?: string;
    userId: string | null;
} {
    return readStoredIdentity();
}
export interface SignInProps {
    children?: ComponentChildren;
    className?: string;
    clientId?: string;
    callbackPath?: string;
    disabled?: boolean;
    onClick?: (event: {
        defaultPrevented: boolean;
    }) => void;
    redirectUri?: string;
    requestPii?: boolean;
    returnTo?: string;
    type?: string;
    [prop: string]: unknown;
}
export function SignIn({ children = "Sign in", className = "", clientId, callbackPath, disabled, onClick, redirectUri, requestPii: _requestPii, returnTo, type = "button", ...props }: SignInProps = {}): VNode {
    return h("button", {
        className,
        disabled,
        onClick: (event) => {
            onClick?.(event);
            if (event.defaultPrevented || disabled) {
                return;
            }
            void signIn({
                callbackPath,
                clientId,
                redirectUri,
                requestPii: _requestPii,
                returnTo
            }).catch((error) => {
                if (error instanceof SupersededAuthError) {
                    return;
                }
                setAuth({
                    ...getAuth(),
                    error: error instanceof Error ? error.message : "Could not start sign-in."
                });
                emitAuth();
            });
        },
        type,
        ...props
    }, children) as VNode;
}
