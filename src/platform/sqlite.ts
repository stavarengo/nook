import { closeSync, openSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

export type Migration = { version: number; name: string; up(db: DatabaseSync): void };

export type SqlRow = Record<string, SQLOutputValue>;

const BUSY_TIMEOUT_MS = 5000;

function pragmaNumber(db: DatabaseSync, name: string): number {
    const row = db.prepare(`PRAGMA ${name}`).get() as SqlRow | undefined;
    return typeof row?.[name] === "number" ? row[name] : 0;
}

/** Runs `body` in a write transaction that takes the write lock up front. */
export function transaction<T>(db: DatabaseSync, body: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
        const result = body();
        db.exec("COMMIT");
        return result;
    }
    catch (error) {
        if (db.isTransaction) {
            db.exec("ROLLBACK");
        }
        throw error;
    }
}

function snapshotName(file: string, version: number, now: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}h${pad(now.getUTCMinutes())}m${pad(now.getUTCSeconds())}s`;
    return `${basename(file, ".sqlite")}.v${version}.${stamp}.sqlite`;
}

export type OpenOptions = {
    /** Identifies the kind of file, so a database from somewhere else is refused instead of migrated. */
    applicationId: number;
    migrations: readonly Migration[];
    snapshotDir: string;
    now?: () => Date;
};

/**
 * Opens a SQLite file and brings it to the newest format by running every pending migration in order.
 * The format version is `PRAGMA user_version`, the number of migrations applied.
 * A file newer than this program is refused. A file with data is copied into `snapshotDir` before it is migrated.
 */
export function openMigratedDatabase(path: string, options: OpenOptions): DatabaseSync {
    const { migrations } = options;
    migrations.forEach((migration, index) => {
        if (migration.version !== index + 1) {
            throw new Error(`Migration ${migration.name} has version ${migration.version}, expected ${index + 1}. Migrations are numbered from 1 with no gaps.`);
        }
    });
    // Created by hand so the file holding password hashes and keys is private from the first byte.
    closeSync(openSync(path, "a", 0o600));
    const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = FULL");
        db.exec("PRAGMA foreign_keys = ON");
        const latest = migrations.length;
        const check = (version: number, applicationId: number) => {
            if (applicationId !== 0 && applicationId !== options.applicationId) {
                throw new Error(`${path} is not a nook database of this kind (application id ${applicationId}). Move it away or point NOOK_DATA_DIR at the right directory.`);
            }
            if (version > latest) {
                throw new Error(`${path} has format version ${version}, but this nook supports up to version ${latest}. It was written by a newer nook; run that version, or restore a backup taken before the upgrade.`);
            }
        };
        let version = pragmaNumber(db, "user_version");
        check(version, pragmaNumber(db, "application_id"));
        if (version === latest) {
            return db;
        }
        if (version > 0) {
            const snapshot = join(options.snapshotDir, snapshotName(path, version, options.now?.() ?? new Date()));
            // VACUUM INTO writes into an empty file it finds, so the copy of the keys gets this mode instead of SQLite's default.
            closeSync(openSync(snapshot, "wx", 0o600));
            db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
        }
        transaction(db, () => {
            // Another process may have migrated between the first read and the write lock.
            version = pragmaNumber(db, "user_version");
            check(version, pragmaNumber(db, "application_id"));
            if (version === 0) {
                const tables = db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get() as SqlRow;
                if (tables.count !== 0) {
                    throw new Error(`${path} has tables but no nook format version. Move it away or point NOOK_DATA_DIR at the right directory.`);
                }
                db.exec(`PRAGMA application_id = ${options.applicationId}`);
            }
            for (const migration of migrations.slice(version)) {
                migration.up(db);
                db.exec(`PRAGMA user_version = ${migration.version}`);
            }
        });
        return db;
    }
    catch (error) {
        db.close();
        throw error;
    }
}

/** Folds the write-ahead log into the main file and closes it, so a copy of the file alone is complete. */
export function checkpointAndClose(db: DatabaseSync): void {
    if (!db.isOpen) {
        return;
    }
    try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    finally {
        db.close();
    }
}
