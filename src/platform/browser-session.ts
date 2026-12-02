import { clearHostCookie, hostCookie, readHostCookie } from "./cookies.js";
import { hashSecret, newSecret } from "./credentials.js";
import type { Account, BrowserSession, IdentityStore } from "./stores.js";

/** The one cookie that says who uses the browser on a platform origin: the console, the sign-in pages, the CLI sign-in approval. */
export const BROWSER_SESSION_COOKIE = "nook_session";
export const BROWSER_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Starts a session for the account; send `setCookie` as a Set-Cookie header of the response. */
export function startBrowserSession(identity: IdentityStore, accountId: string, now = Date.now()): { session: BrowserSession; setCookie: string } {
    const token = newSecret();
    const session = identity.createBrowserSession({ tokenHash: hashSecret(token), accountId, expiresAt: now + BROWSER_SESSION_MAX_AGE_SECONDS * 1000 });
    return { session, setCookie: hostCookie(BROWSER_SESSION_COOKIE, token, { maxAgeSeconds: BROWSER_SESSION_MAX_AGE_SECONDS }) };
}

/**
 * The person behind the request's session cookie, or null. It says who, not that the person meant this request:
 * a route that changes anything also requires `isSameOriginRequest`. A `__Host-` cookie belongs to one host,
 * so when the origins are split, each host has its own session.
 */
export function readBrowserSession(identity: IdentityStore, request: Request, now = Date.now()): { session: BrowserSession; account: Account } | null {
    const token = readHostCookie(request, BROWSER_SESSION_COOKIE);
    return token ? identity.findBrowserSession(hashSecret(token), now) : null;
}

/** Revokes the request's session, if any, and returns the Set-Cookie value that deletes the cookie. */
export function endBrowserSession(identity: IdentityStore, request: Request, now = Date.now()): string {
    const current = readBrowserSession(identity, request, now);
    if (current) {
        identity.revokeBrowserSession(current.session.id, now);
    }
    return clearHostCookie(BROWSER_SESSION_COOKIE);
}
