import { cloneJson, errorMessage } from "../_core/index.js";
import { compareIndexKeys, encodeIndexTuple } from "./index-key.js";
import { assertTableDeletions, type TableDeletion } from "./schema-change.js";
import { jsonByteLength } from "./json-bytes.js";
import { fullIndexFields, indexesForTable, validateScalar, valueForRowField, type DatabaseManifest } from "./schema.js";
import { assertAppChangeVersion, assertTransactionDeadline, assertTransactionOpen, APP_CHANGE_JOURNAL_LIMITS, appChangePageSize } from "./store.js";
import type { AppChangesOptions, AppChangesPage, AppChangeTransaction, AppReadOptions, AppReadTransaction, AppStore, AppWriteTransaction, DatabaseMetrics, ResourceUsage, StoredGuestSession, StoredRow, TransactionLimits } from "./store.js";
import type { AppChangeResetReason, AppRowChange, IndexCountRequest, IndexScanRequest, IndexScanResult, RowIndexEntry } from "./store.js";
const resourceUsageByState = new WeakMap<AppDatabaseState, ResourceUsage>();
const GUEST_SESSION_CLEANUP_BATCH_SIZE = 64;
function cloneRow(row: StoredRow): StoredRow {
    return cloneJson(row);
}
function cloneState(state: AppDatabaseState): AppDatabaseState {
    const next = {
        ...state,
        indexes: new Map(state.indexes),
        metadata: new Map(state.metadata),
        rows: new Map(state.rows)
    };
    resourceUsageByState.set(next, { ...resourceUsageForState(state) });
    return next;
}
function emptyState(version = 0): AppDatabaseState {
    const deleted: AppChangeTransaction = { version, kind: "reset", reason: "delete" };
    const state: AppDatabaseState = {
        changeJournal: version === 0 ? [] : [{ transaction: deleted, bytes: jsonByteLength(deleted) }],
        changeVersion: version,
        failures: [],
        guestSessions: new Map(),
        guestSessionIdsByUserId: new Map(),
        indexes: new Map(),
        manifest: null,
        metadata: new Map(),
        metrics: [],
        rows: new Map()
    };
    resourceUsageByState.set(state, { stateBytes: 2, stateRows: 0 });
    return state;
}
function resourceUsageForState(state: AppDatabaseState): ResourceUsage {
    const cached = resourceUsageByState.get(state);
    if (cached) {
        return cached;
    }
    const rows = Array.from(state.rows.values()).flatMap((table) => Array.from(table.values()));
    const usage = {
        stateBytes: jsonByteLength(rows),
        stateRows: rows.length
    };
    resourceUsageByState.set(state, usage);
    return usage;
}
function indexMapKey(table: string, index: string): string {
    return `${table}\u0000${index}`;
}
function indexBoundary(entries: StoredIndexEntry[], key: Uint8Array, exclusive: boolean): number {
    let lower = 0;
    let upper = entries.length;
    while (lower < upper) {
        const middle = Math.floor((lower + upper) / 2);
        const comparison = compareIndexKeys(entries[middle].sortKey, key);
        if (comparison < 0 || (exclusive && comparison === 0)) {
            lower = middle + 1;
        }
        else {
            upper = middle;
        }
    }
    return lower;
}
class MemoryReadTransaction implements AppReadTransaction {
    closed = false;
    private readonly snapshot: AppDatabaseState;
    constructor(state: AppDatabaseState) {
        this.snapshot = state;
    }
    get state(): AppDatabaseState {
        assertTransactionOpen(this.closed);
        return this.snapshot;
    }
    async get(table: string, id: string): Promise<StoredRow | null> {
        const row = this.state.rows.get(table)?.get(id);
        return row ? cloneRow(row) : null;
    }
    async getGuestSession(sessionId: string): Promise<StoredGuestSession | null> {
        const session = this.state.guestSessions.get(sessionId);
        return session ? { ...session } : null;
    }
    async resolveUserId(userId: string): Promise<string> {
        const sessionId = this.state.guestSessionIdsByUserId.get(userId);
        const session = sessionId ? this.state.guestSessions.get(sessionId) : undefined;
        return session?.upgradedTo ?? userId;
    }
    async readVersion(): Promise<number> {
        return this.state.changeVersion;
    }
    async schemaHash(): Promise<string | null> {
        return this.state.manifest?.schemaHash ?? null;
    }
    async listRows(table: string): Promise<StoredRow[]> {
        return Array.from(this.state.rows.get(table)?.values() ?? []).map(cloneRow);
    }
    async countIndex(request: IndexCountRequest): Promise<number> {
        const entries = this.state.indexes.get(indexMapKey(request.tableName, request.indexName));
        if (!entries) {
            throw new Error(`Index ${request.tableName}.${request.indexName} is not ready.`);
        }
        const lower = request.lower ? indexBoundary(entries, request.lower, false) : 0;
        const upper = request.upper ? indexBoundary(entries, request.upper, false) : entries.length;
        return Math.min(Math.max(0, upper - lower), request.limit);
    }
    async scanIndex(request: IndexScanRequest): Promise<IndexScanResult> {
        const entries = this.state.indexes.get(indexMapKey(request.tableName, request.indexName));
        if (!entries) {
            throw new Error(`Index ${request.tableName}.${request.indexName} is not ready.`);
        }
        let lower = 0;
        let upper = entries.length;
        if (request.lower) {
            lower = Math.max(lower, indexBoundary(entries, request.lower, false));
        }
        if (request.after) {
            lower = Math.max(lower, indexBoundary(entries, request.after, true));
        }
        if (request.upper) {
            upper = Math.min(upper, indexBoundary(entries, request.upper, false));
        }
        if (request.before) {
            upper = Math.min(upper, indexBoundary(entries, request.before, false));
        }
        const selected: StoredIndexEntry[] = [];
        const direction = request.direction === "desc" ? -1 : 1;
        for (let index = request.direction === "desc" ? upper - 1 : lower; index >= lower && index < upper && selected.length < Math.max(0, request.limit); index += direction) {
            selected.push(entries[index]);
        }
        const result = selected.map((entry) => {
            const row = this.state.rows.get(request.tableName)?.get(entry.rowId);
            if (!row) {
                throw new Error(`Index ${request.tableName}.${request.indexName} references missing row ${entry.rowId}.`);
            }
            return {
                row: cloneRow(row),
                rowId: entry.rowId,
                sortKey: Uint8Array.from(entry.sortKey)
            };
        });
        return {
            entries: result,
            metrics: {
                bytesRead: result.reduce((total, entry) => total + jsonByteLength(entry.row), 0),
                rowsRead: result.length
            }
        };
    }
}
class MemoryWriteTransaction extends MemoryReadTransaction implements AppWriteTransaction {
    changes: AppRowChange[] = [];
    changePositions: Map<string, {
        index: number;
        bytes: number;
    }> = new Map();
    changeBytes = 0;
    resetReason: AppChangeResetReason | undefined;
    writableGuestSessions = false;
    writableIndexes: Set<string> = new Set();
    writableTables: Set<string> = new Set();
    recordReset(reason: AppChangeResetReason): void {
        this.resetReason ??= reason;
        this.changes = [];
        this.changePositions.clear();
        this.changeBytes = 0;
    }
    recordChange(table: string, id: string, before: StoredRow | null, after: StoredRow | null): void {
        if (this.resetReason)
            return;
        const key = JSON.stringify([table, id]);
        const previous = this.changePositions.get(key);
        const change = { table, id, before: previous ? this.changes[previous.index].before : before, after };
        const bytes = jsonByteLength(change);
        const nextBytes = this.changeBytes + bytes - (previous?.bytes ?? 0);
        if ((!previous && this.changes.length >= APP_CHANGE_JOURNAL_LIMITS.maxChanges) ||
            // Include the array separators and transaction fields in the byte bound.
            nextBytes + this.changes.length + 128 > APP_CHANGE_JOURNAL_LIMITS.maxTransactionBytes) {
            this.recordReset("overflow");
            return;
        }
        const index = previous?.index ?? this.changes.length;
        this.changes[index] = cloneJson(change);
        this.changePositions.set(key, { index, bytes });
        this.changeBytes = nextBytes;
    }
    /** Publish this journal with the copied data state, only after validation succeeds. */
    commitChanges(): void {
        if (!this.resetReason && this.changes.length === 0)
            return;
        const version = this.state.changeVersion + 1;
        assertAppChangeVersion(version);
        const transaction: AppChangeTransaction = this.resetReason
            ? { version, kind: "reset", reason: this.resetReason }
            : { version, kind: "rows", changes: [...this.changes] };
        const journal = [...this.state.changeJournal, { transaction, bytes: jsonByteLength(transaction) }];
        let bytes = journal.reduce((total, entry) => total + entry.bytes, 0);
        let first = 0;
        while (journal.length - first > APP_CHANGE_JOURNAL_LIMITS.maxTransactions ||
            bytes > APP_CHANGE_JOURNAL_LIMITS.maxRetainedBytes) {
            bytes -= journal[first].bytes;
            first += 1;
        }
        this.state.changeVersion = version;
        this.state.changeJournal = journal.slice(first);
    }
    async insertGuestSession(session: StoredGuestSession): Promise<void> {
        if (this.state.guestSessions.has(session.sessionId) || this.state.guestSessionIdsByUserId.has(session.userId)) {
            throw new Error("Guest session already exists.");
        }
        this.mutableGuestSessions().set(session.sessionId, { ...session });
        this.state.guestSessionIdsByUserId.set(session.userId, session.sessionId);
        if (session.upgradedTo !== undefined)
            this.recordReset("identity");
        this.removeExpiredGuestSessions();
    }
    async updateGuestSession(session: StoredGuestSession): Promise<void> {
        const previous = this.state.guestSessions.get(session.sessionId);
        if (!previous) {
            throw new Error("Guest session does not exist.");
        }
        if (previous.userId !== session.userId ||
            (previous.upgradedTo !== undefined && previous.upgradedTo !== session.upgradedTo)) {
            throw new Error("Guest session identity or upgrade cannot change.");
        }
        this.mutableGuestSessions().set(session.sessionId, { ...session });
        if (previous.upgradedTo !== session.upgradedTo)
            this.recordReset("identity");
    }
    mutableGuestSessions(): Map<string, StoredGuestSession> {
        if (!this.writableGuestSessions) {
            this.state.guestSessions = new Map(this.state.guestSessions);
            this.state.guestSessionIdsByUserId = new Map(this.state.guestSessionIdsByUserId);
            this.writableGuestSessions = true;
        }
        return this.state.guestSessions;
    }
    removeExpiredGuestSessions(): void {
        // Admission already copied these maps for this transaction. Rotate retained
        // entries so each admission checks a bounded batch, without scanning on reads.
        const sessions = this.state.guestSessions;
        const entries = sessions.entries();
        const count = Math.min(sessions.size, GUEST_SESSION_CLEANUP_BATCH_SIZE);
        const now = Date.now();
        for (let index = 0; index < count; index += 1) {
            const entry = entries.next();
            if (entry.done) {
                break;
            }
            const [sessionId, session] = entry.value;
            sessions.delete(sessionId);
            if (session.upgradedTo === undefined && Date.parse(session.expiresAt) <= now) {
                this.state.guestSessionIdsByUserId.delete(session.userId);
            }
            else {
                // Upgraded records keep userId and storage ownership aliases after expiry.
                sessions.set(sessionId, session);
            }
        }
    }
    mutableRows(table: string): Map<string, StoredRow> {
        let rows = this.state.rows.get(table);
        if (!this.writableTables.has(table)) {
            rows = new Map(rows);
            this.state.rows.set(table, rows);
            this.writableTables.add(table);
        }
        return rows!;
    }
    mutableIndex(key: string): StoredIndexEntry[] {
        let entries = this.state.indexes.get(key);
        if (!this.writableIndexes.has(key)) {
            entries = entries ? [...entries] : [];
            this.state.indexes.set(key, entries);
            this.writableIndexes.add(key);
        }
        return entries!;
    }
    updateMetadataRowCounts(table: string): void {
        const rowCount = this.state.rows.get(table)?.size ?? 0;
        for (const [key, metadata] of this.state.metadata) {
            if (key.startsWith(`${table}\u0000`)) {
                this.state.metadata.set(key, { ...metadata, rowCount });
            }
        }
    }
    async insert(table: string, row: StoredRow, indexEntries: RowIndexEntry[]): Promise<StoredRow> {
        if (this.state.rows.get(table)?.has(row.id)) {
            throw new Error(`Duplicate row ID ${row.id}.`);
        }
        const stored = cloneRow(row);
        const usage = resourceUsageForState(this.state);
        usage.stateBytes += jsonByteLength(stored) + (usage.stateRows > 0 ? 1 : 0);
        usage.stateRows += 1;
        this.mutableRows(table).set(row.id, stored);
        this.updateMetadataRowCounts(table);
        this.recordChange(table, row.id, null, stored);
        this.replaceIndexEntries(table, row.id, indexEntries);
        return cloneRow(row);
    }
    async update(table: string, id: string, row: StoredRow, indexEntries: RowIndexEntry[] | null): Promise<StoredRow | null> {
        if (row.id !== id) {
            throw new Error(`Row ID mismatch: expected ${id}, received ${String(row.id)}.`);
        }
        const previous = this.state.rows.get(table)?.get(id);
        if (!previous) {
            return null;
        }
        const stored = cloneRow(row);
        const usage = resourceUsageForState(this.state);
        usage.stateBytes +=
            jsonByteLength(stored) - jsonByteLength(previous);
        this.mutableRows(table).set(id, stored);
        this.recordChange(table, id, previous, stored);
        if (indexEntries) {
            this.replaceIndexEntries(table, id, indexEntries);
        }
        return cloneRow(row);
    }
    async delete(table: string, id: string): Promise<boolean> {
        const previous = this.state.rows.get(table)?.get(id);
        if (!previous) {
            return false;
        }
        const usage = resourceUsageForState(this.state);
        usage.stateBytes -= jsonByteLength(previous) + (usage.stateRows > 1 ? 1 : 0);
        usage.stateRows -= 1;
        this.mutableRows(table).delete(id);
        for (const [key, entries] of this.state.indexes) {
            if (!key.startsWith(`${table}\u0000`)) {
                continue;
            }
            const index = entries.findIndex((entry) => entry.rowId === id);
            if (index !== -1) {
                this.mutableIndex(key).splice(index, 1);
            }
        }
        this.updateMetadataRowCounts(table);
        this.recordChange(table, id, previous, null);
        return true;
    }
    replaceIndexEntries(table: string, rowId: string, replacements: RowIndexEntry[]): void {
        const retainedIndexes = new Set<string>();
        for (const [key, entries] of this.state.indexes) {
            if (!key.startsWith(`${table}\u0000`)) {
                continue;
            }
            const index = entries.findIndex((entry) => entry.rowId === rowId);
            if (index === -1) {
                continue;
            }
            const replacement = replacements.find((entry) => indexMapKey(table, entry.indexName) === key);
            if (replacement && compareIndexKeys(entries[index].sortKey, replacement.sortKey) === 0) {
                retainedIndexes.add(key);
            }
            else {
                this.mutableIndex(key).splice(index, 1);
            }
        }
        for (const replacement of replacements) {
            const key = indexMapKey(table, replacement.indexName);
            if (retainedIndexes.delete(key)) {
                continue;
            }
            const entries = this.mutableIndex(key);
            const index = indexBoundary(entries, replacement.sortKey, true);
            entries.splice(index, 0, { rowId, sortKey: Uint8Array.from(replacement.sortKey) });
        }
    }
}
type StoredIndexEntry = {
    rowId: string;
    sortKey: Uint8Array;
};
type AppDatabaseState = {
    changeJournal: Array<{
        transaction: AppChangeTransaction;
        bytes: number;
    }>;
    changeVersion: number;
    failures: Array<{
        at: string;
        error: string;
        indexName: string;
        schemaHash: string;
        tableName: string;
    }>;
    guestSessions: Map<string, StoredGuestSession>;
    guestSessionIdsByUserId: Map<string, string>;
    indexes: Map<string, StoredIndexEntry[]>;
    manifest: DatabaseManifest | null;
    metadata: Map<string, {
        error: string | null;
        rowCount: number;
        state: "building" | "failed" | "ready";
    }>;
    metrics: DatabaseMetrics[];
    rows: Map<string, Map<string, StoredRow>>;
};
export class MemoryAppStore implements AppStore {
    states: Map<string, AppDatabaseState> = new Map();
    queues: Map<string, Promise<void>> = new Map();
    // Missing IDs start above every version discarded by deletion. One shared
    // floor releases deleted IDs without letting their old cursors become current.
    // Unrelated deletions can cause gaps for missing IDs, but not for active apps.
    private deletedVersionFloor = 0;
    state(appId: string): AppDatabaseState {
        if (!this.states.has(appId)) {
            this.states.set(appId, emptyState(this.deletedVersionFloor));
        }
        return this.states.get(appId)!;
    }
    async activateSchema(appId: string, manifest: DatabaseManifest, deleteTables?: TableDeletion[]): Promise<void> {
        await this.serialized(appId, async () => {
            const current = this.state(appId);
            const omitted = Array.from(current.rows, ([table, rows]) => ({ table, rowCount: rows.size }))
                .filter(({ table, rowCount }) => rowCount > 0 && !Object.hasOwn(manifest.schema, table))
                .sort((left, right) => left.table < right.table ? -1 : left.table > right.table ? 1 : 0);
            assertTableDeletions(omitted, deleteTables);
            const next = cloneState(current);
            next.manifest = cloneJson(manifest);
            const activeKeys = new Set<string>();
            const tx = new MemoryWriteTransaction(next);
            tx.recordReset("schema");
            const resolvedUserIds = new Map<string, string>();
            for (const session of next.guestSessions.values()) {
                if (session.upgradedTo !== undefined) {
                    resolvedUserIds.set(session.userId, session.upgradedTo);
                }
            }
            try {
                for (const tableName of Array.from(next.rows.keys())) {
                    if (!Object.prototype.hasOwnProperty.call(manifest.schema, tableName)) {
                        const usage = resourceUsageForState(next);
                        for (const row of next.rows.get(tableName)?.values() ?? []) {
                            usage.stateBytes -= jsonByteLength(row) + (usage.stateRows > 1 ? 1 : 0);
                            usage.stateRows -= 1;
                        }
                        next.rows.delete(tableName);
                    }
                }
                for (const [tableName, table] of Object.entries(manifest.schema)) {
                    let rows = next.rows.get(tableName) ?? new Map<string, StoredRow>();
                    next.rows.set(tableName, rows);
                    for (const row of rows.values()) {
                        let document = row;
                        for (const [fieldName, field] of Object.entries(table.fields)) {
                            const value = valueForRowField(tableName, table, row, fieldName);
                            if (field.kind === "userId" && typeof value === "string") {
                                const resolved = resolvedUserIds.get(value) ?? value;
                                validateScalar(field, resolved, `${tableName}.${fieldName}`);
                                if (resolved !== value) {
                                    document = { ...document, [fieldName]: resolved, updatedAt: new Date().toISOString() };
                                }
                            }
                        }
                        if (document !== row) {
                            // The index rebuild below replaces every entry.
                            await tx.update(tableName, row.id, document, null);
                        }
                    }
                    rows = next.rows.get(tableName)!;
                    for (const index of indexesForTable(table)) {
                        const key = indexMapKey(tableName, index.name);
                        activeKeys.add(key);
                        next.metadata.set(key, { error: null, rowCount: 0, state: "building" });
                        const entries = Array.from(rows.values()).map((row) => ({
                            rowId: row.id,
                            sortKey: encodeIndexTuple(fullIndexFields(index).map((fieldName) => valueForRowField(tableName, table, row, fieldName)))
                        }));
                        entries.sort((left, right) => compareIndexKeys(left.sortKey, right.sortKey));
                        next.indexes.set(key, entries);
                        next.metadata.set(key, { error: null, rowCount: entries.length, state: "ready" });
                    }
                }
                for (const key of Array.from(next.indexes.keys())) {
                    if (!activeKeys.has(key)) {
                        next.indexes.delete(key);
                        next.metadata.delete(key);
                    }
                }
                next.failures = [];
                tx.commitChanges();
                this.states.set(appId, next);
            }
            catch (error) {
                const current = cloneState(this.state(appId));
                current.failures = [...current.failures];
                const message = errorMessage(error);
                for (const [tableName, table] of Object.entries(manifest.schema)) {
                    for (const index of indexesForTable(table)) {
                        current.failures.push({
                            at: new Date().toISOString(),
                            error: message,
                            indexName: index.name,
                            schemaHash: manifest.schemaHash,
                            tableName
                        });
                    }
                }
                current.failures = current.failures.slice(-100);
                this.states.set(appId, current);
                throw error;
            }
        });
    }
    // Read options only save round trips on remote stores.
    async read<T>(appId: string, fn: (tx: AppReadTransaction) => Promise<T>, _options?: AppReadOptions): Promise<T> {
        // A successful write replaces the database state, so this reference gives the reader a stable snapshot without copying the database for each export page.
        const tx = new MemoryReadTransaction(this.state(appId));
        try {
            return await fn(tx);
        }
        finally {
            tx.closed = true;
        }
    }
    async readChanges(appId: string, afterVersion: number, options: AppChangesOptions = {}): Promise<AppChangesPage> {
        assertAppChangeVersion(afterVersion);
        const limit = appChangePageSize(options);
        const state = this.states.get(appId) ?? emptyState(this.deletedVersionFloor);
        const headVersion = state.changeVersion;
        const oldestVersion = state.changeJournal[0]?.transaction.version ?? headVersion + 1;
        const resetRequired = afterVersion > headVersion || afterVersion < oldestVersion - 1;
        const transactions = resetRequired ? [] : state.changeJournal
            .filter(({ transaction }) => transaction.version > afterVersion)
            .slice(0, limit)
            .map(({ transaction }) => cloneJson(transaction));
        return {
            headVersion,
            oldestVersion,
            transactions,
            hasMore: !resetRequired && (transactions.at(-1)?.version ?? afterVersion) < headVersion,
            resetRequired
        };
    }
    async write<T>(appId: string, limits: TransactionLimits, fn: (tx: AppWriteTransaction) => Promise<T>): Promise<T> {
        const deadlineAt = limits.timeoutMs === undefined ? undefined : Date.now() + limits.timeoutMs;
        return this.serialized(appId, async () => {
            assertTransactionDeadline(deadlineAt);
            const next = cloneState(this.state(appId));
            const tx = new MemoryWriteTransaction(next);
            // Everything after `fn` settles is synchronous, so closing in `finally` leaves no gap for a leaked tx.
            try {
                const result = await fn(tx);
                assertTransactionDeadline(deadlineAt);
                if (limits.stateRowsLimit !== undefined || limits.stateBytesLimit !== undefined) {
                    const usage = resourceUsageForState(next);
                    if (limits.stateRowsLimit !== undefined && usage.stateRows > limits.stateRowsLimit) {
                        throw new Error(`State row limit exceeded (${limits.stateRowsLimit}).`);
                    }
                    if (limits.stateBytesLimit !== undefined && usage.stateBytes > limits.stateBytesLimit) {
                        throw new Error(`State byte limit exceeded (${limits.stateBytesLimit}).`);
                    }
                }
                assertTransactionDeadline(deadlineAt);
                tx.commitChanges();
                this.states.set(appId, next);
                return result;
            }
            finally {
                tx.closed = true;
            }
        });
    }
    async recordMetrics(appId: string, metrics: DatabaseMetrics): Promise<void> {
        await this.serialized(appId, async () => {
            const current = this.state(appId);
            const next = {
                ...current,
                metrics: [...current.metrics.slice(-99), { ...metrics }]
            };
            resourceUsageByState.set(next, resourceUsageForState(current));
            this.states.set(appId, next);
        });
    }
    async inspect(appId: string): Promise<unknown> {
        const state = this.state(appId);
        return {
            apiVersion: state.manifest?.apiVersion ?? null,
            indexCodecVersion: state.manifest?.indexCodecVersion ?? null,
            indexes: Array.from(state.metadata, ([key, metadata]) => {
                const [table, name] = key.split("\u0000");
                return { name, table, ...metadata };
            }).sort((left, right) => `${left.table}.${left.name}`.localeCompare(`${right.table}.${right.name}`)),
            failedIndexes: state.failures.map((failure) => ({
                error: failure.error,
                name: failure.indexName,
                schemaHash: failure.schemaHash,
                state: "failed",
                table: failure.tableName,
                updatedAt: failure.at
            })),
            metrics: state.metrics.map((metric) => ({ ...metric })),
            schemaHash: state.manifest?.schemaHash ?? null
        };
    }
    async countRows(appId: string, table: string): Promise<number> {
        return this.state(appId).rows.get(table)?.size ?? 0;
    }
    // `limit` bounds how many rows are cloned, so a bounded inspection read
    // does not copy a whole table to keep a slice of it.
    async listRows(appId: string, table: string, limit: number = Number.POSITIVE_INFINITY): Promise<StoredRow[]> {
        const rows: StoredRow[] = [];
        for (const row of this.state(appId).rows.get(table)?.values() ?? []) {
            if (rows.length >= limit) {
                break;
            }
            rows.push(cloneRow(row));
        }
        return rows;
    }
    async getRow(appId: string, table: string, id: string): Promise<StoredRow | null> {
        const row = this.state(appId).rows.get(table)?.get(id);
        return row ? cloneRow(row) : null;
    }
    async deleteAppDatabase(appId: string): Promise<number> {
        return this.serialized(appId, async () => {
            const state = this.states.get(appId);
            const count = state ? resourceUsageForState(state).stateRows : 0;
            const version = Math.max(state?.changeVersion ?? 0, this.deletedVersionFloor) + 1;
            assertAppChangeVersion(version);
            this.deletedVersionFloor = version;
            this.states.delete(appId);
            return count;
        });
    }
    async resourceUsage(appId: string): Promise<ResourceUsage> {
        return { ...resourceUsageForState(this.state(appId)) };
    }
    async serialized<T>(appId: string, fn: () => Promise<T>): Promise<T> {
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
