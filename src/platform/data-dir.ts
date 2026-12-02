import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DataPaths = {
    root: string;
    lock: string;
    platformDatabase: string;
    /** Handed to the app database store. */
    appDatabases: string;
    /** Handed to the file storage provider. */
    files: string;
    /** Deployed artifacts, as `<app id>/<content hash>`. */
    artifacts: string;
    /** Copies of SQLite files taken before a migration. */
    snapshots: string;
    /** Each app's log, as `<app id>/<segment>.jsonl`. */
    logs: string;
};

export function dataPaths(root: string): DataPaths {
    return {
        root,
        lock: join(root, "nook.lock"),
        platformDatabase: join(root, "platform.sqlite"),
        appDatabases: join(root, "databases"),
        files: join(root, "files"),
        artifacts: join(root, "artifacts"),
        snapshots: join(root, "snapshots"),
        logs: join(root, "logs")
    };
}

/** Creates the data directory and its layout, each directory the server user's alone, also when it exists already. */
export function prepareDataDir(root: string): DataPaths {
    const paths = dataPaths(root);
    for (const dir of [paths.root, paths.appDatabases, paths.files, paths.artifacts, paths.snapshots, paths.logs]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
    }
    return paths;
}

/** With the data directory locked, set directories to 0700 and regular files to 0600 throughout the tree. Leave symbolic links alone so their targets keep their permissions. */
export function tightenDataDir(root: string): void {
    const stat = lstatSync(root);
    if (stat.isDirectory()) {
        if ((stat.mode & 0o777) !== 0o700) chmodSync(root, 0o700);
        for (const name of readdirSync(root)) tightenDataDir(join(root, name));
    }
    else if (stat.isFile() && (stat.mode & 0o777) !== 0o600) {
        chmodSync(root, 0o600);
    }
}

export class DataDirLockedError extends Error {
    constructor(root: string) {
        super(`Another nook server is already using the data directory ${root}. Stop it first, or set NOOK_DATA_DIR to a different directory.`);
        this.name = "DataDirLockedError";
    }
}

export type DataDirLock = { release(): void };

/**
 * Holds an exclusive SQLite lock on `nook.lock` for as long as the server runs.
 * The operating system drops it when the process dies, so a crash never leaves the directory locked.
 * Admin subcommands do not take it: they share platform.sqlite with the running server.
 */
export function lockDataDir(paths: DataPaths): DataDirLock {
    // Created by hand, because SQLite gives its side files the mode of the file itself.
    closeSync(openSync(paths.lock, "a", 0o600));
    const db = new DatabaseSync(paths.lock, { timeout: 0 });
    try {
        db.exec("PRAGMA locking_mode = EXCLUSIVE");
        db.exec("PRAGMA journal_mode = OFF");
        // In exclusive locking mode the lock taken by a write is kept after COMMIT until the connection closes.
        db.exec("BEGIN EXCLUSIVE");
        db.exec("CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, started_at INTEGER NOT NULL)");
        db.prepare("INSERT OR REPLACE INTO holder (id, pid, started_at) VALUES (1, ?, ?)").run(process.pid, Date.now());
        db.exec("COMMIT");
    }
    catch (error) {
        db.close();
        if (error instanceof Error && /locked|busy/i.test(error.message)) {
            throw new DataDirLockedError(paths.root);
        }
        throw error;
    }
    return { release: () => db.close() };
}
