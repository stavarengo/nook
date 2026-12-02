// `nook admin backup` taken from a running server while a browser keeps writing, the data directory destroyed,
// `nook admin restore` into an empty one, and a fresh `nook serve` that has everything back: apps, rows, a stored
// file, accounts, tokens, a signed-in browser and the signing key. A damaged backup is refused before anything moves.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { cpSync, existsSync, fstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { restoreBackup } from "../../dist/platform/backup.js";
import { dataPaths, lockDataDir } from "../../dist/platform/data-dir.js";
import { signInBrowser, signInToApp, tokenRequest } from "../platform/accounts-helpers.ts";
import { OWNER_PASSWORD, passwordFile } from "../platform/helpers.ts";
import { API, Browser, adminToken, deploy, makeApp, makeTempDir, mutate, nook, notesServer, send, startServer, subscribe, tasksServer, type Running } from "./helpers.ts";

const started: Running[] = [];
after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

async function start(dataDir: string): Promise<Running> {
    const server = await startServer(dataDir);
    started.push(server);
    return server;
}

async function admin(args: string[], dataDir: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return nook(["admin", ...args, "--data-dir", dataDir], { port: 0 });
}

function signingKeyId(server: Running): unknown {
    return server.logs().find((line) => line.msg === "nook server listening")?.signingKeyId;
}

type Manifest = { entries: { path: string; kind: string; bytes: number; sha256: string }[] };

let backupDir: string;

