// Bounded parser for the ES256 JWKS document the runtime fetches from the auth
// service. Rejects anything outside the exact key shape the runtime signs with.
import { isPlainObject } from "./json.js";
export const JWKS_MAX_KEYS = 32;
export const JWKS_MAX_KEY_FIELDS = 16;
export const JWKS_MAX_ROOT_FIELDS = 8;
export const JWKS_MAX_KID_LENGTH = 128;
export type RuntimeEs256Jwk = {
    alg: "ES256";
    crv: "P-256";
    kid: string;
    kty: "EC";
    use?: "sig";
    x: string;
    y: string;
};
export function parseRuntimeEs256Jwks(value: unknown): RuntimeEs256Jwk[] {
    if (!isPlainObject(value) || Object.keys(value).length > JWKS_MAX_ROOT_FIELDS) {
        throw new Error("JWKS document was not a bounded object.");
    }
    const rawKeys = value.keys;
    if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > JWKS_MAX_KEYS) {
        throw new Error("JWKS document did not contain a bounded signing-key set.");
    }
    const seenKids = new Set();
    return rawKeys.map((candidate) => {
        if (!isPlainObject(candidate) ||
            Object.keys(candidate).length > JWKS_MAX_KEY_FIELDS ||
            candidate.kty !== "EC" ||
            candidate.crv !== "P-256" ||
            candidate.alg !== "ES256" ||
            (candidate.use !== undefined && candidate.use !== "sig") ||
            typeof candidate.kid !== "string" ||
            candidate.kid.length === 0 ||
            candidate.kid.length > JWKS_MAX_KID_LENGTH ||
            typeof candidate.x !== "string" ||
            typeof candidate.y !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(candidate.x) ||
            !/^[A-Za-z0-9_-]{43}$/.test(candidate.y) ||
            seenKids.has(candidate.kid)) {
            throw new Error("JWKS document contained an invalid signing key.");
        }
        seenKids.add(candidate.kid);
        return {
            alg: "ES256",
            crv: "P-256",
            kid: candidate.kid,
            kty: "EC",
            ...(candidate.use === "sig" ? { use: "sig" } : {}),
            x: candidate.x,
            y: candidate.y
        };
    });
}
