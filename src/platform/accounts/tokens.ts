import { createHmac, createPublicKey, randomUUID, sign, timingSafeEqual, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { SessionCheckAnswer, SessionCheckRequest, SignInService } from "../../auth.js";
import { hashSecret, newSecret } from "../credentials.js";
import type { PlatformServices } from "../module.js";
import type { Account, SignInSession } from "../stores.js";

export const PROVIDER = "local";
export const ID_TOKEN_SECONDS = 60 * 60;
export const SIGN_IN_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

// A refresh token is `<session id><nonce><mac>`. The fixed-length tail lets any genuine token, however old, name its session,
// so presenting one that was already rotated away ends that session. The store keeps only the current and the previous hash.
const NONCE_CHARS = 22;
const MAC_CHARS = 43;

type Claims = Record<string, unknown>;

function base64UrlJson(value: unknown): string {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function parseSegment(segment: string | undefined): Claims | null {
    try {
        const value: unknown = JSON.parse(Buffer.from(segment ?? "", "base64url").toString("utf8"));
        return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Claims : null;
    }
    catch {
        return null;
    }
}

export type SignInTokens = ReturnType<typeof createSignInTokens>;

/** Identity tokens, refresh tokens and the session check, shared by the HTTP endpoints and `services.signIn`. */
export function createSignInTokens(services: PlatformServices) {
    const { identity, secrets } = services;
    const issuer = services.config.origins.signIn;
    const refreshKey = services.platform.putSecretIfAbsent("refresh_token_secret", newSecret());
    const verifyKeys = new Map<string, KeyObject>(secrets.publishedKeys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" })]));

    const pairwiseSub = (accountId: string, origin: string) =>
        `ps_${createHmac("sha256", secrets.pairwiseSecret).update(`${accountId}\n${origin}`).digest("base64url")}`;

    const refreshMac = (sessionId: string, nonce: string) =>
        createHmac("sha256", refreshKey).update(`${sessionId}.${nonce}`).digest("base64url");

    function newRefreshToken(sessionId: string): string {
        const nonce = newSecret(16);
        return `${sessionId}${nonce}${refreshMac(sessionId, nonce)}`;
    }

    /** The session a refresh token was issued for, or null when the token is not one this server made. */
    function refreshTokenSession(token: string): string | null {
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(token) || token.length <= NONCE_CHARS + MAC_CHARS) {
            return null;
        }
        const sessionId = token.slice(0, -(NONCE_CHARS + MAC_CHARS));
        const nonce = token.slice(sessionId.length, -MAC_CHARS);
        const expected = Buffer.from(refreshMac(sessionId, nonce));
        const actual = Buffer.from(token.slice(-MAC_CHARS));
        return actual.length === expected.length && timingSafeEqual(actual, expected) ? sessionId : null;
    }

    /** Starts a sign-in session and returns it with its first refresh token. */
    function startSession(input: { accountId: string; clientId: string; pii: boolean }, now = Date.now()): { session: SignInSession; refreshToken: string } {
        // The token embeds the session id, which the store assigns, so the session starts with a hash nobody holds.
        const placeholder = hashSecret(newSecret());
        const session = identity.createSignInSession({ ...input, refreshHash: placeholder, expiresAt: now + SIGN_IN_SESSION_MS });
        const refreshToken = newRefreshToken(session.id);
        if (!identity.rotateRefreshToken(session.id, placeholder, hashSecret(refreshToken), now)) {
            throw new Error("A new sign-in session could not take its refresh token.");
        }
        return { session, refreshToken };
    }

    function issueIdToken(account: Account, session: SignInSession, origin: string, now = Date.now()): { idToken: string; pairwiseSub: string } {
        const iat = Math.floor(now / 1000);
        const pairwise = pairwiseSub(account.id, origin);
        const claims: Claims = {
            iss: issuer,
            aud: `origin:${origin}`,
            sub: pairwise,
            iat,
            exp: iat + ID_TOKEN_SECONDS,
            jti: randomUUID(),
            identity_version: 2,
            nook_provider: PROVIDER,
            nook_sub: account.id,
            pairwise_sub: pairwise,
            sid: session.id
        };
        if (session.pii) {
            claims.name = account.displayName ?? account.login;
            if (account.email) {
                claims.email = account.email;
                claims.email_verified = account.emailVerified;
            }
        }
        const input = `${base64UrlJson({ alg: "ES256", kid: secrets.signingKey.kid, typ: "JWT" })}.${base64UrlJson(claims)}`;
        const signature = sign("sha256", Buffer.from(input), { key: secrets.signingKey.privateKey, dsaEncoding: "ieee-p1363" });
        return { idToken: `${input}.${signature.toString("base64url")}`, pairwiseSub: pairwise };
    }

    /** The claims of an identity token this server signed, or null. Expiry is left to the caller. */
    function readOwnToken(token: string): Claims | null {
        const parts = token.split(".");
        const header = parts.length === 3 ? parseSegment(parts[0]) : null;
        const key = header?.alg === "ES256" && typeof header.kid === "string" ? verifyKeys.get(header.kid) : undefined;
        try {
            return key && verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url")) ? parseSegment(parts[1]) : null;
        }
        catch {
            return null;
        }
    }

    /** One answer for both callers: the in-process verifier and `POST /session/check`. It trusts nothing it did not sign. */
    function checkSession({ origin, token }: Pick<SessionCheckRequest, "origin" | "token">, now = Date.now()): SessionCheckAnswer {
        const denied = (reason: "expired" | "invalid_token" | "revoked"): SessionCheckAnswer => ({ status: "login_required", reason });
        const claims = typeof token === "string" ? readOwnToken(token) : null;
        const appOrigin = URL.parse(origin)?.origin;
        if (!claims || !appOrigin || appOrigin === "null" || claims.iss !== issuer || claims.aud !== `origin:${appOrigin}` || claims.nook_provider !== PROVIDER || typeof claims.sid !== "string") {
            return denied("invalid_token");
        }
        if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) {
            return denied("expired");
        }
        const session = identity.getSignInSession(claims.sid);
        if (!session || session.accountId !== claims.nook_sub || session.clientId !== `origin:${appOrigin}`) {
            return denied("invalid_token");
        }
        if (session.revokedAt !== null) {
            return denied("revoked");
        }
        if (session.expiresAt <= now) {
            return denied("expired");
        }
        const account = identity.getAccount(session.accountId);
        if (!account) {
            return denied("revoked");
        }
        return { status: "active", subject: `${PROVIDER}:${account.id}`, aliases: [`${PROVIDER}:${pairwiseSub(account.id, appOrigin)}`] };
    }

    const service: SignInService = {
        jwks: () => ({ keys: secrets.publishedKeys }),
        checkSession: (request) => checkSession(request)
    };

    return { service, checkSession, issueIdToken, startSession, newRefreshToken, refreshTokenSession, pairwiseSub };
}
