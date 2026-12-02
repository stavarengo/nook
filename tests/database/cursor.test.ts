import assert from "node:assert/strict";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { decodeCursor, encodeCursor, queryFingerprint } from "../../dist/database/index.js";
import type { CursorPayload } from "../../dist/database/index.js";

const secret = "cursor-test-secret";
const payload: CursorPayload = {
    direction: "asc",
    key: "AQIDBA",
    queryFingerprint: "fingerprint",
    schemaHash: "sha256:abc",
    version: 1
};

// The documented scheme, rebuilt here so a test can sign bodies the encoder never makes.
function key(value: string): Buffer {
    return createHash("sha256").update(value).digest();
}
function sign(body: string, value: string = secret): string {
    return `v1.${body}.${createHmac("sha256", key(value)).update(body).digest("base64url")}`;
}
function encrypt(plaintext: string, value: string = secret): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(value), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

describe("pagination cursors", () => {
    test("round-trip a payload", () => {
        const cursor = encodeCursor(payload, secret);
        assert.match(cursor, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
        assert.deepEqual(decodeCursor(cursor, secret), payload);
    });

    test("encrypt the payload, so the key and fingerprint are not readable", () => {
        const cursor = encodeCursor(payload, secret);
        const body = Buffer.from(cursor.split(".")[1], "base64url").toString("latin1");
        assert.equal(body.includes("fingerprint"), false);
        assert.equal(body.includes("AQIDBA"), false);
    });

    test("use a fresh IV, so the same payload encodes differently each time", () => {
        assert.notEqual(encodeCursor(payload, secret), encodeCursor(payload, secret));
    });

    test("decode a cursor built by hand from the documented scheme", () => {
        assert.deepEqual(decodeCursor(sign(encrypt(JSON.stringify(payload))), secret), payload);
    });

    test("reject a malformed cursor", () => {
        for (const cursor of ["", "v1", "v1.body", "v2.body.sig", "v1..sig", "v1.body."]) {
            assert.throws(() => decodeCursor(cursor, secret), { message: "Malformed pagination cursor." });
        }
        assert.throws(() => decodeCursor(null as unknown as string, secret), { message: "Malformed pagination cursor." });
    });

    test("reject a cursor signed with another secret", () => {
        assert.throws(() => decodeCursor(encodeCursor(payload, "other-secret"), secret), {
            message: "Pagination cursor authentication failed."
        });
    });

    test("reject a tampered signature or body", () => {
        const [version, body, signature] = encodeCursor(payload, secret).split(".");
        const flip = (text: string): string => `${text[0] === "A" ? "B" : "A"}${text.slice(1)}`;
        assert.throws(() => decodeCursor(`${version}.${body}.${flip(signature)}`, secret), {
            message: "Pagination cursor authentication failed."
        });
        assert.throws(() => decodeCursor(`${version}.${flip(body)}.${signature}`, secret), {
            message: "Pagination cursor authentication failed."
        });
        assert.throws(() => decodeCursor(`${version}.${body}.${signature.slice(0, -4)}`, secret), {
            message: "Pagination cursor authentication failed."
        });
    });

    test("reject a re-signed body whose ciphertext fails GCM", () => {
        const raw = Buffer.from(encodeCursor(payload, secret).split(".")[1], "base64url");
        raw[raw.length - 1] ^= 0x01;
        assert.throws(() => decodeCursor(sign(raw.toString("base64url")), secret), {
            message: "Pagination cursor could not be decrypted."
        });
    });

    test("reject an authenticated plaintext that is not JSON", () => {
        assert.throws(() => decodeCursor(sign(encrypt("not json")), secret), {
            message: "Pagination cursor could not be decrypted."
        });
    });

    test("reject an authenticated payload with the wrong shape", () => {
        const wrong: unknown[] = [
            null,
            [],
            { ...payload, version: 2 },
            { ...payload, direction: "up" },
            { ...payload, key: 1 },
            { ...payload, queryFingerprint: null },
            { ...payload, schemaHash: undefined }
        ];
        for (const value of wrong) {
            assert.throws(() => decodeCursor(sign(encrypt(JSON.stringify(value))), secret), { message: "Invalid cursor payload." });
        }
    });

    test("require a non-empty secret", () => {
        assert.throws(() => encodeCursor(payload, ""), { message: "Pagination cursor secret is required." });
        assert.throws(() => decodeCursor("v1.body.sig", ""), { message: "Pagination cursor secret is required." });
        assert.throws(() => encodeCursor(payload, undefined as unknown as string), { message: "Pagination cursor secret is required." });
    });

    test("fingerprint a query as base64url SHA-256", () => {
        assert.equal(queryFingerprint("abc"), "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    });
});
