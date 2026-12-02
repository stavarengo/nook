import { isPlainObject } from "../_core/index.js";
/** Confirms deletion of one omitted table at its current row count. */
export type TableDeletion = {
    table: string;
    rowCount: number;
};
export class DestructiveSchemaChangeError extends Error {
    readonly tables: TableDeletion[];
    readonly code = "DESTRUCTIVE_SCHEMA_CHANGE";
    constructor(tables: TableDeletion[]) {
        const counts = tables.map(({ table, rowCount }) => `${table}: ${rowCount} rows`).join(", ");
        super(`Deploy rejected before changes. Table deletion confirmations must match the omitted populated tables and their current row counts.${counts ? ` Affected tables: ${counts}.` : " No populated tables are omitted."} Keep these tables to preserve their data. To delete them permanently, use a Nook CLI version that supports --delete-table and repeat --delete-table TABLE=COUNT for each affected table.`);
        this.tables = tables;
        this.name = "DestructiveSchemaChangeError";
    }
}
export function parseTableDeletions(value: unknown): TableDeletion[] {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        throw new Error("deleteTables must be an array of { table, rowCount } confirmations.");
    const seen = new Set<string>();
    return value.map((entry) => {
        if (!isPlainObject(entry) || typeof entry.table !== "string" || !entry.table ||
            typeof entry.rowCount !== "number" || !Number.isSafeInteger(entry.rowCount) || entry.rowCount < 1 ||
            Object.keys(entry).some((key) => key !== "table" && key !== "rowCount") || seen.has(entry.table)) {
            throw new Error("Each deleteTables confirmation needs a unique table name and a positive safe integer rowCount.");
        }
        seen.add(entry.table);
        return { table: entry.table, rowCount: entry.rowCount };
    });
}
/** Call under the same deploy write lock as schema activation, before writes. */
export function assertTableDeletions(tables: TableDeletion[], confirmations: TableDeletion[] = []): void {
    const confirmed = new Map(parseTableDeletions(confirmations).map(({ table, rowCount }) => [table, rowCount]));
    if (confirmed.size !== tables.length || tables.some(({ table, rowCount }) => confirmed.get(table) !== rowCount)) {
        throw new DestructiveSchemaChangeError(tables);
    }
}
