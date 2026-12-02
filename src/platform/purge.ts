import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { SqliteAppStore } from "../database/sqlite-store.js";
import { DiskStorageProvider } from "../disk-storage.js";
import { appStoragePrefix } from "../storage.js";
import type { DataPaths } from "./data-dir.js";
import type { PlatformDatabase } from "./sqlite-stores.js";
import type { AppRecord } from "./stores.js";

/**
 * How long an app must have been terminated before its data may be purged. Terminating refuses new requests
 * and ends the app's sockets and actions at once; this leaves any request that was already running time to
 * finish, so nothing writes into a directory after it is removed.
 */
export const PURGE_AFTER_TERMINATION_MS = 60_000;

export type PurgeResult = { app: AppRecord; bytes: number; removed: string[] };

function sizeOf(path: string): number {
    if (!existsSync(path)) return 0;
    const stat = statSync(path);
    if (!stat.isDirectory()) return stat.size;
    return readdirSync(path).reduce((total, name) => total + sizeOf(join(path, name)), 0);
}

/**
 * Deletes for good what a terminated app leaves behind: its database, its stored files, its deployed
 * versions, its log and its server environment. The app's record stays, terminated, so its id and its
 * hostnames are never given to another app. Running it again on a purged app removes nothing and succeeds.
 */
export async function purgeApp(paths: DataPaths, database: PlatformDatabase, ref: string, now = Date.now()): Promise<PurgeResult> {
    const app = database.platform.getApp(ref) ?? database.platform.getAppBySlug(ref);
    if (!app) {
        throw new Error(`No app ${JSON.stringify(ref)}. Give its id or its slug, as nook apps list shows them.`);
    }
    if (app.status !== "terminated") {
        throw new Error(`App ${app.slug} (${app.id}) is ${app.status}, not terminated. Purge deletes its data for good, so terminate it first with nook apps terminate ${app.id} --yes.`);
    }
    const databaseDir = dirname(new SqliteAppStore(paths.appDatabases).databasePath(app.id));
    const files = new DiskStorageProvider(paths.files);
    const prefix = appStoragePrefix(app.ownerId, app.id);
    const filesBytes = (await files.list(prefix)).reduce((total, object) => total + object.size, 0);
    const dirs = [databaseDir, join(paths.artifacts, app.id), join(paths.logs, app.id)];
    const hasEnv = Object.keys(database.platform.getAppServerEnv(app.id)).length > 0;
    const bytes = filesBytes + dirs.reduce((total, dir) => total + sizeOf(dir), 0);
    if (bytes === 0 && !hasEnv && !dirs.some(existsSync)) {
        return { app, bytes: 0, removed: [] };
    }
    const waitMs = app.updatedAt + PURGE_AFTER_TERMINATION_MS - now;
    if (waitMs > 0) {
        throw new Error(`App ${app.slug} was terminated less than ${PURGE_AFTER_TERMINATION_MS / 1000} s ago, and a request it was serving may still be writing. Run the purge again in ${Math.ceil(waitMs / 1000)} s.`);
    }
    const removed: string[] = [];
    if (filesBytes > 0) {
        await files.deletePrefix(prefix);
        removed.push("stored files");
    }
    for (const [dir, what] of [[databaseDir, "database"], [join(paths.artifacts, app.id), "deployed versions"], [join(paths.logs, app.id), "log"]] as const) {
        if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true });
            removed.push(what);
        }
    }
    // Last, because it marks the app as changed: a purge that stopped before this point can be run again at once.
    if (hasEnv) {
        database.platform.setAppServerEnv(app.id, {});
        removed.push("server environment");
    }
    return { app, bytes, removed };
}
