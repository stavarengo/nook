import type { Row } from "./query.js";
import type { TableDeletion } from "./schema-change.js";
import type { DatabaseManifest } from "./schema.js";
export type StoredRow = Row;
export type AppRowChange = {
    table: string;
    id: string;
    before: StoredRow | null;
    after: StoredRow | null;
};
export type AppChangeResetReason = "schema" | "identity" | "overflow" | "delete";
/** Each row keeps its first before value and last after value. Publish the transaction atomically. */
export type AppChangeTransaction = {
    version: number;
    kind: "rows";
    changes: AppRowChange[];
} | {
    version: number;
    kind: "reset";
    reason: AppChangeResetReason;
};
export type AppChangesPage = {
    headVersion: number;
    oldestVersion: number;
    transactions: AppChangeTransaction[];
    hasMore: boolean;
    resetRequired: boolean;
};
export type AppChangesOptions = {
    limit?: number;
};
export const APP_CHANGE_JOURNAL_LIMITS = {
    maxChanges: 256,
    maxTransactionBytes: 64 * 1024,
    maxTransactions: 256,
    maxRetainedBytes: 2 * 1024 * 1024,
    defaultPageSize: 32,
    maxPageSize: 128
} as const;
export function assertAppChangeVersion(version: number): void {
    if (!Number.isSafeInteger(version) || version < 0) {
        throw new Error("A database change version must be a nonnegative safe integer.");
    }
}
export function appChangePageSize(options: AppChangesOptions = {}): number {
    const limit = options.limit ?? APP_CHANGE_JOURNAL_LIMITS.defaultPageSize;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > APP_CHANGE_JOURNAL_LIMITS.maxPageSize) {
        throw new Error(`A database change page must contain between 1 and ${APP_CHANGE_JOURNAL_LIMITS.maxPageSize} transactions.`);
    }
    return limit;
}
export type StoredGuestSession = {
    expiresAt: string;
    origin: string;
    sessionId: string;
    tokenHash: string;
    upgradedTo?: string;
    userId: string;
};
export type IndexEntry = {
    row: StoredRow;
    rowId: string;
    sortKey: Uint8Array;
};
export type IndexScanRequest = {
    after?: Uint8Array | null;
    before?: Uint8Array | null;
    appId: string;
    direction: "asc" | "desc";
    indexName: string;
    limit: number;
    lower?: Uint8Array | null;
    tableName: string;
    upper?: Uint8Array | null;
};
export type IndexCountRequest = Pick<IndexScanRequest, "appId" | "tableName" | "indexName" | "lower" | "upper" | "limit">;
export type IndexScanResult = {
    entries: IndexEntry[];
    metrics: {
        bytesRead: number;
        rowsRead: number;
    };
};
export type TransactionLimits = {
    lockTimeoutMs?: number;
    stateBytesLimit?: number;
    stateRowsLimit?: number;
    statementTimeoutMs?: number;
    timeoutMs?: number;
};
export function assertTransactionDeadline(deadlineAt: number | undefined): void {
    if (deadlineAt !== undefined && (!Number.isFinite(deadlineAt) || Date.now() >= deadlineAt)) {
        throw new Error("Database transaction timed out.");
    }
}
/** A transaction object outlives its callback when app code leaks it, so every method checks this first. */
export function assertTransactionOpen(closed: boolean): void {
    if (closed) {
        throw new Error("Transaction is closed.");
    }
}
export type DatabaseMetrics = {
    bytesRead: number;
    cursor: boolean;
    directGets: number;
    durationMs: number;
    fullScan: boolean;
    index: string | null;
    operation: string;
    queryName?: string;
    rowsRead: number;
    rowsReturned: number;
    scanCalls: number;
    table?: string;
    writes: number;
};
export interface AppReadTransaction {
    get(table: string, id: string): Promise<StoredRow | null>;
    getGuestSession(sessionId: string): Promise<StoredGuestSession | null>;
    resolveUserId(userId: string): Promise<string>;
    /** Under AppStore.read, this is the committed version of the same data snapshot. */
    readVersion?(): Promise<number>;
    schemaHash?(): Promise<string | null>;
    countIndex(request: IndexCountRequest): Promise<number>;
    scanIndex(request: IndexScanRequest): Promise<IndexScanResult>;
}
/** One encoded index key for a row. A row has one entry per index on its table. */
export type RowIndexEntry = {
    indexName: string;
    sortKey: Uint8Array;
};
export interface AppWriteTransaction extends AppReadTransaction {
    delete(table: string, id: string): Promise<boolean>;
    /** Writes the row and its index entries in one step. */
    insert(table: string, row: StoredRow, indexEntries: RowIndexEntry[]): Promise<StoredRow>;
    insertGuestSession(session: StoredGuestSession): Promise<void>;
    /**
     * Writes the row and, in the same step, makes its index entries exactly
     * `indexEntries`. Pass null when no indexed field changed.
     */
    update(table: string, id: string, row: StoredRow, indexEntries: RowIndexEntry[] | null): Promise<StoredRow | null>;
    updateGuestSession(session: StoredGuestSession): Promise<void>;
}
/** Hints for a read. A store may use them to read snapshot values with `begin`. */
export type AppReadOptions = {
    /** The caller reads `tx.readVersion()`. */
    includeVersion?: boolean;
};
export type ResourceUsage = {
    stateBytes: number;
    stateRows: number;
};
export interface AppStore {
    activateSchema(appId: string, manifest: DatabaseManifest, deleteTables?: TableDeletion[]): Promise<void>;
    countRows(appId: string, table: string): Promise<number>;
    deleteAppDatabase(appId: string): Promise<number>;
    inspect(appId: string): Promise<unknown>;
    listRows(appId: string, table: string, limit?: number): Promise<StoredRow[]>;
    read<T>(appId: string, fn: (tx: AppReadTransaction) => Promise<T>, options?: AppReadOptions): Promise<T>;
    /** A snapshot of the bounded journal. A missing version requires a new data snapshot. */
    readChanges?(appId: string, afterVersion: number, options?: AppChangesOptions): Promise<AppChangesPage>;
    recordMetrics?(appId: string, metrics: DatabaseMetrics): Promise<void>;
    resourceUsage(appId: string): Promise<ResourceUsage>;
    write<T>(appId: string, limits: TransactionLimits, fn: (tx: AppWriteTransaction) => Promise<T>): Promise<T>;
}
