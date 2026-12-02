import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { cloneJson, errorMessage } from "../_core/index.js";
import { compareIndexKeys, encodeIndexTuple } from "./index-key.js";
import { jsonByteLength } from "./json-bytes.js";
import { assertTableDeletions, type TableDeletion } from "./schema-change.js";
import { fullIndexFields, indexesForTable, validateScalar, valueForRowField, type DatabaseManifest } from "./schema.js";
import { assertTransactionDeadline, assertTransactionOpen } from "./store.js";
import type {
    AppReadOptions,
    AppReadTransaction,
    AppStore,
    AppWriteTransaction,
    DatabaseMetrics,
    IndexCountRequest,
    IndexEntry,
    IndexScanRequest,
    IndexScanResult,
    ResourceUsage,
    RowIndexEntry,
    StoredGuestSession,
    StoredRow,
    TransactionLimits
} from "./store.js";

export const SQLITE_STORE_FORMAT_VERSION = 1;

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_MAX_READERS = 8;
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const GUEST_SESSION_CLEANUP_BATCH_SIZE = 64;
const MAX_INDEX_FAILURES = 100;
const MAX_METRICS = 100;
// A read open across many writes grows the WAL; once the read ends and a checkpoint resets the WAL, SQLite cuts it back to this size.
const WAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

export type SqliteAppStoreOptions = {
    busyTimeoutMs?: number;
    /** Connections each app may hold for reads; further reads wait for one to come free. */
    maxReaders?: number;
    /** A read still running after this long is ended, so it cannot pin the WAL forever. */
    readTimeoutMs?: number;
};

type SqlRow = Record<string, SQLOutputValue>;

type AppDatabaseHandle = {
    closed: boolean;
    dbPath: string;
    appDatabaseDir: string;
    idleReaders: DatabaseSync[];
    readerCount: number;
    readerWaiters: Array<() => void>;
    writer: DatabaseSync;
};

function appDatabaseHash(appId: string): string {
    return createHash("sha256").update(appId).digest("hex");
}

function syncDirectory(dir: string): void {
    const fd = openSync(dir, "r");
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}

function asNumber(value: SQLOutputValue | undefined, fallback = 0): number {
    return typeof value === "number" ? value : fallback;
}

function asString(value: SQLOutputValue | undefined): string {
    return typeof value === "string" ? value : "";
}

function asNullableString(value: SQLOutputValue | undefined): string | null {
    return typeof value === "string" ? value : null;
}

function asBytes(value: SQLOutputValue | undefined): Uint8Array {
    if (value instanceof Uint8Array) {
        return Uint8Array.from(value);
    }
    throw new Error("Expected BLOB column from SQLite.");
}

function parseRowJson(json: string): StoredRow {
    return JSON.parse(json) as StoredRow;
}

function encodeRowJson(row: StoredRow): { byteLength: number; json: string } {
    const json = JSON.stringify(row);
    return { byteLength: Buffer.byteLength(json, "utf8"), json };
}

function hydrateGuestSession(record: SqlRow): StoredGuestSession {
    const upgradedTo = asNullableString(record.upgraded_to);
    const session: StoredGuestSession = {
        expiresAt: asString(record.expires_at),
        origin: asString(record.origin),
        sessionId: asString(record.session_id),
        tokenHash: asString(record.token_hash),
        userId: asString(record.user_id)
    };
    if (upgradedTo !== null) {
        session.upgradedTo = upgradedTo;
    }
    return session;
}

function assertSupportedFormatVersion(db: DatabaseSync): number {
    const versionRow = db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
    const version = asNumber(versionRow?.user_version, 0);
    if (version > SQLITE_STORE_FORMAT_VERSION) {
        throw new Error(
            `Unsupported SQLite store format version ${version}; this runtime supports up to version ${SQLITE_STORE_FORMAT_VERSION}.`
        );
    }
    if (version < 0) {
        throw new Error(`Invalid SQLite store format version ${version}.`);
    }
    return version;
}

// Only reads run before this check passes, so a file that is not ours is refused untouched.
function assertDatabaseBelongsTo(db: DatabaseSync, version: number, appId: string, dbPath: string): void {
    if (version === 0) {
        const existing = db.prepare(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        ).get() as SqlRow | undefined;
        if (asNumber(existing?.count, 0) > 0) {
            throw new Error("Unrecognized SQLite database: format version is 0 but tables already exist.");
        }
        return;
    }
    const record = db.prepare("SELECT app_id FROM app_state WHERE id = 1").get() as SqlRow | undefined;
    const owner = asNullableString(record?.app_id);
    if (owner !== appId) {
        throw new Error(`SQLite database ${dbPath} belongs to app ${JSON.stringify(owner)}, not ${JSON.stringify(appId)}.`);
    }
}

