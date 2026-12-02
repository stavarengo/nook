import { dayWindowStart } from "../../_core/inspection.js";
import { DatabaseExportSchemaChangedError, isDatabaseExportCursorError, scanDatabaseExportPage } from "../../database/export.js";
import type { AppStore } from "../../database/store.js";
import type { LogEntry } from "../../runtime.js";
import { listAppStorageObjects, type StorageProvider } from "../../storage.js";
import type { AppReader } from "../module.js";
import type { AppHostService } from "./host.js";
import { recentAppLogs } from "./logs.js";

export const LOG_LINES = 100;
export const ROWS_PER_PAGE = 25;

export function createAppReader({ host, store, files, logsDir }: { host: AppHostService; store: AppStore; files: StorageProvider; logsDir: string }): AppReader {
    return {
        async running(app) {
            return await host.runtime(app) !== null;
        },
        // Read from disk, so an archived or stopped app's logs are there too.
        async logs(app): Promise<LogEntry[]> {
            return recentAppLogs(logsDir, app.id, { limit: LOG_LINES });
        },
        async tables(app) {
            const runtime = await host.runtime(app);
            if (!runtime) {
                return null;
            }
            const { counts, tables } = await runtime.stateCell.inspectTables();
            return tables.map((name) => ({ name, rows: counts[name] ?? 0 }));
        },
        async rows(app, table, cursor, order) {
            const runtime = await host.runtime(app);
            if (!runtime) {
                return { status: "not-running" };
            }
            const { stateCell } = runtime;
            try {
                return await stateCell.snapshot(async () => {
                    if (!stateCell.listTables().includes(table)) {
                        return { status: "no-table" };
                    }
                    const page = await scanDatabaseExportPage(stateCell.store, {
                        cursor,
                        cursorSecret: stateCell.cursorSecret,
                        appId: stateCell.appId,
                        direction: order === "newest" ? "desc" : "asc",
                        limit: ROWS_PER_PAGE,
                        schemaHash: stateCell.manifest().schemaHash,
                        tableName: table
                    });
                    return { status: "ok", rows: page.rows, next: page.cursor };
                });
            }
            catch (error) {
                if (isDatabaseExportCursorError(error) || error instanceof DatabaseExportSchemaChangedError) {
                    return { status: "stale-cursor" };
                }
                throw error;
            }
        },
        files(app) {
            return listAppStorageObjects(files, { appId: app.id, ownerId: app.ownerId });
        },
        async usage(app) {
            const runtime = app.status === "active" ? await host.runtime(app) : null;
            const today = dayWindowStart();
            const count = (bucket: string) => runtime!.usage.snapshot().find((entry) => entry.bucket === bucket && entry.windowStart === today)?.count ?? 0;
            return { state: await store.resourceUsage(app.id), today: runtime ? { requests: count("requests"), mutations: count("mutations") } : null };
        }
    };
}
