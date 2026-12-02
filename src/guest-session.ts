import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const CREDENTIAL_PATTERN = /^v1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
const TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/;
function canonicalOrigin(origin: string): string {
    const url = new URL(origin);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
        throw new Error("Guest sessions require an HTTP or HTTPS origin.");
    }
    return url.origin;
}
function validateAppId(appId: string): void {
    if (!appId || appId.includes("\0")) {
        throw new Error("Guest sessions require an app id.");
    }
}
function tokenHash(scope: GuestSessionScope, credential: string): string {
    validateAppId(scope.appId);
    return createHash("sha256")
        .update(`nook-guest-session-v1\0${scope.appId}\0${canonicalOrigin(scope.origin)}\0${credential}`)
        .digest("hex");
}
import type { IncomingHttpHeaders } from "node:http";
import type { GuestAuth } from "./_core/index.js";
import type { AppReadTransaction, AppStore, StoredGuestSession } from "./database/store.js";
type GuestSessionScope = {
    appId: string;
    origin: string;
};
type GuestSessionCookieOptions = GuestSessionScope & {
    basePath?: string;
};
type GuestSessionRequest = GuestSessionScope & {
    cookie?: string;
    now?: number;
};
type CookieCredential = {
    status: "missing" | "invalid";
} | {
    credential: string;
    sessionId: string;
    status: "present";
};
export type GuestSessionVerification = {
    auth: GuestAuth;
    session: StoredGuestSession;
    status: "verified";
} | {
    session: StoredGuestSession;
    status: "upgraded";
} | {
    status: "missing" | "invalid";
};
export function guestSessionCookieName({ appId, origin }: GuestSessionScope): string {
    validateAppId(appId);
    const normalizedOrigin = canonicalOrigin(origin);
    const suffix = createHash("sha256")
        .update(`${appId}\0${normalizedOrigin}`)
        .digest("hex")
        .slice(0, 24);
    const prefix = normalizedOrigin.startsWith("https:") ? "__Host-" : "";
    return `${prefix}nook_guest_${suffix}`;
}
function cookiePath(basePath = "") {
    if (!basePath || basePath === "/") {
        return "/";
    }
    if (!basePath.startsWith("/") || /[^!-~]|[;,\\"?#]/.test(basePath)) {
        throw new Error("Guest session cookie paths must be absolute URL paths.");
    }
    return basePath.replace(/\/+$/, "") || "/";
}
function sessionCookie(options: GuestSessionCookieOptions, credential: string, expiresAt: string, maxAge: number): string {
    const secure = canonicalOrigin(options.origin).startsWith("https:");
    const path = cookiePath(options.basePath);
    if (secure && path !== "/") {
        throw new Error("HTTPS guest sessions require a dedicated origin with a root cookie path.");
    }
    // __Host- prevents sibling apps from setting this cookie with a parent Domain.
    return `${guestSessionCookieName(options)}=${credential}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}; Expires=${new Date(expiresAt).toUTCString()}${secure ? "; Secure" : ""}`;
}
function sessionAuth(userId: string): GuestAuth {
    return {
        displayName: "Guest",
        isAuthenticated: false,
        isGuest: true,
        isSignedIn: false,
        provider: "guest",
        userId
    };
}
/** Persist the session before sending its cookie. No session secret goes into app data. */
export function createGuestSession(options: GuestSessionCookieOptions & {
    now?: number;
}): {
    auth: GuestAuth;
    cookie: string;
    session: StoredGuestSession;
} {
    const sessionId = randomBytes(16).toString("base64url");
    const credential = `v1.${sessionId}.${randomBytes(32).toString("base64url")}`;
    const userId = `guest:${randomBytes(24).toString("base64url")}`;
    const expiresAt = new Date((options.now ?? Date.now()) + SESSION_MAX_AGE_SECONDS * 1000).toISOString();
    const session = {
        expiresAt,
        origin: canonicalOrigin(options.origin),
        sessionId,
        tokenHash: tokenHash(options, credential),
        userId
    };
    return {
        auth: sessionAuth(userId),
        cookie: sessionCookie(options, credential, expiresAt, SESSION_MAX_AGE_SECONDS),
        session
    };
}
export function clearGuestSessionCookie(options: GuestSessionCookieOptions): string {
    return sessionCookie(options, "", "1970-01-01T00:00:00.000Z", 0);
}
function cookieCredential(options: GuestSessionRequest): CookieCredential {
    if (!options.cookie) {
        return { status: "missing" };
    }
    if (options.cookie.length > 32 * 1024) {
        return { status: "invalid" };
    }
    const name = guestSessionCookieName(options);
    let credential: string | undefined;
    for (const part of options.cookie.split(";")) {
        const separator = part.indexOf("=");
        if (separator < 0 || part.slice(0, separator).trim() !== name) {
            continue;
        }
        // Reject duplicate names so a Domain cookie cannot replace the host cookie.
        if (credential !== undefined) {
            return { status: "invalid" };
        }
        credential = part.slice(separator + 1).trim();
    }
    if (credential === undefined) {
        return { status: "missing" };
    }
    const match = CREDENTIAL_PATTERN.exec(credential);
    return match?.[1]
        ? { credential, sessionId: match[1], status: "present" }
        : { status: "invalid" };
}
/** Upgraded sessions prove a previous transfer, but must never authorize app requests. */
export async function verifyGuestSessionInTransaction({ tx, ...options }: GuestSessionRequest & {
    tx: Pick<AppReadTransaction, "getGuestSession">;
}): Promise<GuestSessionVerification> {
    const parsed = cookieCredential(options);
    if (parsed.status !== "present") {
        return parsed;
    }
    const session = await tx.getGuestSession(parsed.sessionId);
    const expiresAt = session ? Date.parse(session.expiresAt) : NaN;
    if (!session ||
        session.sessionId !== parsed.sessionId ||
        session.origin !== canonicalOrigin(options.origin) ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= (options.now ?? Date.now()) ||
        !TOKEN_HASH_PATTERN.test(session.tokenHash) ||
        !timingSafeEqual(Buffer.from(session.tokenHash, "hex"), Buffer.from(tokenHash(options, parsed.credential), "hex"))) {
        return { status: "invalid" };
    }
    if (session.upgradedTo !== undefined) {
        return { session, status: "upgraded" };
    }
    return { auth: sessionAuth(session.userId), session, status: "verified" };
}
export async function verifyGuestSession({ store, ...options }: GuestSessionRequest & {
    store: AppStore;
}): Promise<GuestSessionVerification> {
    const parsed = cookieCredential(options);
    if (parsed.status !== "present") {
        return parsed;
    }
    return store.read(options.appId, (tx) => verifyGuestSessionInTransaction({ ...options, tx }));
}
function headerValue(headers: Headers | IncomingHttpHeaders, name: string): string | null | undefined {
    if (headers instanceof Headers) {
        return headers.get(name) ?? undefined;
    }
    const value = headers[name];
    return Array.isArray(value) ? null : value;
}
/**
 * True for a top-level browser navigation that would carry this app's
 * SameSite=Strict guest cookie if the browser had one. Only then can a page
 * response start a new guest session: on a cross-site navigation the browser
 * holds the cookie back, and a new cookie would replace the guest's identity.
 * Requests without Fetch Metadata (crawlers, old browsers) also return false.
 */
export function navigationCarriesGuestCookie(headers: Headers | IncomingHttpHeaders): boolean {
    const site = headerValue(headers, "sec-fetch-site");
    return (headerValue(headers, "sec-fetch-mode") === "navigate" &&
        headerValue(headers, "sec-fetch-dest") === "document" &&
        (site === "same-origin" || site === "same-site" || site === "none"));
}
/** Check cookie-auth reads, writes, and WebSocket handshakes, including GET endpoints. */
export function isSameOriginGuestRequest({ headers, origin }: {
    headers: Headers | IncomingHttpHeaders;
    origin: string;
}): boolean {
    let expectedOrigin;
    try {
        expectedOrigin = canonicalOrigin(origin);
    }
    catch {
        return false;
    }
    const requestOrigin = headerValue(headers, "origin");
    const fetchSite = headerValue(headers, "sec-fetch-site");
    if (requestOrigin === null || fetchSite === null) {
        return false;
    }
    if (fetchSite && fetchSite !== "same-origin") {
        return false;
    }
    if (requestOrigin !== undefined) {
        return requestOrigin === expectedOrigin;
    }
    return fetchSite === "same-origin";
}