function initDatabaseSchema(db: DatabaseSync, appId: string): void {
    db.exec("BEGIN IMMEDIATE");
    try {
        db.exec(`
            CREATE TABLE app_state (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                app_id TEXT NOT NULL,
                manifest_json TEXT,
                schema_hash TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                state_rows INTEGER NOT NULL DEFAULT 0,
                state_bytes INTEGER NOT NULL DEFAULT 2
            ) STRICT;
            CREATE TABLE rows (
                table_name TEXT NOT NULL,
                row_id TEXT NOT NULL,
                json TEXT NOT NULL,
                byte_length INTEGER NOT NULL,
                PRIMARY KEY (table_name, row_id)
            ) STRICT;
            CREATE TABLE index_meta (
                table_name TEXT NOT NULL,
                index_name TEXT NOT NULL,
                state TEXT NOT NULL,
                error TEXT,
                PRIMARY KEY (table_name, index_name)
            ) STRICT;
            CREATE TABLE index_entries (
                seq INTEGER PRIMARY KEY,
                table_name TEXT NOT NULL,
                index_name TEXT NOT NULL,
                sort_key BLOB NOT NULL,
                row_id TEXT NOT NULL,
                UNIQUE (table_name, index_name, row_id)
            ) STRICT;
            CREATE INDEX index_entries_scan ON index_entries (table_name, index_name, sort_key, seq);
            CREATE INDEX index_entries_row ON index_entries (table_name, row_id);
            CREATE TABLE guest_sessions (
                session_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL UNIQUE,
                token_hash TEXT NOT NULL,
                origin TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                upgraded_to TEXT
            ) STRICT;
            CREATE INDEX guest_sessions_expiry ON guest_sessions (upgraded_to, expires_at);
            CREATE TABLE index_failures (
                seq INTEGER PRIMARY KEY,
                table_name TEXT NOT NULL,
                index_name TEXT NOT NULL,
                schema_hash TEXT NOT NULL,
                error TEXT NOT NULL,
                updated_at TEXT NOT NULL
            ) STRICT;
            PRAGMA user_version = ${SQLITE_STORE_FORMAT_VERSION};
        `);
        db.prepare(
            "INSERT INTO app_state (id, app_id, manifest_json, schema_hash, version, state_rows, state_bytes) VALUES (1, ?, NULL, NULL, 0, 0, 2)"
        ).run(appId);
        db.exec("COMMIT");
    }
    catch (error) {
        try {
            db.exec("ROLLBACK");
        }
        catch {
            // Ignore secondary rollback error.
        }
        throw error;
    }
}

class EmptyReadTransaction implements AppReadTransaction {
    closed = false;

    async get(): Promise<StoredRow | null> {
        assertTransactionOpen(this.closed);
        return null;
    }

    async getGuestSession(): Promise<StoredGuestSession | null> {
        assertTransactionOpen(this.closed);
        return null;
    }

    async resolveUserId(userId: string): Promise<string> {
        assertTransactionOpen(this.closed);
        return userId;
    }

    async readVersion(): Promise<number> {
        assertTransactionOpen(this.closed);
        return 0;
    }

    async schemaHash(): Promise<string | null> {
        assertTransactionOpen(this.closed);
        return null;
    }

    async countIndex(request: IndexCountRequest): Promise<number> {
        assertTransactionOpen(this.closed);
        throw new Error(`Index ${request.tableName}.${request.indexName} is not ready.`);
    }

    async scanIndex(request: IndexScanRequest): Promise<IndexScanResult> {
        assertTransactionOpen(this.closed);
        throw new Error(`Index ${request.tableName}.${request.indexName} is not ready.`);
    }
}

class SqliteReadTransaction implements AppReadTransaction {
    closed = false;
    private readonly connection: DatabaseSync;
    protected readonly snapshotSchemaHash: string | null;
    protected readonly snapshotVersion: number;

    constructor(db: DatabaseSync, snapshotVersion: number, snapshotSchemaHash: string | null) {
        this.connection = db;
        this.snapshotVersion = snapshotVersion;
        this.snapshotSchemaHash = snapshotSchemaHash;
    }

    // The connection outlives this transaction: a pooled reader serves the next read and the writer the next write.
    protected get db(): DatabaseSync {
        assertTransactionOpen(this.closed);
        return this.connection;
    }

    async get(table: string, id: string): Promise<StoredRow | null> {
        const record = this.db.prepare(
            "SELECT json FROM rows WHERE table_name = ? AND row_id = ?"
        ).get(table, id) as SqlRow | undefined;
        return record ? parseRowJson(asString(record.json)) : null;
    }

    async getGuestSession(sessionId: string): Promise<StoredGuestSession | null> {
        const record = this.db.prepare(
            "SELECT session_id, user_id, token_hash, origin, expires_at, upgraded_to FROM guest_sessions WHERE session_id = ?"
        ).get(sessionId) as SqlRow | undefined;
        return record ? hydrateGuestSession(record) : null;
    }

    async resolveUserId(userId: string): Promise<string> {
        const record = this.db.prepare(
            "SELECT upgraded_to FROM guest_sessions WHERE user_id = ?"
        ).get(userId) as SqlRow | undefined;
        return asNullableString(record?.upgraded_to) ?? userId;
    }

    async readVersion(): Promise<number> {
        assertTransactionOpen(this.closed);
        return this.snapshotVersion;
    }

    async schemaHash(): Promise<string | null> {
        assertTransactionOpen(this.closed);
        return this.snapshotSchemaHash;
    }

