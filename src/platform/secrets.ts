import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type JsonWebKey, type KeyObject } from "node:crypto";
import type { PlatformStore } from "./stores.js";

/** The public half as `/.well-known/jwks.json` lists it. */
export type PublicSigningJwk = { kty: "EC"; crv: "P-256"; x: string; y: string; kid: string; alg: "ES256"; use: "sig" };

export type SigningKey = {
    kid: string;
    /** Sign with `crypto.sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" })` for an ES256 JWS. */
    privateKey: KeyObject;
    publicKey: KeyObject;
    publicJwk: PublicSigningJwk;
};

export type PlatformSecrets = {
    /** The key new identity tokens are signed with. */
    signingKey: SigningKey;
    /** Every key the key document publishes, the current one included. */
    publishedKeys: PublicSigningJwk[];
    /** Behind the per-origin subject (`pairwise_sub`). */
    pairwiseSecret: string;
    /** For `encodeCursor` and `decodeCursor` in src/database/cursor.ts. */
    cursorSecret: string;
};

/** RFC 7638 thumbprint, so the key id follows from the key. */
function thumbprint(jwk: JsonWebKey): string {
    const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
    return createHash("sha256").update(canonical).digest("base64url");
}

function generateSigningKey(): { kid: string; privateJwk: string; publicJwk: string } {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" });
    const kid = thumbprint(jwk);
    const publicJwk: PublicSigningJwk = { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y!, kid, alg: "ES256", use: "sig" };
    return { kid, privateJwk: JSON.stringify(jwk), publicJwk: JSON.stringify(publicJwk) };
}

/** Reads the secrets from the store, creating each one the first time. A restart reads back the same values. */
export function loadPlatformSecrets(store: PlatformStore): PlatformSecrets {
    let keys = store.listSigningKeys().filter((key) => key.retiredAt === null);
    if (keys.length === 0) {
        store.insertSigningKey(generateSigningKey());
        keys = store.listSigningKeys().filter((key) => key.retiredAt === null);
    }
    const current = keys[keys.length - 1];
    const privateKey = createPrivateKey({ key: JSON.parse(current.privateJwk) as JsonWebKey, format: "jwk" });
    const newSecret = () => randomBytes(32).toString("base64url");
    return {
        signingKey: {
            kid: current.kid,
            privateKey,
            publicKey: createPublicKey(privateKey),
            publicJwk: JSON.parse(current.publicJwk) as PublicSigningJwk
        },
        publishedKeys: keys.map((key) => JSON.parse(key.publicJwk) as PublicSigningJwk),
        pairwiseSecret: store.putSecretIfAbsent("pairwise_secret", newSecret()),
        cursorSecret: store.putSecretIfAbsent("cursor_secret", newSecret())
    };
}
