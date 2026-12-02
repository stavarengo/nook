import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { MAX_STABLE_JSON_DEPTH, errorMessage, isPlainObject, stableStringify } from "../_core/index.js";
import type { JsonRecord } from "../_core/index.js";
import type { Writable } from "node:stream";
import { DATABASE_BACKUP_VERSION, DATABASE_EXPORT_CONSISTENCY, DATABASE_EXPORT_PAGE_SIZE, DATABASE_EXPORT_ROW_ORDER, DATABASE_EXPORT_TABLE_ORDER } from "../database/export.js";
import { compareIndexKeys, encodeIndexTuple } from "../database/index-key.js";
export type DatabaseExportMetadata = {
    consistency: typeof DATABASE_EXPORT_CONSISTENCY;
    appId: string;
    nookBackup: typeof DATABASE_BACKUP_VERSION;
    ordering: {
        rows: typeof DATABASE_EXPORT_ROW_ORDER;
        tables: typeof DATABASE_EXPORT_TABLE_ORDER;
    };
    schemaHash: string;
    tables: string[];
};
export type DatabaseExportResult = {
    counts: Record<string, number>;
    metadata: DatabaseExportMetadata;
    outPath: string;
    total: number;
};
export type DatabaseExportWriterOptions = {
    createStream?: (path: string) => Writable;
    fetchJson: (path: string) => Promise<unknown>;
    now?: () => Date;
    outPath?: string;
    outputDirectory?: string;
    signal?: AbortSignal;
};
export const DATABASE_EXPORT_RESPONSE_BYTES_MAX: number = 16 * 1024 * 1024;
/** A row as one export page returns it: the stored fields plus the keys every row has. */
type ExportedRow = JsonRecord & {
    createdAt: string;
    id: string;
    updatedAt: string;
};
type ExportPage = {
    cursor: string | null;
    rows: ExportedRow[];
};
function readMetadata(value: unknown): DatabaseExportMetadata {
    if (!isPlainObject(value) || !isPlainObject(value.ordering)) {
        throw new Error("Database export metadata is malformed.");
    }
    if (value.nookBackup !== DATABASE_BACKUP_VERSION ||
        typeof value.appId !== "string" ||
        typeof value.schemaHash !== "string" ||
        !Array.isArray(value.tables) ||
        !value.tables.every((table) => typeof table === "string") ||
        value.consistency !== DATABASE_EXPORT_CONSISTENCY ||
        value.ordering.rows !== DATABASE_EXPORT_ROW_ORDER ||
        value.ordering.tables !== DATABASE_EXPORT_TABLE_ORDER) {
        throw new Error("Database export metadata uses an unsupported format.");
    }
    const tables = [...new Set(value.tables)].sort();
    if (tables.length !== value.tables.length) {
        throw new Error("Database export metadata contains duplicate tables.");
    }
    return {
        consistency: DATABASE_EXPORT_CONSISTENCY,
        appId: value.appId,
        nookBackup: DATABASE_BACKUP_VERSION,
        ordering: {
            rows: DATABASE_EXPORT_ROW_ORDER,
            tables: DATABASE_EXPORT_TABLE_ORDER
        },
        schemaHash: value.schemaHash,
        tables
    };
}
function assertJsonSafe(value: unknown, depth = 0, ancestors = new Set<unknown>()): void {
    if (depth > MAX_STABLE_JSON_DEPTH) {
        throw new Error(`Value exceeds the maximum JSON nesting depth of ${MAX_STABLE_JSON_DEPTH}.`);
    }
    if (value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) {
        return;
    }
    if (typeof value !== "object") {
        throw new Error("Value is not JSON-safe.");
    }
    if (ancestors.has(value)) {
        throw new Error("Value contains a circular JSON reference.");
    }
    if (!Array.isArray(value) && !isPlainObject(value)) {
        throw new Error("Value contains a non-plain object.");
    }
    ancestors.add(value);
    try {
        const descriptors = Object.getOwnPropertyDescriptors(value);
        if (Object.getOwnPropertySymbols(value).length > 0) {
            throw new Error("Value contains symbol properties.");
        }
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                const descriptor = descriptors[String(index)];
                if (!descriptor || !("value" in descriptor)) {
                    throw new Error("Value contains a sparse or accessor-backed array.");
                }
                assertJsonSafe(descriptor.value, depth + 1, ancestors);
            }
            return;
        }
        for (const descriptor of Object.values(descriptors)) {
            if (!("value" in descriptor)) {
                throw new Error("Value contains an accessor property.");
            }
            assertJsonSafe(descriptor.value, depth + 1, ancestors);
        }
    }
    finally {
        ancestors.delete(value);
    }
}
function readStoredRow(value: unknown, index: number): ExportedRow {
    try {
        if (!isPlainObject(value) ||
            !Object.hasOwn(value, "id") ||
            !Object.hasOwn(value, "createdAt") ||
            !Object.hasOwn(value, "updatedAt") ||
            typeof value.id !== "string" ||
            typeof value.createdAt !== "string" ||
            typeof value.updatedAt !== "string") {
            throw new Error("Expected a plain object with string id, createdAt, and updatedAt fields.");
        }
        assertJsonSafe(value);
        return value as ExportedRow;
    }
    catch (error) {
        throw new Error(`Database export page row ${index} is malformed: ${errorMessage(error)}`);
    }
}
function readPage(value: unknown): ExportPage {
    if (!isPlainObject(value) || !Array.isArray(value.rows)) {
        throw new Error("Database export page is malformed.");
    }
    if (value.cursor !== null && (typeof value.cursor !== "string" || value.cursor.length === 0)) {
        throw new Error("Database export page has an invalid cursor.");
    }
    if (value.rows.length > DATABASE_EXPORT_PAGE_SIZE) {
        throw new Error("Database export page exceeds the requested page size.");
    }
    if (value.cursor !== null && value.rows.length === 0) {
        throw new Error("Database export page returned an empty continuation.");
    }
    return { cursor: value.cursor, rows: value.rows.map(readStoredRow) };
}
function abortError(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) {
        return signal.reason;
    }
    return new Error("Database export was interrupted.");
}
function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw abortError(signal);
    }
}
async function writeChunk(stream: Writable, chunk: string, signal: AbortSignal | undefined): Promise<void> {
    throwIfAborted(signal);
    await new Promise<void>((resolveWrite, rejectWrite) => {
        stream.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
    throwIfAborted(signal);
}
function temporaryExportPath(outPath: string): string {
    return join(dirname(outPath), `.${basename(outPath)}.nook-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
}
export async function writeDatabaseExport({ createStream = (path) => createWriteStream(path, { flags: "wx", mode: 0o600 }), fetchJson, now = () => new Date(), outPath, outputDirectory = process.cwd(), signal }: DatabaseExportWriterOptions): Promise<DatabaseExportResult> {
    throwIfAborted(signal);
    const metadata = readMetadata(await fetchJson("/__nook/db/export"));
    throwIfAborted(signal);
    const exportedAt = now();
    const resolvedOutPath = outPath ??
        join(outputDirectory, `nook-backup-${metadata.appId.replace(/[^A-Za-z0-9._-]/g, "-")}-${exportedAt.toISOString().replace(/[:.]/g, "-")}.json`);
    const tempPath = temporaryExportPath(resolvedOutPath);
    let stream;
    try {
        stream = createStream(tempPath);
    }
    catch (error) {
        await rm(tempPath, { force: true });
        throw error;
    }
    const streamFinished = finished(stream);
    void streamFinished.catch(() => undefined);
    const onAbort = () => stream.destroy(signal ? abortError(signal) : new Error("Database export was interrupted."));
    signal?.addEventListener("abort", onAbort, { once: true });
    const counts: Record<string, number> = {};
    try {
        await writeChunk(stream, `{\n  "nookBackup": ${DATABASE_BACKUP_VERSION},\n  "appId": ${JSON.stringify(metadata.appId)},\n  "exportedAt": ${JSON.stringify(exportedAt.toISOString())},\n  "schemaHash": ${JSON.stringify(metadata.schemaHash)},\n  "ordering": {"tables": ${JSON.stringify(DATABASE_EXPORT_TABLE_ORDER)}, "rows": ${JSON.stringify(DATABASE_EXPORT_ROW_ORDER)}},\n  "consistency": ${JSON.stringify(DATABASE_EXPORT_CONSISTENCY)},\n  "tables": {`, signal);
        for (const [tableIndex, table] of metadata.tables.entries()) {
            await writeChunk(stream, `${tableIndex > 0 ? "," : ""}\n    ${JSON.stringify(table)}: [`, signal);
            let cursor = null;
            let previousRowKey = null;
            let written = 0;
            do {
                throwIfAborted(signal);
                const query = new URLSearchParams({
                    limit: String(DATABASE_EXPORT_PAGE_SIZE),
                    schemaHash: metadata.schemaHash,
                    table
                });
                if (cursor) {
                    query.set("cursor", cursor);
                }
                const page = readPage(await fetchJson(`/__nook/db/export?${query.toString()}`));
                for (const row of page.rows) {
                    const rowKey = encodeIndexTuple([row.createdAt, row.id]);
                    if (previousRowKey && compareIndexKeys(rowKey, previousRowKey) <= 0) {
                        throw new Error(`Database export rows did not advance for table ${table}.`);
                    }
                    const serialized = stableStringify(row);
                    if (serialized === undefined) {
                        throw new Error(`Database export could not serialize a row from table ${table}.`);
                    }
                    await writeChunk(stream, `${written > 0 ? "," : ""}\n      ${serialized}`, signal);
                    written += 1;
                    previousRowKey = rowKey;
                }
                cursor = page.cursor;
            } while (cursor !== null);
            counts[table] = written;
            await writeChunk(stream, written > 0 ? "\n    ]" : "]", signal);
        }
        await writeChunk(stream, "\n  }\n}\n", signal);
        stream.end();
        await streamFinished;
        throwIfAborted(signal);
        await rename(tempPath, resolvedOutPath);
    }
    catch (error) {
        if (!stream.destroyed) {
            stream.destroy();
        }
        await streamFinished.catch(() => undefined);
        await rm(tempPath, { force: true });
        throw error;
    }
    finally {
        signal?.removeEventListener("abort", onAbort);
    }
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    return { counts, metadata, outPath: resolvedOutPath, total };
}