test("a backup taken while writes land restores into an empty directory with every app, row, file, account, token and sign-in", { timeout: 300_000 }, async () => {
    const dataDir = join(makeTempDir("backup-"), "data");
    let server = await start(dataDir);
    const token = await adminToken(dataDir, server.port);
    const member = await admin(["account", "create", "--login", "kim", "--role", "member", "--password-file", passwordFile(makeTempDir("pw-"), "member password that is long")], dataDir);
    assert.equal(member.code, 0, member.stderr);

    const notes = await deploy(makeApp(notesServer()), { port: server.port, token });
    const tasks = await deploy(makeApp(tasksServer()), { port: server.port, token });
    assert.equal(notes.url, "https://notes-nook.example.test");

    const cookie = await signInBrowser(server.port, "robin", OWNER_PASSWORD);
    const signedIn = await signInToApp(server.port, cookie, notes.url);
    const browser = new Browser(server.port, notes.url);
    const upload = await browser.fetch("/storage", { method: "POST", headers: { "content-type": "text/plain", authorization: `Bearer ${signedIn.id_token}` }, body: "kept file bytes" });
    assert.equal(upload.status, 201, upload.text);
    const storedKey = (JSON.parse(upload.text) as { key: string }).key;

    const taskSocket = await new Browser(server.port, tasks.url).connect();
    await mutate(taskSocket, 1, "add", "task one");
    await mutate(taskSocket, 2, "add", "task two");
    await taskSocket.close();

    // One browser writes notes in sequence the whole time; every note acknowledged before the backup started must survive.
    const writer = await browser.connect();
    const acknowledged: string[] = [];
    let writing = true;
    const writes = (async () => {
        for (let n = 0; writing; n += 1) {
            const answer = await mutate(writer, 100 + n, "add", `note ${n}`);
            assert.equal(answer.op, "mutation.result", JSON.stringify(answer));
            acknowledged.push(`note ${n}`);
        }
    })();
    while (acknowledged.length < 20) await new Promise((resolve) => setTimeout(resolve, 20));
    const beforeBackup = acknowledged.length;
    backupDir = join(makeTempDir("backup-out-"), "nightly");
    const backup = await admin(["backup", "--to", backupDir, "--json"], dataDir);
    const duringBackup = acknowledged.length;
    writing = false;
    await writes;
    await writer.close();
    assert.equal(backup.code, 0, backup.stderr);
    assert.ok(duringBackup > beforeBackup, "notes kept landing while the backup ran");
    const summary = JSON.parse(backup.stdout) as { databases: number; files: number };
    assert.equal(summary.databases, 3, "platform.sqlite and one database per app");

    const keyId = signingKeyId(server);
    await server.kill();
    rmSync(dataDir, { recursive: true, force: true });

    const restored = await admin(["restore", "--from", backupDir], dataDir);
    assert.equal(restored.code, 0, restored.stderr);
    server = await start(dataDir);
    assert.equal(signingKeyId(server), keyId, "the signing key survives");

    const restoredNotes = await subscribe(await new Browser(server.port, notes.url).connect(), 1, "list") as string[];
    assert.ok(restoredNotes.length >= beforeBackup, `every note acknowledged before the backup started is back (${restoredNotes.length} < ${beforeBackup})`);
    assert.deepEqual(restoredNotes, acknowledged.slice(0, restoredNotes.length), "the restored notes are one moment of the write sequence, with no gap");
    assert.deepEqual(await subscribe(await new Browser(server.port, tasks.url).connect(), 1, "list"), ["task one", "task two"]);

    const download = await new Browser(server.port, notes.url).fetch(`/storage/${storedKey}`, { headers: { authorization: `Bearer ${signedIn.id_token}` } });
    assert.equal(download.status, 200, download.text);
    assert.equal(download.text, "kept file bytes");

    // The identity token issued before the backup still verifies, its refresh token still works, and the browser is still signed in.
    const session = await send(server.port, new URL(notes.url).host, "/__nook/auth/session", { method: "POST", headers: { authorization: `Bearer ${signedIn.id_token}`, origin: notes.url, "sec-fetch-site": "same-origin" } });
    assert.equal(session.status, 200, session.text);
    assert.equal((JSON.parse(session.text) as { auth: { isSignedIn: boolean } }).auth.isSignedIn, true);
    const refreshed = await tokenRequest(server.port, { grant_type: "refresh_token", refresh_token: signedIn.refresh_token, client_id: `origin:${notes.url}` }, notes.url);
    assert.equal(refreshed.status, 200, refreshed.body);
    await signInToApp(server.port, cookie, notes.url);

    const list = await nook(["apps", "list", "--api", API, "--json"], { port: server.port, token });
    assert.equal(list.code, 0, list.stderr);
    const accounts = await admin(["account", "list", "--json"], dataDir);
    assert.deepEqual((JSON.parse(accounts.stdout) as { accounts: { login: string }[] }).accounts.map((account) => account.login).sort(), ["kim", "robin"]);
    const fileRefs = await new Browser(server.port, notes.url).connect();
    await mutate(fileRefs, 1, "add", storedKey);
    await fileRefs.close();
    await server.kill();

    const stoppedCopy = join(makeTempDir("stopped-backup-"), "backup");
    const freshData = join(makeTempDir("stopped-restore-"), "data");
    const offline = await admin(["backup", "--to", stoppedCopy], dataDir);
    assert.equal(offline.code, 0, offline.stderr);
    const fresh = await admin(["restore", "--from", stoppedCopy], freshData);
    assert.equal(fresh.code, 0, fresh.stderr);
    server = await start(freshData);
    const notesApp = new Browser(server.port, notes.url);
    const rows = await subscribe(await notesApp.connect(), 1, "list") as string[];
    assert.equal(rows.at(-1), storedKey);
    const file = await notesApp.fetch(`/storage/${rows.at(-1)}`, { headers: { authorization: `Bearer ${signedIn.id_token}` } });
    assert.equal(file.status, 200, file.text);
    assert.equal(file.text, "kept file bytes");
    await server.kill();
});

