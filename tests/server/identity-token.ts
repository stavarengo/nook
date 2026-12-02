// Mints ES256 identity tokens and a matching JWKS for the auth stand-in. The
// claim shape follows what dist/auth.js accepts; it is not the server's sign-in service.
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { installStandIn, jsonResponse, type RecordedRequest } from "../helpers/fetch.ts";

export const SUBJECT = "usr_abcdefghijklmnop";
export const PAIRWISE = "ps_pairwise1";
// Not `local`, so a verifier that still hard-codes one provider fails these tests.
export const PROVIDER = "example-idp";
export const PROVIDERS = [PROVIDER];

export type SigningKey = { kid: string; privateKey: KeyObject; jwk: Record<string, string> };

export function signingKey(kid: string): SigningKey {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const { crv, kty, x, y } = publicKey.export({ format: "jwk" });
    return { kid, privateKey, jwk: { alg: "ES256", crv: String(crv), kid, kty: String(kty), use: "sig", x: String(x), y: String(y) } };
}

const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export function mintToken(key: SigningKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
    const signingInput = `${segment({ alg: "ES256", kid: key.kid, typ: "JWT", ...header })}.${segment(claims)}`;
    const signature = sign("sha256", Buffer.from(signingInput), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
    return `${signingInput}.${signature.toString("base64url")}`;
}

export function validClaims(authBaseUrl: string, origin: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        aud: `origin:${origin}`,
        email: "ada@example.com",
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 600,
        identity_version: 2,
        iss: authBaseUrl,
        nook_provider: PROVIDER,
        nook_sub: SUBJECT,
        name: " Ada ",
        pairwise_sub: PAIRWISE,
        picture: "https://example.com/ada.png",
        sid: "sess_ada1",
        ...overrides
    };
}

export const activeSession = (): Response => jsonResponse({ aliases: [`${PROVIDER}:${PAIRWISE}`], status: "active", subject: `${PROVIDER}:${SUBJECT}` });

/**
 * Serves `/.well-known/jwks.json` and `/session/check` for one auth base URL.
 * `sessionCheck` answers the revocation call; the default says the session is active.
 */
export function installAuthStandIn(authBaseUrl: string, { jwks, jwksResponse, sessionCheck = activeSession }: {
    jwks?: unknown;
    jwksResponse?: () => Response;
    sessionCheck?: (request: RecordedRequest) => Response;
}): { requests: RecordedRequest[]; restore: () => void } {
    const base = new URL(authBaseUrl);
    return installStandIn((request) => {
        if (request.url.host !== base.host) return undefined;
        if (request.url.pathname === "/.well-known/jwks.json") return jwksResponse ? jwksResponse() : jsonResponse(jwks);
        if (request.url.pathname === "/session/check") return sessionCheck(request);
        return undefined;
    });
}