    protected assertIndexReady(tableName: string, indexName: string): void {
        const record = this.db.prepare(
            "SELECT 1 AS ok FROM index_meta WHERE table_name = ? AND index_name = ?"
        ).get(tableName, indexName) as SqlRow | undefined;
        if (!record) {
            throw new Error(`Index ${tableName}.${indexName} is not ready.`);
        }
    }

    async countIndex(request: IndexCountRequest): Promise<number> {
        this.assertIndexReady(request.tableName, request.indexName);
        const limit = Math.max(0, Math.floor(request.limit));
        if (limit === 0) {
            return 0;
        }
        const clauses = ["table_name = ?", "index_name = ?"];
        const params: SQLInputValue[] = [request.tableName, request.indexName];
        if (request.lower) {
            clauses.push("sort_key >= ?");
            params.push(request.lower);
        }
        if (request.upper) {
            clauses.push("sort_key < ?");
            params.push(request.upper);
        }
        params.push(limit);
        const record = this.db.prepare(
            `SELECT COUNT(*) AS count FROM (SELECT 1 FROM index_entries WHERE ${clauses.join(" AND ")} LIMIT ?)`
        ).get(...params) as SqlRow | undefined;
        return asNumber(record?.count, 0);
    }

    async scanIndex(request: IndexScanRequest): Promise<IndexScanResult> {
        this.assertIndexReady(request.tableName, request.indexName);
        const limit = Math.max(0, Math.floor(request.limit));
        if (limit === 0) {
            return { entries: [], metrics: { bytesRead: 0, rowsRead: 0 } };
        }
        const clauses = ["ie.table_name = ?", "ie.index_name = ?"];
        const params: SQLInputValue[] = [request.tableName, request.indexName];
        if (request.lower) {
            clauses.push("ie.sort_key >= ?");
            params.push(request.lower);
        }
        if (request.after) {
            clauses.push("ie.sort_key > ?");
            params.push(request.after);
        }
        if (request.upper) {
            clauses.push("ie.sort_key < ?");
            params.push(request.upper);
        }
        if (request.before) {
            clauses.push("ie.sort_key < ?");
            params.push(request.before);
        }
        params.push(limit);
        const dir = request.direction === "desc" ? "DESC" : "ASC";
        const records = this.db.prepare(
            `SELECT ie.row_id, ie.sort_key, r.json, r.byte_length
             FROM index_entries ie
             LEFT JOIN rows r ON r.table_name = ie.table_name AND r.row_id = ie.row_id
             WHERE ${clauses.join(" AND ")}
             ORDER BY ie.sort_key ${dir}, ie.seq ${dir}
             LIMIT ?`
        ).all(...params) as SqlRow[];
        let bytesRead = 0;
        const entries: IndexEntry[] = records.map((record) => {
            const rowId = asString(record.row_id);
            const json = asNullableString(record.json);
            if (json === null) {
                throw new Error(`Index ${request.tableName}.${request.indexName} references missing row ${rowId}.`);
            }
            const row = parseRowJson(json);
            bytesRead += asNumber(record.byte_length, jsonByteLength(row));
            return {
                row,
                rowId,
                sortKey: asBytes(record.sort_key)
            };
        });
        return {
            entries,
            metrics: {
                bytesRead,
                rowsRead: entries.length
            }
        };
    }
}

class SqliteWriteTransaction extends SqliteReadTransaction implements AppWriteTransaction {
    stateBytes: number;
    stateRows: number;
    usageChanged = false;
    versionBumped = false;

    constructor(
        db: DatabaseSync,
        snapshotVersion: number,
        snapshotSchemaHash: string | null,
        stateRows: number,
        stateBytes: number
    ) {
        super(db, snapshotVersion, snapshotSchemaHash);
        this.stateRows = stateRows;
        this.stateBytes = stateBytes;
    }

    async insertGuestSession(session: StoredGuestSession): Promise<void> {
        const existing = this.db.prepare(
            "SELECT 1 AS ok FROM guest_sessions WHERE session_id = ? OR user_id = ? LIMIT 1"
        ).get(session.sessionId, session.userId) as SqlRow | undefined;
        if (existing) {
            throw new Error("Guest session already exists.");
        }
        this.db.prepare(
            "INSERT INTO guest_sessions (session_id, user_id, token_hash, origin, expires_at, upgraded_to) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(
            session.sessionId,
            session.userId,
            session.tokenHash,
            session.origin,
            session.expiresAt,
            session.upgradedTo ?? null
        );
        if (session.upgradedTo !== undefined) {
            this.versionBumped = true;
        }
        this.removeExpiredGuestSessions();
    }

    async updateGuestSession(session: StoredGuestSession): Promise<void> {
        const record = this.db.prepare(
            "SELECT session_id, user_id, token_hash, origin, expires_at, upgraded_to FROM guest_sessions WHERE session_id = ?"
        ).get(session.sessionId) as SqlRow | undefined;
        if (!record) {
            throw new Error("Guest session does not exist.");
        }
        const previous = hydrateGuestSession(record);
        if (previous.userId !== session.userId ||
            (previous.upgradedTo !== undefined && previous.upgradedTo !== session.upgradedTo)) {
            throw new Error("Guest session identity or upgrade cannot change.");
        }
        this.db.prepare(
            "UPDATE guest_sessions SET token_hash = ?, origin = ?, expires_at = ?, upgraded_to = ? WHERE session_id = ?"
        ).run(
            session.tokenHash,
            session.origin,
            session.expiresAt,
            session.upgradedTo ?? null,
            session.sessionId
        );
        if (previous.upgradedTo !== session.upgradedTo) {
            this.versionBumped = true;
        }
    }