test("restore refuses a non-empty data directory, a file that does not match its checksum, and a database that fails its integrity check", { timeout: 120_000 }, async () => {
    assert.ok(backupDir, "runs after the backup test");
    const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8")) as Manifest;

    const nonEmpty = makeTempDir("restore-occupied-");
    writeFileSync(join(nonEmpty, "platform.sqlite"), "existing");
    const refusedNonEmpty = await admin(["restore", "--from", backupDir], nonEmpty);
    assert.notEqual(refusedNonEmpty.code, 0);
    assert.match(refusedNonEmpty.stderr, /not empty/);
    assert.equal(readFileSync(join(nonEmpty, "platform.sqlite"), "utf8"), "existing");

    const flipped = join(makeTempDir("damaged-"), "backup");
    cpSync(backupDir, flipped, { recursive: true });
    const file = manifest.entries.find((entry) => entry.path.startsWith("files/objects/"))!;
    const bytes = readFileSync(join(flipped, file.path));
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(join(flipped, file.path), bytes);
    const target = join(makeTempDir("restore-"), "data");
    const refusedChecksum = await admin(["restore", "--from", flipped], target);
    assert.notEqual(refusedChecksum.code, 0);
    assert.match(refusedChecksum.stderr, new RegExp(`${file.path.replaceAll("/", "\\/")} in the backup does not match its checksum`));
    assert.ok(existsSync(join(target, "nook.lock")));
    assert.ok(!existsSync(join(target, "platform.sqlite")));

    // A database damaged in a way its checksum no longer shows, as if it had been copied from a corrupt disk.
    const corrupt = join(makeTempDir("corrupt-"), "backup");
    cpSync(backupDir, corrupt, { recursive: true });
    const database = manifest.entries.find((entry) => entry.kind === "database" && entry.path.startsWith("databases/"))!;
    const path = join(corrupt, database.path);
    const db = new DatabaseSync(path, { readOnly: true });
    const pageSize = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    db.close();
    const raw = readFileSync(path);
    raw.fill(0x5a, (pages - 1) * pageSize, (pages - 1) * pageSize + 64);
    writeFileSync(path, raw);
    const rewritten = JSON.parse(readFileSync(join(corrupt, "manifest.json"), "utf8")) as Manifest;
    const entry = rewritten.entries.find((candidate) => candidate.path === database.path)!;
    entry.sha256 = createHash("sha256").update(raw).digest("hex");
    writeFileSync(join(corrupt, "manifest.json"), JSON.stringify(rewritten));
    // A directory that already exists, such as a volume's mount point, stays where it is.
    const corruptTarget = makeTempDir("restore-");
    const refusedIntegrity = await admin(["restore", "--from", corrupt], corruptTarget);
    assert.notEqual(refusedIntegrity.code, 0);
    assert.match(refusedIntegrity.stderr, /fails SQLite's integrity check/);
    assert.ok(!existsSync(join(corruptTarget, "platform.sqlite")), "nothing was put in place");
    assert.ok(existsSync(corruptTarget), "a directory that was there before the restore is kept");
});

test("a backup holds only nook's data, and restore refuses one that names anything else or lacks platform.sqlite", { timeout: 120_000 }, async () => {
    assert.ok(backupDir, "runs after the backup test");
    const manifest = JSON.parse(readFileSync(join(backupDir, "manifest.json"), "utf8")) as Manifest;
    for (const entry of manifest.entries) {
        assert.match(entry.path, /^(platform\.sqlite|(databases|files|artifacts|logs)\/[^\\]+)$/, "the lock, its side files and the snapshots stay out of a backup taken from a running server");
    }

    const planted = ["arbitrary.txt", "nook.lock", "nook.lock-journal", "snapshots/platform.v1.sqlite", ".restore-0123/platform.sqlite", "files/.tmp/half", "files/x\\..\\..\\escape", "manifest.json/x", "logs/../platform.sqlite"];
    for (const path of planted) {
        const tampered = join(makeTempDir("tampered-"), "backup");
        cpSync(backupDir, tampered, { recursive: true });
        const contents = Buffer.from("planted");
        const rewritten = JSON.parse(readFileSync(join(tampered, "manifest.json"), "utf8")) as Manifest;
        if (!path.startsWith("manifest.json") && !path.includes("..")) {
            mkdirSync(dirname(join(tampered, path)), { recursive: true });
            writeFileSync(join(tampered, path), contents);
        }
        rewritten.entries.push({ path, kind: path.endsWith(".sqlite") ? "database" : "file", bytes: contents.byteLength, sha256: createHash("sha256").update(contents).digest("hex") });
        writeFileSync(join(tampered, "manifest.json"), JSON.stringify(rewritten));
        const target = join(makeTempDir("restore-"), "data");
        const refused = await admin(["restore", "--from", tampered], target);
        assert.notEqual(refused.code, 0, path);
        assert.match(refused.stderr, /The manifest lists an entry nook never writes/, path);
        assert.ok(!existsSync(join(target, "platform.sqlite")), `${path}: nothing was put in place`);
    }

    const headless = join(makeTempDir("headless-"), "backup");
    cpSync(backupDir, headless, { recursive: true });
    rmSync(join(headless, "platform.sqlite"));
    const withoutPlatform = JSON.parse(readFileSync(join(headless, "manifest.json"), "utf8")) as Manifest;
    withoutPlatform.entries = withoutPlatform.entries.filter((entry) => entry.path !== "platform.sqlite");
    writeFileSync(join(headless, "manifest.json"), JSON.stringify(withoutPlatform));
    const target = join(makeTempDir("restore-"), "data");
    const refused = await admin(["restore", "--from", headless], target);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /holds no platform\.sqlite/);
    assert.ok(!existsSync(join(target, "databases")), "nothing was put in place");
});

