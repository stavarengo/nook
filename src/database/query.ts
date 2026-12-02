// NaN and Infinity have no JSON form. An action sends every database operation
// to the server as JSON, which turns them into `null`, and `null` means "clear this optional
// field" or "match rows where it is absent". Reject them here, before
// serialization, with the same message the store uses.
function assertFiniteNumber(path: string, value: unknown): void {
    if (typeof value === "number" && !Number.isFinite(value)) {
        throw new Error(`Expected ${path} to be a finite number. NaN and Infinity cannot be stored.`);
    }
}
function assertFiniteNumbers(table: string, values: unknown): void {
    if (values === null || typeof values !== "object") {
        return;
    }
    for (const [field, value] of Object.entries(values)) {
        assertFiniteNumber(`${table}.${field}`, value);
    }
}
class IndexRangeBuilder implements IndexRange {
    clauses: RangeClause[];
    table: string;
    constructor(table: string, clauses: RangeClause[] = []) {
        this.clauses = clauses;
        this.table = table;
    }
    add(op: RangeOperator, field: string, value: unknown): IndexRangeBuilder {
        assertFiniteNumber(`${this.table}.${field}`, value);
        return new IndexRangeBuilder(this.table, [...this.clauses, { field, op, value }]);
    }
    eq(field: string, value: unknown): IndexRangeBuilder {
        return this.add("eq", field, value);
    }
    gt(field: string, value: unknown): IndexRangeBuilder {
        return this.add("gt", field, value);
    }
    gte(field: string, value: unknown): IndexRangeBuilder {
        return this.add("gte", field, value);
    }
    lt(field: string, value: unknown): IndexRangeBuilder {
        return this.add("lt", field, value);
    }
    lte(field: string, value: unknown): IndexRangeBuilder {
        return this.add("lte", field, value);
    }
}
import type { InsertColumns, Schema, SerializedSchema, TableColumns } from "./schema.js";
export type QueryOrder = "asc" | "desc";
export type RangeOperator = "eq" | "gt" | "gte" | "lt" | "lte";
export type RangeClause = {
    field: string;
    op: RangeOperator;
    value: unknown;
};
export type SerializedQueryPlan = {
    clauses: RangeClause[];
    index: string;
    order: QueryOrder;
    table: string;
};
export type PaginationOptions = {
    cursor: string | null;
    numItems: number;
};
export type PaginationResult<T> = {
    continueCursor: string | null;
    isDone: boolean;
    page: T[];
};
export type DatabaseOperation = {
    kind: "get";
    id: string;
    table: string;
} | {
    kind: "insert";
    table: string;
    value: Record<string, unknown>;
} | {
    kind: "update";
    id: string;
    patch: Record<string, unknown>;
    table: string;
} | {
    kind: "delete";
    id: string;
    table: string;
} | {
    kind: "query";
    plan: SerializedQueryPlan;
    terminal: QueryTerminal;
};
export type QueryTerminal = {
    kind: "count";
} | {
    kind: "collect";
} | {
    kind: "first";
} | {
    count: number;
    kind: "take";
} | {
    kind: "paginate";
    options: PaginationOptions;
};
export type DatabaseExecutor = {
    execute(operation: DatabaseOperation): Promise<unknown>;
};
export type Row = Record<string, unknown> & {
    createdAt: string;
    id: string;
    updatedAt: string;
};
export type RowMetadata = {
    createdAt: string;
    id: string;
    updatedAt: string;
};
export type RowOf<TTable> = TableColumns<TTable> & RowMetadata;
export type ReadDatabaseFor<TSchema extends Schema> = {
    [TTable in keyof TSchema]: ReadTableApi<RowOf<TSchema[TTable]>>;
};
export type WriteDatabaseFor<TSchema extends Schema> = {
    [TTable in keyof TSchema]: WriteTableApi<RowOf<TSchema[TTable]>, InsertColumns<TSchema[TTable]>>;
};
export type IndexRange = {
    eq(field: string, value: unknown): IndexRange;
    gt(field: string, value: unknown): IndexRange;
    gte(field: string, value: unknown): IndexRange;
    lt(field: string, value: unknown): IndexRange;
    lte(field: string, value: unknown): IndexRange;
};
export class QueryBuilder<T extends Row = Row> {
    executor: DatabaseExecutor;
    plan: SerializedQueryPlan;
    constructor(executor: DatabaseExecutor, plan: SerializedQueryPlan) {
        this.executor = executor;
        this.plan = plan;
    }
    order(direction: QueryOrder): QueryBuilder<T> {
        if (direction !== "asc" && direction !== "desc") {
            throw new Error(`Query order must be "asc" or "desc".`);
        }
        return new QueryBuilder(this.executor, { ...this.plan, order: direction });
    }
    /** Count matching index entries against rowsRead, without returning row bodies. */
    async count(): Promise<number> {
        const result = await this.executor.execute({ kind: "query", plan: this.plan, terminal: { kind: "count" } });
        if (typeof result !== "number" || !Number.isSafeInteger(result) || result < 0) {
            throw new Error("Expected count() to return a non-negative safe integer.");
        }
        return result;
    }
    collect(): Promise<T[]> {
        return this.executor.execute({ kind: "query", plan: this.plan, terminal: { kind: "collect" } }) as Promise<T[]>;
    }
    take(count: number): Promise<T[]> {
        return this.executor.execute({
            kind: "query",
            plan: this.plan,
            terminal: { count, kind: "take" }
        }) as Promise<T[]>;
    }
    first(): Promise<T | null> {
        return this.executor.execute({
            kind: "query",
            plan: this.plan,
            terminal: { kind: "first" }
        }) as Promise<T | null>;
    }
    paginate(options: PaginationOptions): Promise<PaginationResult<T>> {
        return this.executor.execute({
            kind: "query",
            plan: this.plan,
            terminal: { kind: "paginate", options }
        }) as Promise<PaginationResult<T>>;
    }
}
export class ReadTableApi<T extends Row = Row> {
    executor: DatabaseExecutor;
    table: string;
    constructor(executor: DatabaseExecutor, table: string) {
        this.executor = executor;
        this.table = table;
    }
    get(id: string): Promise<T | null> {
        return this.executor.execute({ id, kind: "get", table: this.table }) as Promise<T | null>;
    }
    withIndex(index: string, range?: (query: IndexRange) => IndexRange): QueryBuilder<T> {
        const builder = range ? range(new IndexRangeBuilder(this.table)) : new IndexRangeBuilder(this.table);
        if (!(builder instanceof IndexRangeBuilder)) {
            throw new Error(`withIndex("${index}") callback must return the provided range builder.`);
        }
        return new QueryBuilder(this.executor, {
            clauses: builder.clauses,
            index,
            order: "asc",
            table: this.table
        });
    }
    where(): never {
        throw new Error("where() is not part of the database API: it would read the whole table. Declare an index and use withIndex().");
    }
    orderBy(): never {
        throw new Error("orderBy() is not part of the database API: it would sort the whole table in memory. Use index traversal with order().");
    }
    limit(): never {
        throw new Error("limit() is not part of the database API. Use take(), first(), or paginate().");
    }
    all(): never {
        throw new Error("all() is not part of the database API. Use collect(), take(), first(), or paginate().");
    }
}
// The insert payload for a write table. `TInsert` defaults to "the row minus
// Nook metadata", which for the untyped default `Row` (with its
// `Record<string, unknown>` index signature) still accepts any object —
// preserving the historical untyped behavior. A schema-derived write table
// supplies a precise `TInsert` (via `InsertColumns`) so declared field names are
// checked and `.default(...)` columns are optional, matching the runtime, which
// materializes those defaults.
export class WriteTableApi<T extends Row = Row, TInsert = Omit<T, "createdAt" | "id" | "updatedAt">> extends ReadTableApi<T> {
    insert(value: TInsert): Promise<T> {
        assertFiniteNumbers(this.table, value);
        return this.executor.execute({
            kind: "insert",
            table: this.table,
            value: value as Record<string, unknown>
        }) as Promise<T>;
    }
    update(id: string, patch: Partial<TInsert>): Promise<T | null> {
        assertFiniteNumbers(this.table, patch);
        return this.executor.execute({
            id,
            kind: "update",
            patch: patch as Record<string, unknown>,
            table: this.table
        }) as Promise<T | null>;
    }
    delete(id: string): Promise<boolean> {
        return this.executor.execute({ id, kind: "delete", table: this.table }) as Promise<boolean>;
    }
}
export type ReadDatabase = Record<string, ReadTableApi>;
export type WriteDatabase = Record<string, WriteTableApi>;
export function createReadDatabaseApi(schema: SerializedSchema | Record<string, unknown>, executor: DatabaseExecutor): ReadDatabase {
    const db: ReadDatabase = {};
    for (const tableName of Object.keys(schema ?? {})) {
        db[tableName] = new ReadTableApi(executor, tableName);
    }
    return db;
}
export function createWriteDatabaseApi(schema: SerializedSchema | Record<string, unknown>, executor: DatabaseExecutor): WriteDatabase {
    const db: WriteDatabase = {};
    for (const tableName of Object.keys(schema ?? {})) {
        db[tableName] = new WriteTableApi(executor, tableName);
    }
    return db;
}
