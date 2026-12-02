// Shared module-level singletons and cross-cutting helpers used by both the
// transport and auth concerns. Kept in one module so the live auth state and
// listener set are not duplicated and to avoid import cycles between
// transport.ts and auth.ts.
import { parseIdentitySubject } from "../_core/identity-subject.js";
import { STABLE_USER_SUBJECT_PATTERN, accountIdentityId, createGuestAuth, createSignedOutAuth as createSignedOutIdentity, decodeIdentityClaims, parseIdentityProvider, type Auth, type GuestAuth, type IdentityClaims, type SignedInAuth, type SignedOutAuth } from "../_core/identity.js";
export { createGuestAuth, decodeIdentityClaims };
import type { JsonRecord } from "../_core/json.js";
export type { IdentityClaims };
declare global {
    interface Window {
        __NOOK_AUTH__?: Record<string, unknown>;
        __NOOK_BASE_PATH__?: unknown;
    }
}
export const AUTH_STORAGE_KEY = "nook_identity";
export const PKCE_STORAGE_KEY = "nook_sign_in_pkce";
export const AUTH_RESUME_STORAGE_KEY = "nook_sign_in_resume_attempt";
export const GUEST_UPGRADE_STORAGE_KEY = "nook_guest_upgrade";
export const PKCE_MAX_AGE_MS: number = 10 * 60 * 1000;
export const encoder: TextEncoder = new TextEncoder();
let auth = createInitialAuth();
let authToken = "";
let authResumeStarted = false;
const authListeners = new Set<(value: AuthValue) => void>();
/** The client auth state while the browser starts or restores its session. */
export type AuthValue = Auth & {
    error?: string;
    isLoading: boolean;
    requireSignIn: boolean;
};
export function getAuth(): AuthValue {
    return auth;
}
export function setAuth(value: AuthValue): void {
    auth = value;
}
export function setAuthToken(value: string): void {
    authToken = value;
}
export function getAuthResumeStarted(): boolean {
    return authResumeStarted;
}
export function setAuthResumeStarted(value: boolean): void {
    authResumeStarted = value;
}
export function addAuthListener(listener: (value: AuthValue) => void): void {
    authListeners.add(listener);
}
export function removeAuthListener(listener: (value: AuthValue) => void): void {
    authListeners.delete(listener);
}
export function emitAuth(): void {
    for (const listener of authListeners) {
        listener(auth);
    }
}
function normalizeBasePathValue(value: unknown) {
    const clean = String(value ?? "").replace(/\/+$/g, "");
    return clean === "/" ? "" : clean;
}
export function basePath(): string {
    return normalizeBasePathValue(window.__NOOK_BASE_PATH__ ?? "");
}
export function authConfig(): Record<string, unknown> {
    return window.__NOOK_AUTH__ ?? {};
}
export function createSignedOutAuth(isLoading: boolean = false): AuthValue {
    return {
        ...createSignedOutIdentity(),
        isLoading,
        requireSignIn: typeof window !== "undefined" && authConfig().requireSignIn === true
    };
}
export function browserStorage(): Storage | null {
    if (typeof window === "undefined") {
        return null;
    }
    try {
        return window.localStorage;
    }
    catch {
        return null;
    }
}
export function browserSessionStorage(): Storage | null {
    if (typeof window === "undefined") {
        return null;
    }
    try {
        return window.sessionStorage;
    }
    catch {
        return null;
    }
}
export function currentGuestName(): string | null {
    if (typeof window === "undefined" || authConfig().allowGuestOverride !== true) {
        return null;
    }
    return new URLSearchParams(window.location.search).get("nook_guest");
}
// True when session setup finished, no auth error is showing, a guest or
// account identity exists, and the app's sign-in policy is met.
export function canAccessApp(): boolean {
    return (!auth.isLoading &&
        !auth.error &&
        auth.userId !== null &&
        (!auth.requireSignIn || auth.isSignedIn));
}
export function parseJson(value: string | null): unknown {
    try {
        return JSON.parse(value as string);
    }
    catch {
        return null;
    }
}
/**
 * When a token expires on this device's clock: when this browser stored it
 * plus its lifetime. The token's `exp` uses the sign-in service's clock, and a device
 * clock that runs fast or slow would end the token too early or too late.
 * Without a stored time, it falls back to `exp`.
 */