    private removeExpiredGuestSessions(): void {
        const candidates = this.db.prepare(
            "SELECT session_id, expires_at FROM guest_sessions WHERE upgraded_to IS NULL ORDER BY expires_at ASC LIMIT ?"
        ).all(GUEST_SESSION_CLEANUP_BATCH_SIZE) as SqlRow[];
        const now = Date.now();
        const remove = this.db.prepare("DELETE FROM guest_sessions WHERE session_id = ?");
        for (const candidate of candidates) {
            if (Date.parse(asString(candidate.expires_at)) <= now) {
                remove.run(asString(candidate.session_id));
            }
        }
    }

    async insert(table: string, row: StoredRow, indexEntries: RowIndexEntry[]): Promise<StoredRow> {
        const existing = this.db.prepare(
            "SELECT 1 AS ok FROM rows WHERE table_name = ? AND row_id = ?"
        ).get(table, row.id) as SqlRow | undefined;
        if (existing) {
            throw new Error(`Duplicate row ID ${row.id}.`);
        }
        const stored = cloneJson(row);
        const { byteLength, json } = encodeRowJson(stored);
        this.db.prepare(
            "INSERT INTO rows (table_name, row_id, json, byte_length) VALUES (?, ?, ?, ?)"
        ).run(table, row.id, json, byteLength);
        this.stateBytes += byteLength + (this.stateRows > 0 ? 1 : 0);
        this.stateRows += 1;
        this.usageChanged = true;
        this.versionBumped = true;
        this.replaceIndexEntries(table, row.id, indexEntries);
        return cloneJson(stored);
    }

    async update(table: string, id: string, row: StoredRow, indexEntries: RowIndexEntry[] | null): Promise<StoredRow | null> {
        if (row.id !== id) {
            throw new Error(`Row ID mismatch: expected ${id}, received ${String(row.id)}.`);
        }
        const previous = this.db.prepare(
            "SELECT byte_length FROM rows WHERE table_name = ? AND row_id = ?"
        ).get(table, id) as SqlRow | undefined;
        if (!previous) {
            return null;
        }
        const stored = cloneJson(row);
        const { byteLength, json } = encodeRowJson(stored);
        this.db.prepare(
            "UPDATE rows SET json = ?, byte_length = ? WHERE table_name = ? AND row_id = ?"
        ).run(json, byteLength, table, id);
        this.stateBytes += byteLength - asNumber(previous.byte_length, 0);
        this.usageChanged = true;
        this.versionBumped = true;
        if (indexEntries !== null) {
            this.replaceIndexEntries(table, id, indexEntries);
        }
        return cloneJson(stored);
    }

    async delete(table: string, id: string): Promise<boolean> {
        const previous = this.db.prepare(
            "SELECT byte_length FROM rows WHERE table_name = ? AND row_id = ?"
        ).get(table, id) as SqlRow | undefined;
        if (!previous) {
            return false;
        }
        this.db.prepare("DELETE FROM rows WHERE table_name = ? AND row_id = ?").run(table, id);
        this.db.prepare("DELETE FROM index_entries WHERE table_name = ? AND row_id = ?").run(table, id);
        this.stateBytes -= asNumber(previous.byte_length, 0) + (this.stateRows > 1 ? 1 : 0);
        this.stateRows -= 1;
        this.usageChanged = true;
        this.versionBumped = true;
        return true;
    }

    private replaceIndexEntries(table: string, rowId: string, replacements: RowIndexEntry[]): void {
        const existing = this.db.prepare(
            "SELECT seq, index_name, sort_key FROM index_entries WHERE table_name = ? AND row_id = ?"
        ).all(table, rowId) as SqlRow[];
        const retained = new Set<string>();
        const deleteBySeq = this.db.prepare("DELETE FROM index_entries WHERE seq = ?");
        for (const record of existing) {
            const indexName = asString(record.index_name);
            const replacement = replacements.find((entry) => entry.indexName === indexName);
            if (replacement && compareIndexKeys(asBytes(record.sort_key), replacement.sortKey) === 0) {
                retained.add(indexName);
            }
            else {
                deleteBySeq.run(asNumber(record.seq));
            }
        }
        const insertEntry = this.db.prepare(
            "INSERT INTO index_entries (table_name, index_name, sort_key, row_id) VALUES (?, ?, ?, ?)"
        );
        for (const replacement of replacements) {
            if (retained.delete(replacement.indexName)) {
                continue;
            }
            insertEntry.run(table, replacement.indexName, Uint8Array.from(replacement.sortKey), rowId);
        }
    }
}

