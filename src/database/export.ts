import { decodeCursor, encodeCursor, queryFingerprint, type CursorPayload } from "./cursor.js";
import { indexKeyFromBase64, indexKeyToBase64 } from "./index-key.js";
import { BUILTIN_CREATION_INDEX } from "./schema.js";
import type { AppStore, StoredRow } from "./store.js";
export const DATABASE_EXPORT_PAGE_SIZE = 500;
export const DATABASE_EXPORT_PAGE_SIZE_MAX = 1000;
export const DATABASE_BACKUP_VERSION = 1;
export const DATABASE_EXPORT_CONSISTENCY: "per_page" = "per_page";
export const DATABASE_EXPORT_ROW_ORDER: "by_creation_asc" = "by_creation_asc";
export const DATABASE_EXPORT_TABLE_ORDER: "name_asc" = "name_asc";
export type DatabaseExportPage = {
    cursor: string | null;
    rows: StoredRow[];
};
export type DatabaseExportPageRequest = {
    cursor?: string | null;
    cursorSecret: string;
    appId: string;
    /** "desc" pages newest row first. Defaults to "asc", the order `nook db export` writes. A cursor works only in the direction that made it. */
    direction?: "asc" | "desc";
    limit?: unknown;
    schemaHash: string;
    tableName: string;
};
export class DatabaseExportCursorError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DatabaseExportCursorError";
    }
}
export class DatabaseExportSchemaChangedError extends Error {
    constructor() {
        super("Database schema changed during export.");
        this.name = "DatabaseExportSchemaChangedError";
    }
}
export function isDatabaseExportCursorError(value: unknown): value is DatabaseExportCursorError {
    return value instanceof Error && value.name === "DatabaseExportCursorError";
}
export function databaseExportPageLimit(value: unknown): number {
    const requested = Math.floor(Number(value));
    if (!Number.isFinite(requested) || requested <= 0) {
        return DATABASE_EXPORT_PAGE_SIZE;
    }
    return Math.min(requested, DATABASE_EXPORT_PAGE_SIZE_MAX);
}
function exportQueryFingerprint(request: DatabaseExportPageRequest): string {
    return queryFingerprint(JSON.stringify({
        appId: request.appId,
        indexName: BUILTIN_CREATION_INDEX,
        purpose: "database-export-v1",
        tableName: request.tableName
    }));
}
export async function scanDatabaseExportPage(store: Pick<AppStore, "read">, request: DatabaseExportPageRequest): Promise<DatabaseExportPage> {
    const limit = databaseExportPageLimit(request.limit);
    const fingerprint = exportQueryFingerprint(request);
    const direction = request.direction ?? "asc";
    let position: Uint8Array | null = null;
    if (request.cursor) {
        let payload: CursorPayload;
        try {
            payload = decodeCursor(request.cursor, request.cursorSecret);
        }
        catch {
            throw new DatabaseExportCursorError("Database export cursor is malformed or unauthenticated.");
        }
        if (payload.schemaHash !== request.schemaHash) {
            throw new DatabaseExportCursorError("Database export cursor belongs to a stale schema.");
        }
        if (payload.direction !== direction || payload.queryFingerprint !== fingerprint) {
            throw new DatabaseExportCursorError("Database export cursor does not match this app, table and direction.");
        }
        position = indexKeyFromBase64(payload.key);
    }
    return store.read(request.appId, async (tx) => {
        if (typeof tx.schemaHash !== "function") {
            throw new Error("Database store does not support export schema validation.");
        }
        if ((await tx.schemaHash()) !== request.schemaHash) {
            throw new DatabaseExportSchemaChangedError();
        }
        const result = await tx.scanIndex({
            after: direction === "asc" ? position : null,
            before: direction === "desc" ? position : null,
            appId: request.appId,
            direction,
            indexName: BUILTIN_CREATION_INDEX,
            limit: limit + 1,
            tableName: request.tableName
        });
        const hasMore = result.entries.length > limit;
        const selected = result.entries.slice(0, limit);
        const last = selected.at(-1);
        return {
            cursor: hasMore && last
                ? encodeCursor({
                    direction,
                    key: indexKeyToBase64(last.sortKey),
                    queryFingerprint: fingerprint,
                    schemaHash: request.schemaHash,
                    version: 1
                }, request.cursorSecret)
                : null,
            rows: selected.map((entry) => entry.row)
        };
    });
}