export function tokenExpiresAt(claims: IdentityClaims | null, receivedAt?: unknown): number | null {
    if (typeof claims?.exp !== "number") {
        return null;
    }
    return typeof claims.iat === "number" && typeof receivedAt === "number" && Number.isFinite(receivedAt)
        ? receivedAt + (claims.exp - claims.iat) * 1000
        : claims.exp * 1000;
}
// Drop a stored identity that failed validation. A storage failure still fails
// closed because the caller returns no user either way.
function forgetStoredIdentity(storage: Storage) {
    try {
        storage.removeItem(AUTH_STORAGE_KEY);
    }
    catch {
        // Ignored; see above.
    }
}
interface StoredIdentityResult {
    expired?: boolean;
    token?: string;
    userId: string | null;
}
export function readStoredIdentity({ allowExpired = false }: {
    allowExpired?: boolean;
} = {}): StoredIdentityResult {
    const storage = browserStorage();
    if (!storage) {
        return { userId: null };
    }
    let raw = null;
    try {
        raw = storage.getItem(AUTH_STORAGE_KEY);
    }
    catch {
        return { userId: null };
    }
    if (!raw) {
        return { userId: null };
    }
    const parsed = parseJson(raw) as JsonRecord | null;
    if (!parsed || typeof parsed !== "object") {
        forgetStoredIdentity(storage);
        return { userId: null };
    }
    const token = typeof parsed.token === "string" ? parsed.token : undefined;
    const claims = decodeIdentityClaims(token);
    if (!claims) {
        forgetStoredIdentity(storage);
        return { userId: null };
    }
    if (parsed.version !== 1) {
        forgetStoredIdentity(storage);
        return { userId: null };
    }
    const tokenIdentity = accountIdentityFromToken(token);
    if (!tokenIdentity) {
        forgetStoredIdentity(storage);
        return { userId: null };
    }
    if (parsed.userId !== tokenIdentity.subject || typeof parsed.requestPii !== "boolean" || typeof parsed.receivedAt !== "number" || !Number.isFinite(parsed.receivedAt)) {
        forgetStoredIdentity(storage);
        return { userId: null };
    }
    const expiresAt = tokenExpiresAt(claims, parsed.receivedAt);
    const expired = expiresAt !== null && expiresAt <= Date.now();
    if (expired && !allowExpired) {
        return { expired, userId: null };
    }
    return {
        expired,
        token,
        userId: tokenIdentity.subject
    };
}
export function storedAuthToken(): string {
    return authToken;
}
export function identityIdFromTokenResponse(token: Record<string, unknown>): string | null {
    const value = token.subject ?? token.pairwise_sub;
    return parseIdentitySubject(value);
}
function accountIdentityFromClaims(claims: IdentityClaims | null): AccountIdentity | null {
    if (!claims) {
        return null;
    }
    const subject = parseIdentitySubject(claims.nook_sub);
    const pairwiseSub = parseIdentitySubject(claims.pairwise_sub);
    const provider = parseIdentityProvider(claims.nook_provider);
    return claims.identity_version === 2 &&
        subject &&
        STABLE_USER_SUBJECT_PATTERN.test(subject) &&
        pairwiseSub &&
        provider
        ? { pairwiseSub, provider, subject, userId: accountIdentityId(provider, subject) }
        : null;
}
interface AccountIdentity {
    pairwiseSub: string;
    provider: string;
    /** The bare `usr_` subject. */
    subject: string;
    /** The `userId` the server gives this account. */
    userId: string;
}
export function accountIdentityFromToken(token: string | null | undefined): AccountIdentity | null {
    return accountIdentityFromClaims(decodeIdentityClaims(token));
}
export function createAccountAuthFromToken(token: string | null | undefined): AuthValue | null {
    const claims = decodeIdentityClaims(token);
    const identity = accountIdentityFromClaims(claims);
    if (!claims || !identity) {
        return null;
    }
    const displayName = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : "User";
    return {
        displayName,
        email: typeof claims.email === "string" ? claims.email : undefined,
        emailVerified: typeof claims.email_verified === "boolean" ? claims.email_verified : undefined,
        identityAliases: [accountIdentityId(identity.provider, identity.pairwiseSub)],
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        isLoading: false,
        picture: typeof claims.picture === "string" ? claims.picture : undefined,
        provider: identity.provider,
        requireSignIn: typeof window !== "undefined" && authConfig().requireSignIn === true,
        subject: identity.userId,
        userId: identity.userId
    };
}
/** A wire or session auth payload with the exact flag combination for its provider. */
export function isAuthIdentity(value: unknown): value is GuestAuth | SignedInAuth {
    if (!value || typeof value !== "object") {
        return false;
    }
    const auth = value as JsonRecord;
    if (typeof auth.userId !== "string" || !auth.userId || !hasValidAuthProfile(auth)) {
        return false;
    }
    return auth.provider === "guest"
        ? auth.isGuest === true && auth.isSignedIn === false && auth.isAuthenticated === false
        : typeof auth.provider === "string" &&
            auth.provider !== "" &&
            auth.isGuest === false &&
            auth.isSignedIn === true &&
            auth.isAuthenticated === true;
}
/** A signed-out payload: null user and provider, every flag false. Servers send it on revalidation. */
export function isSignedOutAuth(value: unknown): value is SignedOutAuth {
    if (!value || typeof value !== "object") {
        return false;
    }
    const auth = value as JsonRecord;
    return (auth.userId === null &&
        auth.provider === null &&
        auth.isGuest === false &&
        auth.isSignedIn === false &&
        auth.isAuthenticated === false &&
        hasValidAuthProfile(auth));
}
function hasValidAuthProfile(auth: JsonRecord) {
    if (typeof auth.displayName !== "string") {
        return false;
    }
    for (const field of ["email", "picture", "subject"]) {
        if (auth[field] !== undefined && typeof auth[field] !== "string") {
            return false;
        }
    }
    if (auth.emailVerified !== undefined && typeof auth.emailVerified !== "boolean") {
        return false;
    }
    if (auth.identityAliases !== undefined &&
        (!Array.isArray(auth.identityAliases) ||
            !auth.identityAliases.every((id) => typeof id === "string"))) {
        return false;
    }
    return true;
}
export function createInitialAuth(): AuthValue {
    readStoredIdentity();
    return createSignedOutAuth(typeof window !== "undefined");
}