export class SqliteAppStore implements AppStore {
    readonly dataDir: string;
    private readonly busyTimeoutMs: number;
    private readonly handles = new Map<string, AppDatabaseHandle>();
    private readonly maxReaders: number;
    private readonly metrics = new Map<string, DatabaseMetrics[]>();
    private readonly queues = new Map<string, Promise<void>>();
    private readonly readTimeoutMs: number;

    constructor(dataDir: string, options: SqliteAppStoreOptions = {}) {
        this.dataDir = path.resolve(dataDir);
        this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
        this.maxReaders = Math.max(1, options.maxReaders ?? DEFAULT_MAX_READERS);
        this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    }

    databasePath(appId: string): string {
        return path.join(this.appDatabaseDir(appId), "db.sqlite");
    }

    private appDatabaseDir(appId: string): string {
        return path.join(this.dataDir, appDatabaseHash(appId));
    }

    private openHandle(appId: string, createIfMissing: boolean): AppDatabaseHandle | null {
        const cached = this.handles.get(appId);
        if (cached && !cached.closed) {
            return cached;
        }
        const appDatabaseDir = this.appDatabaseDir(appId);
        const dbPath = path.join(appDatabaseDir, "db.sqlite");
        if (!createIfMissing && !existsSync(dbPath)) {
            return null;
        }
        mkdirSync(appDatabaseDir, { recursive: true, mode: 0o700 });
        // Created by hand so the database, and the side files SQLite gives its mode, are private from the first byte.
        closeSync(openSync(dbPath, "a", 0o600));
        const writer = new DatabaseSync(dbPath, { timeout: this.busyTimeoutMs });
        try {
            const version = assertSupportedFormatVersion(writer);
            assertDatabaseBelongsTo(writer, version, appId, dbPath);
            writer.exec("PRAGMA journal_mode = WAL");
            writer.exec("PRAGMA synchronous = FULL");
            writer.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
            writer.exec("PRAGMA foreign_keys = ON");
            if (version === 0) {
                initDatabaseSchema(writer, appId);
                // SQLite syncs the file's contents but not the folder entries that make a new app's database findable.
                syncDirectory(appDatabaseDir);
                syncDirectory(this.dataDir);
            }
        }
        catch (error) {
            writer.close();
            throw error;
        }
        const handle: AppDatabaseHandle = {
            closed: false,
            dbPath,
            appDatabaseDir,
            idleReaders: [],
            readerCount: 0,
            readerWaiters: [],
            writer
        };
        this.handles.set(appId, handle);
        return handle;
    }

    // Idle readers stay open until the app's handle closes: SQLite keeps a closed connection's file descriptor
    // while another connection in this process still uses the file, so closing one frees nothing.
    private async withReader<T>(appId: string, whenMissing: () => Promise<T>, fn: (reader: DatabaseSync) => Promise<T>): Promise<T> {
        for (;;) {
            const handle = this.openHandle(appId, false);
            if (!handle) {
                return whenMissing();
            }
            let reader = handle.idleReaders.pop();
            if (!reader && handle.readerCount < this.maxReaders) {
                reader = new DatabaseSync(handle.dbPath, { timeout: this.busyTimeoutMs });
                reader.exec("PRAGMA query_only = ON");
                handle.readerCount += 1;
            }
            if (!reader) {
                // The handle may be closed by deleteAppDatabase while this waits, so look it up again.
                await new Promise<void>((resolve) => handle.readerWaiters.push(resolve));
                continue;
            }
            try {
                return await fn(reader);
            }
            finally {
                this.releaseReader(handle, reader);
            }
        }
    }

    private releaseReader(handle: AppDatabaseHandle, reader: DatabaseSync): void {
        if (handle.closed) {
            try {
                reader.close();
            }
            catch {
                // Ignore close error on teardown.
            }
            return;
        }
        handle.idleReaders.push(reader);
        handle.readerWaiters.shift()?.();
    }

    private closeHandle(appId: string): void {
        const handle = this.handles.get(appId);
        if (!handle) {
            return;
        }
        handle.closed = true;
        this.handles.delete(appId);
        while (handle.idleReaders.length > 0) {
            const reader = handle.idleReaders.pop()!;
            try {
                reader.close();
            }
            catch {
                // Ignore close error on teardown.
            }
        }
        try {
            handle.writer.close();
        }
        catch {
            // Ignore close error on teardown.
        }
        for (const wake of handle.readerWaiters.splice(0)) {
            wake();
        }
    }

