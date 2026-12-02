import { createHash, randomBytes } from "node:crypto";
import { MemoryAppStore } from "./database/memory-store.js";
import { serializeSchema, DATABASE_API_VERSION, INDEX_CODEC_VERSION, type Schema } from "./database/schema.js";
import { DatabaseSession, type DatabaseReadLimits } from "./database/session.js";
import { stableStringify } from "./_core/index.js";
import { DEFAULT_APP_LIMITS } from "./artifact/shared.js";
function now() {
    return new Date().toISOString();
}
import type { AppReadTransaction, AppStore, TransactionLimits } from "./database/store.js";
import type { DatabaseExecutor, ReadDatabase, WriteDatabase } from "./database/query.js";
import type { Row } from "./database/query.js";
import type { TableDeletion } from "./database/schema-change.js";
export type { Row };
export type DatabaseAuthorization = (tx: AppReadTransaction) => Promise<void>;
// Writes and schema swaps run one at a time through `queue`. Reads do not wait
// for it, so a long action never holds up a query; they pass `gate` instead,
// which a schema swap closes while it waits for the reads already running.
export class StateCell {
    activation: Promise<void>;
    cursorSecret: string;
    appId: string;
    limits: Partial<DatabaseReadLimits>;
    queue: Promise<void>;
    schema: Schema | undefined;
    store: AppStore;
    transactionLimits: TransactionLimits;
    private gate: Promise<void> | null = null;
    private openReads = 0;
    private readsDrained: (() => void) | null = null;
    constructor(schema: Schema | undefined, { cursorSecret = randomBytes(32).toString("base64url"), deleteTables, appId = "local", limits = {}, store = new MemoryAppStore(), transactionLimits = {} }: {
        cursorSecret?: string;
        /** Confirmed deletions for the first activation. */
        deleteTables?: TableDeletion[];
        appId?: string;
        limits?: Partial<DatabaseReadLimits>;
        store?: AppStore;
        transactionLimits?: TransactionLimits;
    } = {}) {
        this.schema = schema;
        this.cursorSecret = cursorSecret;
        this.appId = appId;
        this.limits = limits;
        this.queue = Promise.resolve();
        this.store = store;
        this.transactionLimits = transactionLimits;
        this.activation = this.store.activateSchema(this.appId, this.manifest(schema), deleteTables);
    }
    manifest(schema: Schema | undefined = this.schema): {
        readonly apiVersion: 1;
        readonly indexCodecVersion: 1;
        readonly schema: import("./database/schema.js").SerializedSchema;
        readonly schemaHash: `sha256:${string}`;
    } {
        const serialized = serializeSchema(schema);
        return {
            apiVersion: DATABASE_API_VERSION,
            indexCodecVersion: INDEX_CODEC_VERSION,
            schema: serialized,
            schemaHash: `sha256:${createHash("sha256").update(stableStringify(serialized) ?? "{}").digest("hex")}`
        };
    }
    session(queryName?: string, schema: Schema | undefined = this.schema, authorize?: DatabaseAuthorization): DatabaseSession {
        return new DatabaseSession({
            authorize,
            cursorSecret: this.cursorSecret,
            appId: this.appId,
            limits: this.limits,
            manifest: this.manifest(schema),
            queryName,
            store: this.store,
            transactionLimits: this.transactionLimits
        });
    }
    // Activates `schema` in one serialized step, with no read running. `onActivated`
    // runs inside that same step, after the swap, so a caller can replace its own
    // build state together with the schema and no read in between sees half of each.
    // The gate closes at the call, not when the step's turn comes, so a read that
    // starts after a caller swapped its handlers waits for the schema they need.
    async updateSchema(schema: Schema | undefined, onActivated?: () => void, deleteTables?: TableDeletion[]): Promise<void> {
        let open!: () => void;
        const closed = new Promise<void>((resolve) => {
            open = resolve;
        });
        const gate = this.gate ? this.gate.then(() => closed) : closed;
        this.gate = gate;
        try {
            await this.serialized(async () => {
                await this.activation.catch(() => undefined);
                try {
                    if (this.openReads > 0) {
                        await new Promise<void>((resolve) => {
                            this.readsDrained = resolve;
                        });
                    }
                }
                finally {
                    this.readsDrained = null;
                }
                const activation = this.store.activateSchema(this.appId, this.manifest(schema), deleteTables);
                await activation;
                this.schema = schema;
                this.activation = activation;
                onActivated?.();
            });
        }
        finally {
            open();
            if (this.gate === gate) {
                this.gate = null;
            }
        }
    }
    // Runs `fn` as a read: never behind a write, never across a schema swap.
    // Never call it from inside another read of the same cell, or a swap waiting
    // for the outer read would wait forever for the inner one.
    async snapshot<T>(fn: () => Promise<T>): Promise<T> {
        while (this.gate) {
            await this.gate;
        }
        this.openReads += 1;
        try {
            await this.activation;
            return await fn();
        }
        finally {
            this.openReads -= 1;
            if (this.openReads === 0) {
                this.readsDrained?.();
            }
        }
    }
    listTables(): string[] {
        return Object.keys(this.schema ?? {}).sort();
    }
    // Table names, row counts, and the database summary from one snapshot, so a
    // schema swap cannot land between them.
    async inspectTables(): Promise<{
        counts: Record<string, number>;
        database: unknown;
        tables: string[];
    }> {
        return this.snapshot(async () => {
            const tables = this.listTables();
            const counts: Record<string, number> = {};
            for (const tableName of tables) {
                counts[tableName] = await this.store.countRows(this.appId, tableName);
            }
            return { counts, database: await this.store.inspect(this.appId), tables };
        });
    }
    // Bounded inspection view. Rows stop at `limit` across all tables, the cap
    // the `/__nook/db` route applies. `truncated` is true only
    // when at least one row was left out.
    async dump(limit: number = Number.POSITIVE_INFINITY): Promise<{
        database: unknown;
        tables: Record<string, Row[]>;
        truncated: boolean;
    }> {
        return this.snapshot(async () => {
            const tables: Record<string, Row[]> = {};
            let remaining = limit;
            let truncated = false;
            for (const tableName of this.listTables()) {
                const rows = (await this.store.listRows(this.appId, tableName, Math.max(0, remaining)));
                tables[tableName] = rows;
                remaining -= rows.length;
                if ((await this.store.countRows(this.appId, tableName)) > rows.length) {
                    truncated = true;
                }
            }
            return { database: await this.store.inspect(this.appId), tables, truncated };
        });
    }
    async read<T>(handler: (db: ReadDatabase, executor: DatabaseExecutor) => T | Promise<T>, queryName?: string, authorize?: DatabaseAuthorization): Promise<T> {
        const outcome = await this.readTracked(handler, queryName, authorize);
        return outcome.result;
    }
    async readTracked<T>(handler: (db: ReadDatabase, executor: DatabaseExecutor) => T | Promise<T>, queryName?: string, authorize?: DatabaseAuthorization): Promise<{
        readTables: string[];
        result: T;
    }> {
        return this.snapshot(() => this.session(queryName, this.schema, authorize).readTracked(async (db, executor) => handler(db, executor)));
    }
    async transaction<T>(handler: (db: WriteDatabase, executor: DatabaseExecutor) => T | Promise<T>, authorize?: DatabaseAuthorization): Promise<{
        result: T;
        changedTables: string[];
    }> {
        return this.serialized(async () => {
            await this.activation;
            return this.session(undefined, this.schema, authorize).write(async (db, executor) => handler(db, executor));
        });
    }
    async serialized<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.queue.then(fn, fn);
        this.queue = run.then(() => undefined, () => undefined);
        return run;
    }
}
export type LogLevel = "info" | "warn" | "error";
export type LogEntry = {
    level: LogLevel;
    message: string;
    data?: unknown;
    at: string;
};
export type Logger = {
    info: (message: string, data?: unknown) => void;
    warn: (message: string, data?: unknown) => void;
    error: (message: string, data?: unknown) => void;
};
// In-memory log buffer. Keeps the newest `maxEntries` entries, 1000 by
// default, and drops the oldest.
export class LogBuffer {
    entries: LogEntry[];
    beforeConsoleWrite?: () => void;
    maxEntries: number;
    private readonly write?: (entry: LogEntry) => void;
    // `write` replaces the console, for a server that keeps its own log.
    constructor({ beforeConsoleWrite, maxEntries = DEFAULT_APP_LIMITS.logEntries, write }: {
        beforeConsoleWrite?: () => void;
        maxEntries?: number;
        write?: (entry: LogEntry) => void;
    } = {}) {
        this.entries = [];
        this.beforeConsoleWrite = beforeConsoleWrite;
        this.write = write;
        // A non-finite cap would never trim. Fall back to the default cap.
        this.maxEntries = Number.isFinite(maxEntries) && maxEntries >= 0 ? Math.floor(maxEntries) : DEFAULT_APP_LIMITS.logEntries;
    }
    append(level: LogLevel, message: string, data?: unknown): void {
        const entry = {
            level,
            message,
            data,
            at: now()
        };
        this.entries.push(entry);
        if (this.entries.length > this.maxEntries) {
            this.entries.splice(0, this.entries.length - this.maxEntries);
        }
        if (this.write) {
            this.write(entry);
            return;
        }
        this.beforeConsoleWrite?.();
        console[level === "error" ? "error" : level === "warn" ? "warn" : "log"](`[nook:${level}] ${message}`, data ?? "");
    }
    createLogger(): Logger {
        return {
            info: (message, data) => this.append("info", message, data),
            warn: (message, data) => this.append("warn", message, data),
            error: (message, data) => this.append("error", message, data)
        };
    }
}
