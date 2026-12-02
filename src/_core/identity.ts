// Identity shapes and guest helpers shared by the server verifier and the
// browser client. Browser-safe: no Buffer, no Node imports.
import { parseIdentitySubject } from "./identity-subject.js";
import { isPlainObject, type JsonRecord } from "./json.js";
/** Stable user subjects issued by the sign-in service. */
export const STABLE_USER_SUBJECT_PATTERN: RegExp = /^usr_[A-Za-z0-9_-]{16,}$/;
const IDENTITY_PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
type AuthProfile = {
    subject?: string;
    identityAliases?: string[];
    displayName: string;
    email?: string;
    emailVerified?: boolean;
    picture?: string;
};
export type SignedOutAuth = AuthProfile & {
    userId: null;
    isAuthenticated: false;
    isGuest: false;
    isSignedIn: false;
    provider: null;
};
export type GuestAuth = AuthProfile & {
    userId: string;
    isAuthenticated: false;
    isGuest: true;
    isSignedIn: false;
    provider: "guest";
};
export type SignedInAuth = AuthProfile & {
    userId: string;
    isAuthenticated: true;
    isGuest: false;
    isSignedIn: true;
    /** The `nook_provider` claim of the identity token. Never `guest`. */
    provider: string;
};
/** The resolved end user an app handler sees as `ctx.auth`. */
export type Auth = SignedOutAuth | GuestAuth | SignedInAuth;
/** The JWT claims the sign-in service puts in an identity token. */
export interface IdentityClaims {
    iss?: string;
    aud?: string;
    sub?: string;
    iat?: number;
    exp?: number;
    jti?: string;
    pairwise_sub?: string;
    nook_sub?: string;
    /** How the account signs in, such as `local`. Prefixes `userId`, `subject` and the aliases. */
    nook_provider?: string;
    /** The sign-in session behind the refresh token. Revoking that token ends the session. */
    sid?: string;
    identity_version?: number;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
    [claim: string]: unknown;
}
export function toGuestName(name: string | null | undefined): string {
    return (String(name ?? "local")
        .replace(/^guest:/, "")
        .trim()
        .replace(/[^a-zA-Z0-9_.-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .toLowerCase() || "local");
}
export function toDisplayName(name: string | null | undefined): string {
    return toGuestName(name)
        .split(/[-_\s.]+/)
        .filter(Boolean)
        .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
        .join(" ");
}
/** Creates a named identity for local development, not a protected guest session. */
export function createGuestAuth(name: string | null | undefined): GuestAuth {
    const guestName = toGuestName(name);
    return {
        displayName: toDisplayName(guestName),
        isAuthenticated: false,
        isGuest: true,
        isSignedIn: false,
        provider: "guest",
        userId: `guest:${guestName}`
    };
}
export function createSignedOutAuth(): SignedOutAuth {
    return {
        displayName: "Signed out",
        isAuthenticated: false,
        isGuest: false,
        isSignedIn: false,
        provider: null,
        userId: null
    };
}
export function isGuestAuth(auth: Auth): auth is GuestAuth {
    return auth.isGuest;
}
export function isSignedInAuth(auth: Auth): auth is SignedInAuth {
    return auth.isSignedIn;
}
export function requireSignedIn(auth: Auth): SignedInAuth {
    if (!auth.isSignedIn) {
        throw new Error("Sign in to continue.");
    }
    return auth;
}
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]{1,65536}$/;
function decodeBase64Url(value: string) {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}
/** Decode one base64url JWT segment as a JSON object, or null when it is not one. */
export function decodeBase64UrlJson(value: string): JsonRecord | null {
    if (!BASE64URL_SEGMENT.test(value)) {
        return null;
    }
    try {
        const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(value)));
        return isPlainObject(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}
/** Read the claims segment of an identity token without verifying its signature. */
export function decodeIdentityClaims(idToken: string | null | undefined): IdentityClaims | null {
    if (typeof idToken !== "string" || !idToken || idToken.length > 65_536) {
        return null;
    }
    const parts = idToken.split(".");
    return parts.length === 3 ? decodeBase64UrlJson(parts[1] ?? "") : null;
}
/** A `nook_provider` claim value: lowercase letters, digits and dashes, and never `guest`. */
export function parseIdentityProvider(value: unknown): string | null {
    return typeof value === "string" && value !== "guest" && IDENTITY_PROVIDER_PATTERN.test(value) ? value : null;
}
/** The `userId` and `subject` of a signed-in account, and the form of each identity alias. */
export function accountIdentityId(provider: string, subject: string): string {
    return `${provider}:${subject}`;
}
/** The stable `usr_` subject inside verified claims, or undefined when absent. */
export function stableSubjectFromClaims(claims: IdentityClaims | null): string | undefined {
    const subject = parseIdentitySubject(claims?.identity_version === 2 ? claims.nook_sub : undefined);
    return subject && STABLE_USER_SUBJECT_PATTERN.test(subject) ? subject : undefined;
}
