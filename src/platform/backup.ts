import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_STORE_FORMAT_VERSION } from "../database/sqlite-store.js";
import { NOOK_VERSION } from "../version.js";
import { dataPaths, lockDataDir, prepareDataDir } from "./data-dir.js";
import { PLATFORM_APPLICATION_ID, PLATFORM_MIGRATIONS } from "./migrations.js";

export const MANIFEST_FILE = "manifest.json";
const MANIFEST_FORMAT = "nook-backup";
const MANIFEST_VERSION = 1;
const RESTORE_STAGING_PREFIX = ".restore-";

export type BackupEntry = {
    /** Relative to the data directory, with `/` separators. */
    path: string;
    kind: "database" | "file";
    bytes: number;
    sha256: string;
};

export type BackupManifest = {
    format: typeof MANIFEST_FORMAT;
    version: number;
    nookVersion: string;
    createdAt: string;
    entries: BackupEntry[];
};

const DATA_DIRS = new Set(["databases", "files", "artifacts", "logs"]);
const LEFT_OUT_DIRS = ["files/.tmp", "artifacts/.staging"];

/**
 * Whether a directory, by its path relative to the data directory, holds data a backup copies: everything under
 * databases/, files/, artifacts/ and logs/ except half-written uploads and deploys. The lock and its side files, the
 * copies taken before migrations, a restore's staging and anything nook did not write stay out, and a restore refuses them.
 */
function isDataDir(path: string): boolean {
    return DATA_DIRS.has(path.split("/")[0]) && !LEFT_OUT_DIRS.some((dir) => path === dir || path.startsWith(`${dir}/`));
}

/** Whether a file, by its path relative to the data directory, is data a backup copies; SQLite's side files are not, since the database copy holds their content. */
function isDataFile(path: string): boolean {
    const slash = path.lastIndexOf("/");
    return (path === "platform.sqlite" || (slash > 0 && isDataDir(path.slice(0, slash)))) && !path.includes("\\") && !/\.sqlite-(wal|shm|journal)$/.test(path);
}

function isDatabase(path: string): boolean {
    return path.endsWith(".sqlite");
}

/** Copy the databases before the versions and files they reference. A live backup can still miss a file created after the directory listing. */
function copyOrder(path: string): number {
    if (path === "platform.sqlite") return 0;
    if (path.startsWith("databases/")) return 1;
    if (path.startsWith("artifacts/")) return 2;
    if (path.startsWith("files/")) return 3;
    return 4;
}

function walk(root: string, base = root, found: string[] = []): string[] {
    let names: string[];
    try {
        names = readdirSync(base);
    }
    catch (error) {
        // A directory removed while the server runs (an app's files deleted) has nothing left to copy.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return found;
        throw error;
    }
    for (const name of names.sort()) {
        const full = join(base, name);
        const path = relative(root, full).split(sep).join("/");
        let stat;
        try {
            stat = lstatSync(full);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
        }
        if (stat.isDirectory()) {
            if (isDataDir(path)) walk(root, full, found);
        }
        else if (!isDataFile(path)) continue;
        else if (stat.isFile()) found.push(path);
        else throw new Error(`${full} is neither a file nor a directory. A nook data directory holds only those; move it away and run the backup again.`);
    }
    return found;
}

// Databases can be gigabytes, more than Node reads into one buffer, so every file is hashed in chunks.
function digestFile(path: string): { bytes: number; sha256: string } {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    const fd = openSync(path, "r");
    let bytes = 0;
    try {
        for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
            hash.update(chunk.subarray(0, read));
            bytes += read;
        }
    }
    finally {
        closeSync(fd);
    }
    return { bytes, sha256: hash.digest("hex") };
}

function copyDurably(source: string, target: string): void {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(source, target);
    // The copy takes the source's mode, and a backup or a restore must not keep one that lets others read.
    chmodSync(target, 0o600);
    syncPath(target);
}

function syncPath(path: string): void {
    const fd = openSync(path, "r");
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}

function writeDurably(path: string, data: string | Buffer): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, data, { mode: 0o600 });
    syncPath(path);
}

function syncTree(dir: string): void {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) syncTree(full);
    }
    syncPath(dir);
}

function isEmptyDir(path: string): boolean {
    return !existsSync(path) || (statSync(path).isDirectory() && readdirSync(path).length === 0);
}