    private async withinReadDeadline<T>(work: Promise<T>): Promise<T> {
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Database read timed out after ${this.readTimeoutMs} ms.`)), this.readTimeoutMs);
        });
        try {
            return await Promise.race([work, deadline]);
        }
        finally {
            clearTimeout(timer);
            // After a timeout the callback keeps running, but its closed transaction rejects every call it makes.
            work.catch(() => undefined);
        }
    }

    async activateSchema(appId: string, manifest: DatabaseManifest, deleteTables?: TableDeletion[]): Promise<void> {
        await this.serialized(appId, async () => {
            const existingHandle = this.openHandle(appId, false);
            if (!existingHandle) {
                assertTableDeletions([], deleteTables);
            }
            else {
                const counts = existingHandle.writer.prepare(
                    "SELECT table_name, COUNT(*) AS row_count FROM rows GROUP BY table_name"
                ).all() as SqlRow[];
                const omitted = counts
                    .map((record) => ({
                        rowCount: asNumber(record.row_count, 0),
                        table: asString(record.table_name)
                    }))
                    .filter(({ rowCount, table }) => rowCount > 0 && !Object.hasOwn(manifest.schema, table))
                    .sort((left, right) => left.table < right.table ? -1 : left.table > right.table ? 1 : 0);
                assertTableDeletions(omitted, deleteTables);
            }
            const handle = existingHandle ?? this.openHandle(appId, true)!;
            const db = handle.writer;
            db.exec("BEGIN IMMEDIATE");
            try {
                const tableNames = (db.prepare(
                    "SELECT DISTINCT table_name FROM rows"
                ).all() as SqlRow[]).map((record) => asString(record.table_name));
                const deleteTableRows = db.prepare("DELETE FROM rows WHERE table_name = ?");
                for (const tableName of tableNames) {
                    if (!Object.prototype.hasOwnProperty.call(manifest.schema, tableName)) {
                        deleteTableRows.run(tableName);
                    }
                }
                const resolvedUserIds = new Map<string, string>();
                const upgraded = db.prepare(
                    "SELECT user_id, upgraded_to FROM guest_sessions WHERE upgraded_to IS NOT NULL"
                ).all() as SqlRow[];
                for (const record of upgraded) {
                    const upgradedTo = asNullableString(record.upgraded_to);
                    if (upgradedTo !== null) {
                        resolvedUserIds.set(asString(record.user_id), upgradedTo);
                    }
                }
                db.exec("DELETE FROM index_entries");
                db.exec("DELETE FROM index_meta");
                const selectTableRows = db.prepare("SELECT row_id, json FROM rows WHERE table_name = ?");
                const updateRow = db.prepare("UPDATE rows SET json = ?, byte_length = ? WHERE table_name = ? AND row_id = ?");
                const insertIndexMeta = db.prepare(
                    "INSERT INTO index_meta (table_name, index_name, state, error) VALUES (?, ?, 'ready', NULL)"
                );
                const insertIndexEntry = db.prepare(
                    "INSERT INTO index_entries (table_name, index_name, sort_key, row_id) VALUES (?, ?, ?, ?)"
                );
                for (const [tableName, table] of Object.entries(manifest.schema)) {
                    const rawRows = selectTableRows.all(tableName) as SqlRow[];
                    const rows: StoredRow[] = [];
                    for (const raw of rawRows) {
                        const original = parseRowJson(asString(raw.json));
                        let document = original;
                        for (const [fieldName, field] of Object.entries(table.fields)) {
                            const value = valueForRowField(tableName, table, original, fieldName);
                            if (field.kind === "userId" && typeof value === "string") {
                                const resolved = resolvedUserIds.get(value) ?? value;
                                validateScalar(field, resolved, `${tableName}.${fieldName}`);
                                if (resolved !== value) {
                                    document = { ...document, [fieldName]: resolved, updatedAt: new Date().toISOString() };
                                }
                            }
                        }
                        if (document !== original) {
                            const encoded = encodeRowJson(document);
                            updateRow.run(encoded.json, encoded.byteLength, tableName, original.id);
                        }
                        rows.push(document);
                    }
                    for (const index of indexesForTable(table)) {
                        insertIndexMeta.run(tableName, index.name);
                        const entries = rows.map((row) => ({
                            rowId: row.id,
                            sortKey: encodeIndexTuple(fullIndexFields(index).map((fieldName) => valueForRowField(tableName, table, row, fieldName)))
                        }));
                        entries.sort((left, right) => compareIndexKeys(left.sortKey, right.sortKey));
                        for (const entry of entries) {
                            insertIndexEntry.run(tableName, index.name, entry.sortKey, entry.rowId);
                        }
                    }
                }
                const usageRow = db.prepare(
                    "SELECT COUNT(*) AS state_rows, COALESCE(SUM(byte_length), 0) AS sum_bytes FROM rows"
                ).get() as SqlRow | undefined;
                const stateRows = asNumber(usageRow?.state_rows, 0);
                const sumBytes = asNumber(usageRow?.sum_bytes, 0);
                const stateBytes = stateRows === 0 ? 2 : 2 + sumBytes + (stateRows - 1);
                db.prepare(
                    "UPDATE app_state SET manifest_json = ?, schema_hash = ?, version = version + 1, state_rows = ?, state_bytes = ? WHERE id = 1"
                ).run(JSON.stringify(cloneJson(manifest)), manifest.schemaHash, stateRows, stateBytes);
                db.exec("DELETE FROM index_failures");
                db.exec("COMMIT");
            }
            catch (error) {
                try {
                    db.exec("ROLLBACK");
                }
                catch {
                    // Ignore secondary rollback error.
                }
                const message = errorMessage(error);
                const at = new Date().toISOString();
                db.exec("BEGIN IMMEDIATE");
                try {
                    const insertFailure = db.prepare(
                        "INSERT INTO index_failures (table_name, index_name, schema_hash, error, updated_at) VALUES (?, ?, ?, ?, ?)"
                    );
                    for (const [tableName, table] of Object.entries(manifest.schema)) {
                        for (const index of indexesForTable(table)) {
                            insertFailure.run(tableName, index.name, manifest.schemaHash, message, at);
                        }
                    }
                    db.prepare(
                        "DELETE FROM index_failures WHERE seq NOT IN (SELECT seq FROM index_failures ORDER BY seq DESC LIMIT ?)"
                    ).run(MAX_INDEX_FAILURES);
                    db.exec("COMMIT");
                }
                catch {
                    try {
                        db.exec("ROLLBACK");
                    }
                    catch {
                        // Ignore secondary rollback error.
                    }
                }
                throw error;
            }
        });
    }

    async read<T>(appId: string, fn: (tx: AppReadTransaction) => Promise<T>, _options?: AppReadOptions): Promise<T> {
        return this.withReader(appId, async () => {
            const empty = new EmptyReadTransaction();
            try {
                return await fn(empty);
            }
            finally {
                empty.closed = true;
            }
        }, async (reader) => {
            // SQLite defers WAL read-mark acquisition until the first statement inside
            // BEGIN executes; reading app_state pins the snapshot before fn awaits.
            reader.exec("BEGIN");
            let tx: SqliteReadTransaction | undefined;
            try {
                const state = reader.prepare(
                    "SELECT version, schema_hash FROM app_state WHERE id = 1"
                ).get() as SqlRow | undefined;
                tx = new SqliteReadTransaction(
                    reader,
                    asNumber(state?.version, 0),
                    asNullableString(state?.schema_hash)
                );
                return await this.withinReadDeadline(fn(tx));
            }
            finally {
                if (tx) {
                    tx.closed = true;
                }
                try {
                    reader.exec("ROLLBACK");
                }
                catch {
                    // Ignore rollback error if connection closed.
                }
            }
        });
    }

    async write<T>(appId: string, limits: TransactionLimits, fn: (tx: AppWriteTransaction) => Promise<T>): Promise<T> {
        const deadlineAt = limits.timeoutMs === undefined ? undefined : Date.now() + limits.timeoutMs;
        return this.serialized(appId, async () => {
            assertTransactionDeadline(deadlineAt);
            const handle = this.openHandle(appId, true)!;
            const db = handle.writer;
            const customLockTimeout = limits.lockTimeoutMs !== undefined;
            if (customLockTimeout) {
                db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(limits.lockTimeoutMs!))}`);
            }
            try {
                db.exec("BEGIN IMMEDIATE");
                try {
                    const state = db.prepare(
                        "SELECT version, schema_hash, state_rows, state_bytes FROM app_state WHERE id = 1"
                    ).get() as SqlRow | undefined;
                    const version = asNumber(state?.version, 0);
                    const schemaHash = asNullableString(state?.schema_hash);
                    const stateRows = asNumber(state?.state_rows, 0);
                    const stateBytes = asNumber(state?.state_bytes, 2);
                    const tx = new SqliteWriteTransaction(db, version, schemaHash, stateRows, stateBytes);
                    let result: T;
                    try {
                        result = await fn(tx);
                    }
                    finally {
                        tx.closed = true;
                    }
                    assertTransactionDeadline(deadlineAt);
                    if (limits.stateRowsLimit !== undefined && tx.stateRows > limits.stateRowsLimit) {
                        throw new Error(`State row limit exceeded (${limits.stateRowsLimit}).`);
                    }
                    if (limits.stateBytesLimit !== undefined && tx.stateBytes > limits.stateBytesLimit) {
                        throw new Error(`State byte limit exceeded (${limits.stateBytesLimit}).`);
                    }
                    assertTransactionDeadline(deadlineAt);
                    if (tx.usageChanged || tx.versionBumped) {
                        const nextVersion = version + (tx.versionBumped ? 1 : 0);
                        db.prepare(
                            "UPDATE app_state SET version = ?, state_rows = ?, state_bytes = ? WHERE id = 1"
                        ).run(nextVersion, tx.stateRows, tx.stateBytes);
                    }
                    db.exec("COMMIT");
                    return result;
                }
                catch (error) {
                    try {
                        db.exec("ROLLBACK");
                    }
                    catch {
                        // Ignore secondary rollback error.
                    }
                    throw error;
                }
            }
            finally {
                if (customLockTimeout) {
                    try {
                        db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
                    }
                    catch {
                        // Ignore pragma restore error.
                    }
                }
            }
        });
    }

    async recordMetrics(appId: string, metrics: DatabaseMetrics): Promise<void> {
        const list = this.metrics.get(appId) ?? [];
        list.push({ ...metrics });
        if (list.length > MAX_METRICS) {
            list.splice(0, list.length - MAX_METRICS);
        }
        this.metrics.set(appId, list);
    }

    async inspect(appId: string): Promise<unknown> {
        const metrics = (this.metrics.get(appId) ?? []).map((metric) => ({ ...metric }));
        return this.withReader<unknown>(appId, async () => ({
            apiVersion: null,
            indexCodecVersion: null,
            indexes: [],
            failedIndexes: [],
            metrics,
            schemaHash: null
        }), async (reader) => {
            reader.exec("BEGIN");
            try {
                const state = reader.prepare(
                    "SELECT manifest_json, schema_hash FROM app_state WHERE id = 1"
                ).get() as SqlRow | undefined;
                const manifestJson = asNullableString(state?.manifest_json);
                const manifest = manifestJson ? (JSON.parse(manifestJson) as DatabaseManifest) : null;
                const indexRows = reader.prepare(
                    `SELECT im.table_name, im.index_name, im.state, im.error,
                            (SELECT COUNT(*) FROM rows r WHERE r.table_name = im.table_name) AS row_count
                     FROM index_meta im`
                ).all() as SqlRow[];
                const indexes = indexRows
                    .map((record) => ({
                        error: asNullableString(record.error),
                        name: asString(record.index_name),
                        rowCount: asNumber(record.row_count, 0),
                        state: asString(record.state),
                        table: asString(record.table_name)
                    }))
                    .sort((left, right) => `${left.table}.${left.name}`.localeCompare(`${right.table}.${right.name}`));
                const failureRows = reader.prepare(
                    "SELECT table_name, index_name, schema_hash, error, updated_at FROM index_failures ORDER BY seq ASC"
                ).all() as SqlRow[];
                const failedIndexes = failureRows.map((record) => ({
                    error: asString(record.error),
                    name: asString(record.index_name),
                    schemaHash: asString(record.schema_hash),
                    state: "failed",
                    table: asString(record.table_name),
                    updatedAt: asString(record.updated_at)
                }));
                return {
                    apiVersion: manifest?.apiVersion ?? null,
                    indexCodecVersion: manifest?.indexCodecVersion ?? null,
                    indexes,
                    failedIndexes,
                    metrics,
                    schemaHash: manifest?.schemaHash ?? null
                };
            }
            finally {
                try {
                    reader.exec("ROLLBACK");
                }
                catch {
                    // Ignore rollback error.
                }
            }
        });
    }

    async countRows(appId: string, table: string): Promise<number> {
        return this.withReader(appId, async () => 0, async (reader) => {
            const record = reader.prepare(
                "SELECT COUNT(*) AS count FROM rows WHERE table_name = ?"
            ).get(table) as SqlRow | undefined;
            return asNumber(record?.count, 0);
        });
    }

    async listRows(appId: string, table: string, limit: number = Number.POSITIVE_INFINITY): Promise<StoredRow[]> {
        if (limit <= 0) {
            return [];
        }
        return this.withReader(appId, async () => [], async (reader) => {
            const records = Number.isFinite(limit)
                ? (reader.prepare(
                    "SELECT json FROM rows WHERE table_name = ? ORDER BY row_id ASC LIMIT ?"
                ).all(table, Math.floor(limit)) as SqlRow[])
                : (reader.prepare(
                    "SELECT json FROM rows WHERE table_name = ? ORDER BY row_id ASC"
                ).all(table) as SqlRow[]);
            return records.map((record) => parseRowJson(asString(record.json)));
        });
    }

    async resourceUsage(appId: string): Promise<ResourceUsage> {
        return this.withReader(appId, async () => ({ stateBytes: 2, stateRows: 0 }), async (reader) => {
            const record = reader.prepare(
                "SELECT state_rows, state_bytes FROM app_state WHERE id = 1"
            ).get() as SqlRow | undefined;
            return {
                stateBytes: asNumber(record?.state_bytes, 2),
                stateRows: asNumber(record?.state_rows, 0)
            };
        });
    }

    async deleteAppDatabase(appId: string): Promise<number> {
        return this.serialized(appId, async () => {
            this.metrics.delete(appId);
            let count = 0;
            try {
                const handle = this.openHandle(appId, false);
                const record = handle?.writer.prepare(
                    "SELECT state_rows FROM app_state WHERE id = 1"
                ).get() as SqlRow | undefined;
                count = asNumber(record?.state_rows, 0);
            }
            catch {
                // A database this runtime cannot open, corrupt or from a newer version, is still removed with its app.
            }
            this.closeHandle(appId);
            const appDatabaseDir = this.appDatabaseDir(appId);
            if (existsSync(appDatabaseDir)) {
                rmSync(appDatabaseDir, { force: true, recursive: true });
                syncDirectory(this.dataDir);
            }
            return count;
        });
    }

    /** Closes the app's connections once its queued writes finish. The next call for the app opens them again. */
    async release(appId: string): Promise<void> {
        await this.serialized(appId, async () => this.closeHandle(appId));
    }

    async close(): Promise<void> {
        await Promise.allSettled(Array.from(this.queues.values()));
        for (const appId of Array.from(this.handles.keys())) {
            this.closeHandle(appId);
        }
    }

    private serialized<T>(appId: string, fn: () => Promise<T>): Promise<T> {
        const run = (this.queues.get(appId) ?? Promise.resolve()).then(fn, fn);
        const queue = run.then(() => undefined, () => undefined);
        this.queues.set(appId, queue);
        void queue.then(() => {
            if (this.queues.get(appId) === queue) {
                this.queues.delete(appId);
            }
        });
        return run;
    }
}
