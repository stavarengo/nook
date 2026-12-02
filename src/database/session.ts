import { randomUUID } from "node:crypto";
import { decodeCursor, encodeCursor, queryFingerprint } from "./cursor.js";
import { encodeIndexTuple, indexKeyFromBase64, indexKeyToBase64, prefixUpperBound } from "./index-key.js";
import { cloneJson } from "../_core/index.js";
import { byteLength, DEFAULT_APP_LIMITS } from "../artifact/shared.js";
import { createReadDatabaseApi, createWriteDatabaseApi } from "./query.js";
import type { DatabaseExecutor, DatabaseOperation, QueryTerminal, RangeOperator, ReadDatabase, SerializedQueryPlan, WriteDatabase } from "./query.js";
import { jsonByteLength } from "./json-bytes.js";
import { BUILTIN_CREATION_INDEX, MAX_INDEX_KEY_BYTES, fieldForTable, fullIndexFields, indexForTable, indexesForTable, METADATA_FIELDS, materializeRowDefaults, resolveFieldValue, validateFieldValue, validateScalar, valueForRowField, type DatabaseManifest, type SerializedTable } from "./schema.js";
import type { ScalarValue, SerializedField } from "./schema.js";
import { assertTransactionDeadline } from "./store.js";
import type { AppReadTransaction, AppStore, AppWriteTransaction, DatabaseMetrics, TransactionLimits } from "./store.js";
import type { RowIndexEntry, StoredRow } from "./store.js";
export type DatabaseReadLimits = {
    maxBytesRead: number;
    maxDirectGets: number;
    maxIndexKeyBytes: number;
    maxRowsRead: number;
    maxRowsReturned: number;
    maxScanCalls: number;
    maxValueBytes: number;
    maxWrites: number;
};
export const DEFAULT_DATABASE_LIMITS: DatabaseReadLimits = {
    maxBytesRead: 4 * 1024 * 1024,
    maxDirectGets: 1000,
    maxIndexKeyBytes: MAX_INDEX_KEY_BYTES,
    maxRowsRead: 5000,
    maxRowsReturned: 1000,
    maxScanCalls: 100,
    maxValueBytes: DEFAULT_APP_LIMITS.maxValueBytes,
    maxWrites: 1000
};
async function recordMetrics(store: AppStore, appId: string, metrics: DatabaseMetrics): Promise<void> {
    const backgroundStore = store as AppStore & {
        queueMetrics?: (appId: string, metrics: DatabaseMetrics) => void;
    };
    if (typeof backgroundStore.queueMetrics === "function") {
        try {
            backgroundStore.queueMetrics(appId, metrics);
        }
        catch {
            // Diagnostic failures must not change the result of a database operation.
        }
        return;
    }
    await store.recordMetrics?.(appId, metrics).catch(() => undefined);
}
// Check after write-lock admission, or inside the read snapshot, before app code runs.
async function assertSessionSchema(tx: AppReadTransaction, manifest: DatabaseManifest): Promise<void> {
    if (tx.schemaHash === undefined) {
        return;
    }
    const activeSchemaHash = await tx.schemaHash();
    if (activeSchemaHash !== manifest.schemaHash &&
        !(activeSchemaHash === null && Object.keys(manifest.schema).length === 0)) {
        throw new Error("Database schema changed. Retry this operation.");
    }
}
function finiteInteger(value: unknown, name: string, min: number, max: number): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    }
    return parsed;
}
function assertBudget(name: keyof Budget, budget: Budget, limits: DatabaseReadLimits): void {
    const mapping: Record<keyof Budget, keyof DatabaseReadLimits> = {
        bytesRead: "maxBytesRead",
        directGets: "maxDirectGets",
        rowsRead: "maxRowsRead",
        rowsReturned: "maxRowsReturned",
        scanCalls: "maxScanCalls",
        writes: "maxWrites"
    };
    if (budget[name] > limits[mapping[name]]) {
        throw new Error(`Database ${name} limit exceeded (${limits[mapping[name]]}).`);
    }
}
// App code may pass `null` for an optional field to mean "no value". JSON drops
// `undefined` keys on the way through the worker, so `null` is the only way a
// patch can clear an optional field. Stored rows never carry `null`.
function suppliedValue(field: SerializedField, value: unknown): unknown {
    return value === null && field.optional === true ? undefined : value;
}
function assertValueBytes(value: unknown, path: string, maxBytes: number): void {
    if (value !== undefined && byteLength(value) > maxBytes) {
        throw new Error(`Value for ${path} exceeds ${maxBytes} bytes.`);
    }
}
// Existing oversized fields can stay unchanged. Newly stored values must fit.
function assertChangedValueBytes(tableName: string, table: SerializedTable, previous: Record<string, unknown>, row: Record<string, unknown>, maxBytes: number): void {
    for (const fieldName of Object.keys(table.fields)) {
        if (!Object.is(previous[fieldName], row[fieldName])) {
            assertValueBytes(row[fieldName], `${tableName}.${fieldName}`, maxBytes);
        }
    }
}
// Builds the stored columns for an insert. Optional fields without a value are
// left out of the row entirely.
function validateInsert(tableName: string, table: SerializedTable, value: Record<string, unknown>): Record<string, unknown> {
    for (const key of Object.keys(value)) {
        if (METADATA_FIELDS.has(key)) {
            throw new Error(`Nook manages ${tableName}.${key}; app code cannot set it directly.`);
        }
        if (!Object.prototype.hasOwnProperty.call(table.fields, key)) {
            throw new Error(`Unknown field for ${tableName}: ${key}`);
        }
    }
    const row: Record<string, unknown> = {};
    for (const [fieldName, field] of Object.entries(table.fields)) {
        const supplied = suppliedValue(field, value[fieldName]);
        const resolved = supplied === undefined ? resolveFieldValue(field, {}, fieldName) : supplied;
        validateFieldValue(field, resolved, `${tableName}.${fieldName}`);
        if (resolved !== undefined) {
            row[fieldName] = resolved;
        }
    }
    return row;
}
// Returns the validated patch. A key whose value is `undefined` clears an
// optional field; `applyPatch` removes it from the row.
function validatePatch(tableName: string, table: SerializedTable, patch: Record<string, unknown>, maxValueBytes: number): Record<string, unknown> {
    const clean: Record<string, unknown> = {};
    for (const [fieldName, raw] of Object.entries(patch)) {
        if (METADATA_FIELDS.has(fieldName)) {
            throw new Error(`Nook manages ${tableName}.${fieldName}; app code cannot update it directly.`);
        }
        if (!Object.prototype.hasOwnProperty.call(table.fields, fieldName)) {
            throw new Error(`Unknown field for ${tableName}: ${fieldName}`);
        }
        const field = table.fields[fieldName];
        const supplied = suppliedValue(field, raw);
        const value = supplied === undefined && Object.prototype.hasOwnProperty.call(field, "defaultValue")
            ? field.defaultValue
            : supplied;
        validateFieldValue(field, value, `${tableName}.${fieldName}`);
        assertValueBytes(value, `${tableName}.${fieldName}`, maxValueBytes);
        clean[fieldName] = value;
    }
    return clean;
}
function applyPatch(current: StoredRow, patch: Record<string, unknown>): Record<string, unknown> {
    const row: Record<string, unknown> = { ...current };
    for (const [fieldName, value] of Object.entries(patch)) {
        if (value === undefined) {
            delete row[fieldName];
        }
        else {
            row[fieldName] = value;
        }
    }
    return row;
}
function indexEntries(table: SerializedTable, row: Record<string, unknown>, maxBytes: number): RowIndexEntry[] {
    return indexesForTable(table).map((index) => ({
        indexName: index.name,
        sortKey: encodeIndexTuple(fullIndexFields(index).map((fieldName) => valueForRowField("row", table, row, fieldName)), maxBytes)
    }));
}
function queryShape(appId: string, manifest: DatabaseManifest, plan: SerializedQueryPlan): string {
    return JSON.stringify({
        clauses: plan.clauses,
        appId,
        index: plan.index,
        order: plan.order,
        schemaHash: manifest.schemaHash,
        table: plan.table
    });
}
function canonicalBounds(table: SerializedTable, plan: SerializedQueryPlan, maxIndexKeyBytes: number): {
    lower: Uint8Array;
    upper: Uint8Array | null;
} {
    const index = indexForTable(table, plan.index);
    if (!index) {
        throw new Error(`Unknown index ${plan.table}.${plan.index}.`);
    }
    const fields = fullIndexFields(index);
    const eqValues: Array<ScalarValue | undefined> = [];
    let rangeFieldIndex = -1;
    let lower: Uint8Array | null = null;
    let upper: Uint8Array | null = null;
    const seenRangeOps = new Set<RangeOperator>();
    let lowerBoundSeen = false;
    let upperBoundSeen = false;
    for (const clause of plan.clauses ?? []) {
        const expectedField = fields[eqValues.length];
        if (rangeFieldIndex >= 0) {
            if (clause.field !== fields[rangeFieldIndex] || clause.op === "eq") {
                throw new Error(`Index ranges may use equality fields followed by bounds on one next field.`);
            }
        }
        else if (clause.field !== expectedField) {
            throw new Error(`Index ${plan.table}.${plan.index} expected field ${expectedField}, received ${clause.field}.`);
        }
        const field = fieldForTable(table, clause.field);
        if (!field) {
            throw new Error(`Unknown field ${plan.table}.${clause.field}.`);
        }
        if (clause.op === "eq") {
            // `eq(field, null)` or `eq(field, undefined)` on an optional field matches
            // rows where the field is absent. The worker's JSON transport turns
            // `undefined` into a missing key, so `null` is the wire form.
            const value = suppliedValue(field, clause.value);
            validateFieldValue(field, value, `${plan.table}.${clause.field}`);
            eqValues.push(value);
            continue;
        }
        // Range bounds need a present value to compare against.
        validateScalar(field, clause.value, `${plan.table}.${clause.field}`);
        rangeFieldIndex = eqValues.length;
        if (seenRangeOps.has(clause.op)) {
            throw new Error(`Duplicate ${clause.op} bound for ${plan.table}.${clause.field}.`);
        }
        seenRangeOps.add(clause.op);
        if (clause.op === "gt" || clause.op === "gte") {
            if (lowerBoundSeen) {
                throw new Error(`Index range has more than one lower bound for ${plan.table}.${clause.field}.`);
            }
            lowerBoundSeen = true;
        }
        else {
            if (upperBoundSeen) {
                throw new Error(`Index range has more than one upper bound for ${plan.table}.${clause.field}.`);
            }
            upperBoundSeen = true;
        }
        const encoded = encodeIndexTuple([...eqValues, clause.value], maxIndexKeyBytes);
        if (clause.op === "gt") {
            lower = prefixUpperBound(encoded);
        }
        else if (clause.op === "gte") {
            lower = encoded;
        }
        else if (clause.op === "lt") {
            upper = encoded;
        }
        else if (clause.op === "lte") {
            upper = prefixUpperBound(encoded);
        }
    }
    const prefix = encodeIndexTuple(eqValues, maxIndexKeyBytes);
    if (rangeFieldIndex >= 0 && lower === null) {
        // A range clause only matches present values. Absent optional values sort
        // before every present value, so an upper-bound-only range starts just
        // past the absent marker instead of at the prefix.
        lower = prefixUpperBound(encodeIndexTuple([...eqValues, undefined], maxIndexKeyBytes));
    }
    return {
        lower: lower ?? prefix,
        upper: upper ?? prefixUpperBound(prefix)
    };
}
function terminalLimit(terminal: Exclude<QueryTerminal, {
    kind: "count";
}>, limits: DatabaseReadLimits): {
    requested: number;
    scan: number;
} {
    if (terminal.kind === "first") {
        return { requested: 1, scan: 1 };
    }
    if (terminal.kind === "take") {
        const requested = finiteInteger(terminal.count, "take count", 0, limits.maxRowsReturned);
        return { requested, scan: requested };
    }
    if (terminal.kind === "paginate") {
        const requested = finiteInteger(terminal.options.numItems, "pagination numItems", 1, limits.maxRowsReturned);
        return { requested, scan: requested + 1 };
    }
    return { requested: limits.maxRowsReturned, scan: limits.maxRowsReturned + 1 };
}
type Budget = {
    bytesRead: number;
    directGets: number;
    rowsRead: number;
    rowsReturned: number;
    scanCalls: number;
    writes: number;
};
type ExecutionContext = {
    budget: Budget;
    capability: "read" | "write";
    changedTables: Set<string>;
    closed: boolean;
    metrics: DatabaseMetrics;
    operationError?: unknown;
    operationFailed: boolean;
    operationQueue: Promise<void>;
    readTables: Set<string>;
    tx: AppReadTransaction | AppWriteTransaction;
};
export type DatabaseReadOutcome<T> = {
    readMetrics?: Pick<DatabaseMetrics, "bytesRead" | "rowsRead" | "rowsReturned" | "directGets" | "scanCalls">;
    readTables: string[];
    result: T;
    version?: number;
};
export class DatabaseSession {
    authorize?: (tx: AppReadTransaction) => Promise<void>;
    cursorSecret: string;
    appId: string;
    limits: DatabaseReadLimits;
    manifest: DatabaseManifest;
    queryName?: string;
    store: AppStore;
    transactionLimits: TransactionLimits;
    constructor({ authorize, cursorSecret, appId, limits = {}, manifest, queryName, store, transactionLimits = {} }: {
        authorize?: (tx: AppReadTransaction) => Promise<void>;
        cursorSecret: string;
        appId: string;
        limits?: Partial<DatabaseReadLimits>;
        manifest: DatabaseManifest;
        queryName?: string;
        store: AppStore;
        transactionLimits?: TransactionLimits;
    }) {
        this.authorize = authorize;
        this.cursorSecret = cursorSecret;
        this.appId = appId;
        this.limits = {
            ...DEFAULT_DATABASE_LIMITS,
            ...limits,
            maxValueBytes: limits.maxValueBytes ?? DEFAULT_DATABASE_LIMITS.maxValueBytes
        };
        this.manifest = manifest;
        this.queryName = queryName;
        this.store = store;
        this.transactionLimits = transactionLimits;
    }
    async activate(): Promise<void> {
        await this.store.activateSchema(this.appId, this.manifest);
    }
    createContext(tx: AppReadTransaction | AppWriteTransaction, capability: "read" | "write"): ExecutionContext {
        return {
            budget: { bytesRead: 0, directGets: 0, rowsRead: 0, rowsReturned: 0, scanCalls: 0, writes: 0 },
            capability,
            changedTables: new Set(),
            closed: false,
            metrics: {
                bytesRead: 0,
                cursor: false,
                directGets: 0,
                durationMs: 0,
                fullScan: false,
                index: null,
                operation: capability,
                queryName: this.queryName,
                rowsRead: 0,
                rowsReturned: 0,
                scanCalls: 0,
                writes: 0
            },
            operationFailed: false,
            operationQueue: Promise.resolve(),
            readTables: new Set(),
            tx
        };
    }
    executor(context: ExecutionContext): DatabaseExecutor {
        return {
            execute: (operation) => {
                if (context.closed) {
                    return Promise.reject(new Error("A database call ran after its transaction ended. Await every database call before the handler returns."));
                }
                const result = context.operationQueue.then(() => {
                    if (context.operationFailed) {
                        throw context.operationError;
                    }
                    return this.executeOperation(context, operation);
                });
                context.operationQueue = result.then(() => undefined, (error) => {
                    if (!context.operationFailed) {
                        context.operationFailed = true;
                        context.operationError = error;
                    }
                });
                return result;
            }
        };
    }
    async runHandler<T, DB extends ReadDatabase | WriteDatabase>(context: ExecutionContext, handler: (db: DB, executor: DatabaseExecutor) => Promise<T>, createDb: (schema: DatabaseManifest["schema"], executor: DatabaseExecutor) => DB): Promise<T> {
        const executor = this.executor(context);
        let result: T | undefined;
        let handlerError: unknown;
        let handlerFailed = false;
        try {
            result = await handler(createDb(this.manifest.schema, executor), executor);
        }
        catch (error) {
            handlerFailed = true;
            handlerError = error;
        }
        // An operation chained off an earlier one can be queued while we wait, so drain until the queue stops growing.
        // Closing in the same tick as the last check leaves no gap for a late call to slip in.
        let drained: Promise<void>;
        do {
            drained = context.operationQueue;
            await drained;
        } while (drained !== context.operationQueue);
        context.closed = true;
        if (handlerFailed) {
            throw handlerError;
        }
        if (context.operationFailed) {
            throw context.operationError;
        }
        return result as T;
    }
    async read<T>(handler: (db: ReadDatabase, executor: DatabaseExecutor) => Promise<T>): Promise<T> {
        const outcome = await this.readTracked(handler);
        return outcome.result;
    }
    async readTracked<T>(handler: (db: ReadDatabase, executor: DatabaseExecutor) => Promise<T>, { includeVersion = false }: {
        includeVersion?: boolean;
    } = {}): Promise<DatabaseReadOutcome<T>> {
        const startedAt = Date.now();
        const contextHolder: {
            context?: ExecutionContext;
        } = {};
        try {
            return await this.store.read(this.appId, async (tx) => {
                await this.authorize?.(tx);
                await assertSessionSchema(tx, this.manifest);
                const version = includeVersion ? await tx.readVersion?.() : undefined;
                const context = this.createContext(tx, "read");
                contextHolder.context = context;
                const result = await this.runHandler(context, handler, createReadDatabaseApi);
                return {
                    readTables: Array.from(context.readTables).sort(),
                    result,
                    ...(version === undefined ? {} : { version }),
                    ...(includeVersion ? { readMetrics: {
                            bytesRead: context.budget.bytesRead,
                            rowsRead: context.budget.rowsRead,
                            rowsReturned: context.budget.rowsReturned,
                            directGets: context.budget.directGets,
                            scanCalls: context.budget.scanCalls
                        } } : {})
                };
            }, includeVersion ? { includeVersion } : undefined);
        }
        finally {
            if (contextHolder.context) {
                contextHolder.context.metrics.durationMs = Date.now() - startedAt;
                await recordMetrics(this.store, this.appId, contextHolder.context.metrics);
            }
        }
    }
    async write<T>(handler: (db: WriteDatabase, executor: DatabaseExecutor) => Promise<T>): Promise<{
        changedTables: string[];
        result: T;
    }> {
        const startedAt = Date.now();
        const contextHolder: {
            context?: ExecutionContext;
        } = {};
        let committed = false;
        try {
            const outcome = await this.store.write(this.appId, this.transactionLimits, async (tx) => {
                await this.authorize?.(tx);
                await assertSessionSchema(tx, this.manifest);
                const context = this.createContext(tx, "write");
                contextHolder.context = context;
                const result = await this.runHandler(context, handler, createWriteDatabaseApi);
                return { changedTables: Array.from(context.changedTables).sort(), result };
            });
            committed = true;
            return outcome;
        }
        finally {
            if (contextHolder.context) {
                contextHolder.context.metrics.durationMs = Date.now() - startedAt;
                // A rolled back transaction wrote nothing, so its row counts are not real writes.
                if (!committed) {
                    contextHolder.context.metrics.writes = 0;
                }
                await recordMetrics(this.store, this.appId, contextHolder.context.metrics);
            }
        }
    }
    // Use an existing transaction so an upgrade hook commits with reference transfer.
    async writeInTransaction<T>(tx: AppWriteTransaction, handler: (db: WriteDatabase, executor: DatabaseExecutor) => Promise<T>): Promise<{
        changedTables: string[];
        result: T;
    }> {
        await this.authorize?.(tx);
        await assertSessionSchema(tx, this.manifest);
        const context = this.createContext(tx, "write");
        const result = await this.runHandler(context, handler, createWriteDatabaseApi);
        return { changedTables: Array.from(context.changedTables).sort(), result };
    }
    // Call after the app's upgrade hook and before retiring the guest in the same transaction.
    async transferUserReferences(tx: AppWriteTransaction, guestUserId: string, userId: string, { deadlineAt = Date.now() + (this.transactionLimits.timeoutMs ?? 10_000) }: {
        deadlineAt?: number;
    } = {}): Promise<{
        changedTables: string[];
    }> {
        assertTransactionDeadline(deadlineAt);
        validateScalar({ kind: "userId" }, guestUserId, "guest user ID");
        validateScalar({ kind: "userId" }, userId, "account user ID");
        const changedTables = new Set<string>();
        const activeSchemaHash = await tx.schemaHash?.();
        if (activeSchemaHash !== this.manifest.schemaHash &&
            !(activeSchemaHash === null && Object.keys(this.manifest.schema).length === 0)) {
            throw new Error("Database schema changed during guest upgrade.");
        }
        if (guestUserId === userId) {
            assertTransactionDeadline(deadlineAt);
            return { changedTables: [] };
        }
        const updatedAt = new Date().toISOString();
        for (const [tableName, table] of Object.entries(this.manifest.schema)) {
            assertTransactionDeadline(deadlineAt);
            const referenceFields = Object.entries(table.fields)
                .filter(([, field]) => field.kind === "userId")
                .map(([fieldName]) => fieldName);
            if (referenceFields.length === 0) {
                continue;
            }
            let after: Uint8Array | null = null;
            while (true) {
                assertTransactionDeadline(deadlineAt);
                const page = await tx.scanIndex({
                    after,
                    appId: this.appId,
                    direction: "asc",
                    indexName: BUILTIN_CREATION_INDEX,
                    limit: 500,
                    tableName
                });
                if (page.entries.length === 0) {
                    break;
                }
                for (const entry of page.entries) {
                    assertTransactionDeadline(deadlineAt);
                    const fields = referenceFields.filter((fieldName) => valueForRowField(tableName, table, entry.row, fieldName) === guestUserId);
                    if (fields.length === 0) {
                        continue;
                    }
                    const row: StoredRow = { ...materializeRowDefaults(tableName, table, entry.row), updatedAt };
                    for (const fieldName of fields) {
                        row[fieldName] = userId;
                    }
                    assertChangedValueBytes(tableName, table, entry.row, row, this.limits.maxValueBytes);
                    const entries = indexEntries(table, row, this.limits.maxIndexKeyBytes);
                    if (!(await tx.update(tableName, row.id, row, entries))) {
                        throw new Error("A user reference row disappeared during guest upgrade.");
                    }
                    assertTransactionDeadline(deadlineAt);
                    changedTables.add(tableName);
                }
                after = page.entries.at(-1)!.sortKey;
                if (page.entries.length < 500) {
                    break;
                }
            }
        }
        assertTransactionDeadline(deadlineAt);
        return { changedTables: Array.from(changedTables).sort() };
    }
    async executeOperation(context: ExecutionContext, operation: DatabaseOperation): Promise<unknown> {
        const kind = operation.kind;
        if (!["delete", "get", "insert", "query", "update"].includes(String(kind))) {
            throw new Error(`Unsupported database operation: ${String(kind)}`);
        }
        // Coercing a row object here produces "[object Object]" and a silent miss,
        // so reject the wrong shape at the boundary instead.
        if (kind === "delete" || kind === "get" || kind === "update") {
            const id = operation.id;
            if (typeof id !== "string") {
                throw new Error(`Database ${kind} id must be a string.`);
            }
        }
        const tableName = operation.kind === "query" ? operation.plan.table : operation.table;
        if (!Object.prototype.hasOwnProperty.call(this.manifest.schema, tableName)) {
            throw new Error(`Unknown table: ${tableName}`);
        }
        const table = this.manifest.schema[tableName];
        if (operation.kind === "get") {
            context.readTables.add(operation.table);
            context.budget.directGets += 1;
            assertBudget("directGets", context.budget, this.limits);
            const stored = await context.tx.get(operation.table, operation.id);
            const row = stored ? materializeRowDefaults(operation.table, table, stored) : null;
            if (row) {
                context.budget.rowsRead += 1;
                context.budget.bytesRead += jsonByteLength(row);
                context.budget.rowsReturned += 1;
                assertBudget("rowsRead", context.budget, this.limits);
                assertBudget("bytesRead", context.budget, this.limits);
                assertBudget("rowsReturned", context.budget, this.limits);
            }
            context.metrics.directGets = context.budget.directGets;
            context.metrics.rowsRead = context.budget.rowsRead;
            context.metrics.rowsReturned = context.budget.rowsReturned;
            context.metrics.bytesRead = context.budget.bytesRead;
            context.metrics.operation = "get";
            context.metrics.table = operation.table;
            return row ? cloneJson(row) : null;
        }
        if (operation.kind === "query") {
            context.readTables.add(operation.plan.table);
            return this.executeQuery(context, table, operation.plan, operation.terminal);
        }
        if (context.capability !== "write") {
            throw new Error("Query handlers have a read-only database capability.");
        }
        const tx = context.tx as AppWriteTransaction;
        context.budget.writes += 1;
        assertBudget("writes", context.budget, this.limits);
        // budget.writes counts attempts against the limit. metrics.writes counts rows
        // that actually changed, so each branch below increments it only on a real write.
        context.metrics.operation = operation.kind;
        context.metrics.table = operation.table;
        if (operation.kind === "insert") {
            const timestamp = new Date().toISOString();
            const row = {
                ...validateInsert(operation.table, table, operation.value),
                createdAt: timestamp,
                id: randomUUID(),
                updatedAt: timestamp
            };
            assertChangedValueBytes(operation.table, table, {}, row, this.limits.maxValueBytes);
            await tx.insert(operation.table, row, indexEntries(table, row, this.limits.maxIndexKeyBytes));
            context.changedTables.add(operation.table);
            context.metrics.writes += 1;
            return cloneJson(row);
        }
        if (operation.kind === "update") {
            const stored = await tx.get(operation.table, operation.id);
            const current = stored ? materializeRowDefaults(operation.table, table, stored) : null;
            if (current) {
                context.budget.rowsRead += 1;
                context.budget.bytesRead += jsonByteLength(current);
                assertBudget("rowsRead", context.budget, this.limits);
                assertBudget("bytesRead", context.budget, this.limits);
                context.metrics.rowsRead = context.budget.rowsRead;
                context.metrics.bytesRead = context.budget.bytesRead;
            }
            if (!stored || !current) {
                return null;
            }
            const row: StoredRow = {
                ...applyPatch(current, validatePatch(operation.table, table, operation.patch, this.limits.maxValueBytes)),
                id: current.id,
                createdAt: current.createdAt,
                updatedAt: new Date().toISOString()
            };
            assertChangedValueBytes(operation.table, table, stored, row, this.limits.maxValueBytes);
            // Replace index entries only when an indexed field changed.
            const indexChanged = indexesForTable(table).some((index) => index.fields.some((fieldName) => !Object.is(current[fieldName], row[fieldName])));
            await tx.update(operation.table, current.id, row, indexChanged ? indexEntries(table, row, this.limits.maxIndexKeyBytes) : null);
            context.changedTables.add(operation.table);
            context.metrics.writes += 1;
            return cloneJson(row);
        }
        if (operation.kind === "delete") {
            const deleted = await tx.delete(operation.table, operation.id);
            if (deleted) {
                context.changedTables.add(operation.table);
                context.metrics.writes += 1;
            }
            return deleted;
        }
        throw new Error(`Unsupported database operation: ${String((operation as DatabaseOperation).kind)}`);
    }
    async executeQuery(context: ExecutionContext, table: SerializedTable, plan: SerializedQueryPlan, terminal: QueryTerminal): Promise<unknown> {
        context.metrics.table = plan.table;
        if (plan.order !== "asc" && plan.order !== "desc") {
            throw new Error(`Invalid query order: ${plan.order}`);
        }
        const { lower, upper } = canonicalBounds(table, plan, this.limits.maxIndexKeyBytes);
        if (terminal.kind === "count") {
            context.budget.scanCalls += 1;
            assertBudget("scanCalls", context.budget, this.limits);
            const count = await context.tx.countIndex({
                appId: this.appId,
                indexName: plan.index,
                tableName: plan.table,
                lower,
                upper,
                limit: Math.max(0, this.limits.maxRowsRead - context.budget.rowsRead) + 1
            });
            context.budget.rowsRead += count;
            assertBudget("rowsRead", context.budget, this.limits);
            context.metrics = {
                ...context.metrics,
                index: plan.index,
                operation: "count",
                rowsRead: context.budget.rowsRead,
                scanCalls: context.budget.scanCalls
            };
            return count;
        }
        const { requested, scan } = terminalLimit(terminal, this.limits);
        const shapeFingerprint = queryFingerprint(queryShape(this.appId, this.manifest, plan));
        let after: Uint8Array | null = null;
        let before: Uint8Array | null = null;
        let cursorUsed = false;
        const pagination = terminal.kind === "paginate" ? terminal.options : null;
        if (pagination?.cursor) {
            const payload = decodeCursor(pagination.cursor, this.cursorSecret);
            if (payload.schemaHash !== this.manifest.schemaHash) {
                throw new Error("Pagination cursor belongs to a stale schema.");
            }
            if (payload.queryFingerprint !== shapeFingerprint || payload.direction !== plan.order) {
                throw new Error("Pagination cursor does not match this query.");
            }
            cursorUsed = true;
            if (plan.order === "asc") {
                after = indexKeyFromBase64(payload.key);
            }
            else {
                before = indexKeyFromBase64(payload.key);
            }
        }
        context.budget.scanCalls += 1;
        assertBudget("scanCalls", context.budget, this.limits);
        const result = await context.tx.scanIndex({
            after,
            before,
            appId: this.appId,
            direction: plan.order,
            indexName: plan.index,
            limit: scan,
            lower,
            tableName: plan.table,
            upper
        });
        context.budget.rowsRead += result.metrics.rowsRead;
        context.budget.bytesRead += result.metrics.bytesRead;
        assertBudget("rowsRead", context.budget, this.limits);
        assertBudget("bytesRead", context.budget, this.limits);
        const hasMore = result.entries.length > requested;
        const selected = result.entries.slice(0, requested);
        const defaultFieldNames = Object.entries(table.fields)
            .filter(([, field]) => field.defaultValue !== undefined)
            .map(([name]) => name);
        const rows = [];
        for (const [index, entry] of result.entries.entries()) {
            const row = materializeRowDefaults(plan.table, table, entry.row);
            // The scan charged stored bytes. Also count defaults, including lookahead rows.
            if (defaultFieldNames.some((name) => entry.row[name] === undefined)) {
                context.budget.bytesRead += Math.max(0, jsonByteLength(row) - jsonByteLength(entry.row));
                assertBudget("bytesRead", context.budget, this.limits);
            }
            if (index < requested) {
                rows.push(cloneJson(row));
            }
        }
        context.budget.rowsReturned += rows.length;
        assertBudget("rowsReturned", context.budget, this.limits);
        context.metrics = {
            ...context.metrics,
            bytesRead: context.budget.bytesRead,
            cursor: cursorUsed,
            directGets: context.budget.directGets,
            index: plan.index,
            operation: terminal.kind,
            rowsRead: context.budget.rowsRead,
            rowsReturned: context.budget.rowsReturned,
            scanCalls: context.budget.scanCalls,
            table: plan.table
        };
        if (terminal.kind === "first") {
            return rows[0] ?? null;
        }
        if (terminal.kind === "paginate") {
            const last = selected.at(-1);
            const continueCursor = hasMore && last
                ? encodeCursor({
                    direction: plan.order,
                    key: indexKeyToBase64(last.sortKey),
                    queryFingerprint: shapeFingerprint,
                    schemaHash: this.manifest.schemaHash,
                    version: 1
                }, this.cursorSecret)
                : null;
            return {
                continueCursor,
                isDone: !hasMore,
                page: rows
            };
        }
        if (terminal.kind === "collect" && hasMore) {
            throw new Error(`collect() exceeded the ${this.limits.maxRowsReturned} row return limit. Use paginate().`);
        }
        return rows;
    }
}
