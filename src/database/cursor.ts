import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
function keyFromSecret(secret: string): Buffer {
    if (typeof secret !== "string" || secret.length === 0) {
        throw new Error("Pagination cursor secret is required.");
    }
    return createHash("sha256").update(secret).digest();
}
export type CursorPayload = {
    direction: "asc" | "desc";
    key: string;
    queryFingerprint: string;
    schemaHash: string;
    version: 1;
};
export function queryFingerprint(value: string): string {
    return createHash("sha256").update(value).digest("base64url");
}
export function encodeCursor(payload: CursorPayload, secret: string): string {
    const key = keyFromSecret(secret);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const body = Buffer.concat([iv, tag, ciphertext]).toString("base64url");
    const signature = createHmac("sha256", key).update(body).digest("base64url");
    return `v1.${body}.${signature}`;
}
export function decodeCursor(cursor: string, secret: string): CursorPayload {
    const [version, body, signature] = String(cursor ?? "").split(".");
    if (version !== "v1" || !body || !signature) {
        throw new Error("Malformed pagination cursor.");
    }
    const key = keyFromSecret(secret);
    const expected = createHmac("sha256", key).update(body).digest();
    let actual: Buffer;
    try {
        actual = Buffer.from(signature, "base64url");
    }
    catch {
        throw new Error("Malformed pagination cursor.");
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new Error("Pagination cursor authentication failed.");
    }
    try {
        const encrypted = Buffer.from(body, "base64url");
        const iv = encrypted.subarray(0, 12);
        const tag = encrypted.subarray(12, 28);
        const ciphertext = encrypted.subarray(28);
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        const payload = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")) as Partial<CursorPayload> | null;
        if (payload?.version !== 1 ||
            (payload.direction !== "asc" && payload.direction !== "desc") ||
            typeof payload.key !== "string" ||
            typeof payload.queryFingerprint !== "string" ||
            typeof payload.schemaHash !== "string") {
            throw new Error("Invalid cursor payload.");
        }
        return payload as CursorPayload;
    }
    catch (error) {
        if (error instanceof Error && error.message === "Invalid cursor payload.") {
            throw error;
        }
        throw new Error("Pagination cursor could not be decrypted.");
    }
}