test("restore leaves another creator's data and lock alone", () => {
    const target = join(makeTempDir("restore-race-"), "data");
    const lockPath = join(target, "nook.lock");
    const original = fs.openSync;
    let other: ReturnType<typeof lockDataDir> | undefined;
    let inode = 0;
    fs.openSync = (...args) => {
        if (args[0] === lockPath && !other && args[1] !== "a") {
            other = lockDataDir(dataPaths(target));
            inode = statSync(lockPath).ino;
        }
        return original(...args);
    };
    syncBuiltinESMExports();
    try {
        assert.throws(() => restoreBackup(backupDir, target), /EEXIST/);
        assert.equal(statSync(lockPath).ino, inode);
        assert.throws(() => lockDataDir(dataPaths(target)), /already using/);
    }
    finally {
        fs.openSync = original;
        syncBuiltinESMExports();
        other?.release();
    }
    const next = lockDataDir(dataPaths(target));
    next.release();
    assert.equal(statSync(lockPath).ino, inode);
});

test("restore preserves a directory created during setup and a pre-existing staging directory", () => {
    const target = join(makeTempDir("restore-race-"), "data");
    const original = fs.mkdirSync;
    fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
        if (args[0] === target && !existsSync(target)) {
            original(target);
            original(join(target, ".restore-earlier"));
            writeFileSync(join(target, ".restore-earlier/keep"), "operator data");
        }
        return original(...args);
    }) as typeof fs.mkdirSync;
    syncBuiltinESMExports();
    try {
        assert.throws(() => restoreBackup(backupDir, target), /not empty/);
        assert.equal(readFileSync(join(target, ".restore-earlier/keep"), "utf8"), "operator data");
    }
    finally {
        fs.mkdirSync = original;
        syncBuiltinESMExports();
    }
});

test("restore reports a final directory sync failure and retains the target and its lock", () => {
    const target = makeTempDir("restore-late-");
    const inode = statSync(target).ino;
    const original = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
        if (fstatSync(fd).ino === inode && fstatSync(fd).isDirectory()) throw new Error("final directory sync failed");
        original(fd);
    };
    syncBuiltinESMExports();
    try {
        assert.throws(() => restoreBackup(backupDir, target), /final directory sync failed/);
        assert.ok(existsSync(join(target, "platform.sqlite")));
        assert.ok(existsSync(join(target, "nook.lock")));
        assert.throws(() => restoreBackup(backupDir, target), /not empty/);
        const next = lockDataDir(dataPaths(target));
        next.release();
    }
    finally {
        fs.fsyncSync = original;
        syncBuiltinESMExports();
    }
});

test("restore refuses a linked target or database and propagates a directory read error", () => {
    const dir = makeTempDir("restore-links-");
    const target = join(dir, "data");
    mkdirSync(target);
    const link = join(dir, "link");
    symlinkSync(target, link);
    assert.throws(() => restoreBackup(backupDir, link), /symbolic link/);
    assert.deepEqual(fs.readdirSync(target), []);
    const from = join(dir, "backup");
    cpSync(backupDir, from, { recursive: true });
    const database = join(from, "platform.sqlite");
    rmSync(database);
    symlinkSync(join(backupDir, "platform.sqlite"), database);
    assert.throws(() => restoreBackup(from, target), /neither a file nor a directory/);
    assert.equal(readlinkSync(database), join(backupDir, "platform.sqlite"));
    const original = fs.readdirSync;
    fs.readdirSync = ((...args: Parameters<typeof original>) => {
        if (args[0] === target) throw new Error("directory read failed");
        return original(...args);
    }) as typeof original;
    syncBuiltinESMExports();
    try {
        assert.throws(() => restoreBackup(backupDir, target), /directory read failed/);
        assert.deepEqual(original(target), []);
    }
    finally {
        fs.readdirSync = original;
        syncBuiltinESMExports();
    }
});

test("a file that appears while restore publishes the checked data survives", () => {
    const target = makeTempDir("restore-publish-");
    const database = join(target, "platform.sqlite");
    const original = fs.linkSync;
    fs.linkSync = (source, destination) => {
        if (destination === database) writeFileSync(database, "other writer", { flag: "wx" });
        original(source, destination);
    };
    syncBuiltinESMExports();
    try {
        assert.throws(() => restoreBackup(backupDir, target), /EEXIST/);
        assert.equal(readFileSync(database, "utf8"), "other writer");
    }
    finally {
        fs.linkSync = original;
        syncBuiltinESMExports();
    }
});