/** SQLite's own copy of a live database: one consistent read transaction, whatever the server writes meanwhile. */
function snapshotDatabase(source: string, target: string): void {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // VACUUM INTO writes into an empty file it finds, so the copy gets this mode instead of SQLite's default.
    closeSync(openSync(target, "wx", 0o600));
    const db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    try {
        db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
    }
    finally {
        db.close();
    }
    syncPath(target);
}

export type BackupResult = { target: string; manifest: BackupManifest };

/**
 * Copies a data directory into `target`, which must not exist or be empty, while a server may be using it.
 * The manifest is written last, so a backup without one is incomplete.
 */
export function createBackup(dataDir: string, target: string): BackupResult {
    const root = resolve(dataDir);
    const out = resolve(target);
    if (!existsSync(dataPaths(root).platformDatabase)) {
        throw new Error(`${root} holds no nook data (no platform.sqlite). Set NOOK_DATA_DIR or pass --data-dir <dir>.`);
    }
    if (out === root || out.startsWith(`${root}${sep}`) || root.startsWith(`${out}${sep}`)) {
        throw new Error(`The backup directory ${out} must be outside the data directory ${root}.`);
    }
    if (!isEmptyDir(out)) {
        throw new Error(`${out} is not empty. Give a new directory for each backup.`);
    }
    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
    const paths = walk(root).sort((left, right) => copyOrder(left) - copyOrder(right) || (left < right ? -1 : left > right ? 1 : 0));
    const entries: BackupEntry[] = [];
    for (const path of paths) {
        const source = join(root, path);
        const copy = join(out, path);
        if (isDatabase(path)) {
            snapshotDatabase(source, copy);
        }
        else {
            try {
                copyDurably(source, copy);
            }
            catch (error) {
                // Deleted between the listing and the copy: it is no longer part of the data.
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw error;
            }
        }
        entries.push({ path, kind: isDatabase(path) ? "database" : "file", ...digestFile(copy) });
    }
    const manifest: BackupManifest = { format: MANIFEST_FORMAT, version: MANIFEST_VERSION, nookVersion: NOOK_VERSION, createdAt: new Date().toISOString(), entries };
    syncTree(out);
    writeDurably(join(out, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    syncPath(out);
    return { target: out, manifest };
}

function readManifest(dir: string): BackupManifest {
    const path = join(dir, MANIFEST_FILE);
    if (!existsSync(path)) {
        throw new Error(`${dir} has no ${MANIFEST_FILE}. It is not a nook backup, or the backup did not finish; use another one.`);
    }
    let manifest: BackupManifest;
    try {
        manifest = JSON.parse(readFileSync(path, "utf8")) as BackupManifest;
    }
    catch (error) {
        throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
    }
    if (manifest?.format !== MANIFEST_FORMAT || !Array.isArray(manifest.entries)) {
        throw new Error(`${path} is not a nook backup manifest.`);
    }
    if (manifest.version !== MANIFEST_VERSION) {
        throw new Error(`The backup in ${dir} has manifest version ${manifest.version}; this nook reads version ${MANIFEST_VERSION}. Restore it with the nook version that made it (${manifest.nookVersion}).`);
    }
    const paths = new Set<string>();
    for (const entry of manifest.entries) {
        const parts = typeof entry?.path === "string" ? entry.path.split("/") : [];
        if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..") || !isDataFile(entry.path) || paths.has(entry.path) || (entry.kind !== "database" && entry.kind !== "file") || (entry.kind === "database") !== isDatabase(entry.path)) {
            throw new Error(`The manifest lists an entry nook never writes: ${JSON.stringify(entry)}.`);
        }
        paths.add(entry.path);
    }
    if (!paths.has("platform.sqlite")) {
        throw new Error(`The backup in ${dir} holds no platform.sqlite, so it has no accounts, apps or keys to restore. Use another backup.`);
    }
    return manifest;
}

/** Throws unless the database at `path` passes SQLite's integrity check and is a version this nook can open. */
function checkDatabase(path: string, entry: BackupEntry): void {
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(path, { readOnly: true });
    }
    catch (error) {
        throw new Error(`${entry.path} in the backup cannot be opened as a database: ${(error as Error).message}`);
    }
    try {
        let problems: string[];
        try {
            problems = (db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[]).map((row) => row.integrity_check);
        }
        catch (error) {
            problems = [(error as Error).message];
        }
        if (problems.length !== 1 || problems[0] !== "ok") {
            throw new Error(`${entry.path} in the backup fails SQLite's integrity check: ${problems.slice(0, 3).join("; ")}`);
        }
        const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
        const platform = entry.path === "platform.sqlite";
        const supported = platform ? PLATFORM_MIGRATIONS.length : SQLITE_STORE_FORMAT_VERSION;
        if (version > supported) {
            throw new Error(`${entry.path} in the backup has format version ${version}, newer than this nook supports (${supported}). Restore it with the nook version that made it.`);
        }
        if (platform && (db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id !== PLATFORM_APPLICATION_ID) {
            throw new Error("platform.sqlite in the backup is not a nook platform database.");
        }
    }
    finally {
        db.close();
    }
}

export type RestoreResult = { dataDir: string; manifest: BackupManifest };

/**
 * Puts a backup in place in an empty data directory. Every file is copied into a staging directory and checked
 * against the manifest there, and every database passes SQLite's integrity check, before anything moves into place.
 * The data directory stays locked throughout, so a server cannot start on it halfway.
 */
export function restoreBackup(source: string, dataDir: string): RestoreResult {
    const from = resolve(source);
    const root = resolve(dataDir);
    if (!lstatSync(from).isDirectory() || !lstatSync(join(from, MANIFEST_FILE), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`The backup must be a directory containing a regular ${MANIFEST_FILE} file.`);
    }
    const manifest = readManifest(from);
    const listed = new Set(manifest.entries.map((entry) => entry.path));
    const found = new Set(walk(from));
    const unlisted = [...found].filter((path) => !listed.has(path));
    if (unlisted.length > 0) {
        throw new Error(`The backup holds files its manifest does not list, so it was changed after it was made: ${unlisted.slice(0, 5).join(", ")}.`);
    }
    for (const path of listed) {
        if (!found.has(path)) throw new Error(`${path} is listed in the manifest but missing from the backup or reached through a symbolic link.`);
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory() || readdirSync(root).length !== 0) {
        throw new Error(`The data directory ${root} is not empty or is a symbolic link. Choose a fresh directory for this restore.`);
    }
    const paths = dataPaths(root);
    closeSync(openSync(paths.lock, "wx", 0o600));
    const lock = lockDataDir(paths);
    try {
        if (readdirSync(root).some((name) => !/^nook\.lock(?:-(?:wal|shm|journal))?$/.test(name))) {
            throw new Error(`The data directory ${root} changed during restore. Choose a fresh directory.`);
        }
        const staging = join(root, `${RESTORE_STAGING_PREFIX}${randomBytes(12).toString("hex")}`);
        mkdirSync(staging, { mode: 0o700 });
        stageEntries(from, staging, manifest);
        publishStagedFiles(staging, root);
        prepareDataDir(root);
        syncPath(root);
    }
    finally {
        lock.release();
    }
    return { dataDir: root, manifest };
}

/** Publish checked files on the same filesystem. Both mkdir and link refuse a name that someone else took during the restore. */
function publishStagedFiles(staging: string, target: string): void {
    for (const entry of readdirSync(staging, { withFileTypes: true })) {
        const source = join(staging, entry.name);
        const destination = join(target, entry.name);
        if (entry.isDirectory()) {
            mkdirSync(destination, { mode: 0o700 });
            publishStagedFiles(source, destination);
            syncPath(destination);
        }
        else {
            linkSync(source, destination);
            unlinkSync(source);
        }
    }
    rmdirSync(staging);
}

/** Copies every entry into `staging`, checking each against the manifest and each database with SQLite. */
function stageEntries(from: string, staging: string, manifest: BackupManifest): void {
    for (const entry of manifest.entries) {
        const sourcePath = join(from, entry.path);
        // The staged copy is what is checked, so a fault in the copy is caught as well as one in the backup.
        const staged = join(staging, entry.path);
        copyDurably(sourcePath, staged);
        const copied = digestFile(staged);
        if (copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256) {
            throw new Error(`${entry.path} in the backup does not match its checksum in the manifest. The backup is damaged; use another one.`);
        }
        if (entry.kind === "database") {
            checkDatabase(staged, entry);
        }
    }
}
