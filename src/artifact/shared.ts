// The artifact format, the default app limits, server environment checks, and
// the hashing helpers the artifact builder and validator share.
import { createHash } from "node:crypto";
import { isPlainObject, stableStringify } from "../_core/index.js";
export const ARTIFACT_FORMAT: "nook.artifact.v2" = "nook.artifact.v2";
export const ARTIFACT_MEDIA_TYPE = "application/vnd.nook.artifact+json";
export const SERVER_ENV_LIMITS: {
    maxKeyBytes: number;
    maxKeys: number;
    maxTotalBytes: number;
    maxValueBytes: number;
} = {
    maxKeyBytes: 128,
    maxKeys: 64,
    maxTotalBytes: 64 * 1024,
    maxValueBytes: 16 * 1024
};
export const DEFAULT_APP_LIMITS: {
    artifactBytes: number;
    stateBytes: number;
    stateRows: number;
    rowsReturned: number;
    maxValueBytes: number;
    databaseBytesRead: number;
    databaseDirectGets: number;
    databaseRowsRead: number;
    databaseScanCalls: number;
    databaseWrites: number;
    databaseTransactionMs: number;
    databaseStatementMs: number;
    databaseLockMs: number;
    logEntries: number;
    logBytes: number;
    logEntryBytes: number;
} = {
    artifactBytes: 1024 * 1024,
    stateBytes: 1024 * 1024,
    stateRows: 16384,
    rowsReturned: 1000,
    maxValueBytes: 65536,
    databaseBytesRead: 4 * 1024 * 1024,
    databaseDirectGets: 1000,
    databaseRowsRead: 5000,
    databaseScanCalls: 100,
    databaseWrites: 1000,
    databaseTransactionMs: 5000,
    databaseStatementMs: 4500,
    databaseLockMs: 1000,
    logEntries: 1000,
    logBytes: 256 * 1024,
    logEntryBytes: 16 * 1024
};
export function sha256(value: string | Buffer): string {
    return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
export function byteLength(value: unknown): number {
    return Buffer.byteLength(typeof value === "string" ? value : (stableStringify(value) ?? ""), "utf8");
}
export function validateServerEnvValues(values: unknown, path: string = "serverEnv.values"): Record<string, string> {
    if (!isPlainObject(values)) {
        throw new Error(`${path} must be a JSON object.`);
    }
    const entries = Object.entries(values).sort(([left], [right]) => left.localeCompare(right));
    if (entries.length > SERVER_ENV_LIMITS.maxKeys) {
        throw new Error(`${path} may include at most ${SERVER_ENV_LIMITS.maxKeys} keys.`);
    }
    const env: Record<string, string> = {};
    let totalBytes = 0;
    for (const [key, value] of entries) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            throw new Error(`${path}.${key} is not a valid server env key.`);
        }
        if (key.startsWith("NOOK_")) {
            throw new Error(`${path}.${key} uses the reserved NOOK_ prefix.`);
        }
        if (typeof value !== "string") {
            throw new Error(`${path}.${key} must be a string.`);
        }
        const keyBytes = byteLength(key);
        const valueBytes = byteLength(value);
        if (keyBytes > SERVER_ENV_LIMITS.maxKeyBytes) {
            throw new Error(`${path}.${key} exceeds ${SERVER_ENV_LIMITS.maxKeyBytes} bytes.`);
        }
        if (valueBytes > SERVER_ENV_LIMITS.maxValueBytes) {
            throw new Error(`${path}.${key} exceeds ${SERVER_ENV_LIMITS.maxValueBytes} bytes.`);
        }
        totalBytes += keyBytes + valueBytes;
        env[key] = value;
    }
    if (totalBytes > SERVER_ENV_LIMITS.maxTotalBytes) {
        throw new Error(`${path} exceeds ${SERVER_ENV_LIMITS.maxTotalBytes} bytes.`);
    }
    return env;
}
export function validateServerEnvPayload(payload: unknown): Record<string, string> | undefined {
    if (payload === undefined) {
        return undefined;
    }
    if (!isPlainObject(payload)) {
        throw new Error("serverEnv must be a JSON object.");
    }
    if (payload.mode !== "replace") {
        throw new Error("serverEnv.mode must be replace.");
    }
    return validateServerEnvValues(payload.values);
}
