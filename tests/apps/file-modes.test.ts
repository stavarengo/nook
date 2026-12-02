// Every file and directory nook writes under a data directory or a backup is the server user's alone. The test and the
// processes it starts run with umask 0, so a mode the code does not set itself shows up as readable by others.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { dataPaths, lockDataDir } from "../../dist/platform/data-dir.js";
import { signInBrowser, signInToApp } from "../platform/accounts-helpers.ts";
import { OWNER_PASSWORD } from "../platform/helpers.ts";
import { Browser, adminToken, deploy, makeApp, makeTempDir, mutate, nook, notesServer, startServer, type Running } from "./helpers.ts";

process.umask(0);

const started: Running[] = [];
after(async () => {
    await Promise.all(started.map((server) => server.kill("SIGKILL")));
});

/** Every entry under `root`, the root included, whose mode is not 0700 for a directory or 0600 for a file. */
function loose(root: string): string[] {
    const found: string[] = [];
    const visit = (path: string) => {
        const stat = lstatSync(path);
        const mode = stat.mode & 0o777;
        if (stat.isDirectory()) {
            if (mode !== 0o700) found.push(`${path} ${mode.toString(8)}`);
            for (const name of readdirSync(path)) visit(join(path, name));
        }
        else if (!stat.isFile() || mode !== 0o600) {
            found.push(`${path} ${stat.isFile() ? mode.toString(8) : "not a file"}`);
        }
    };
    visit(root);
    return found;
}

/** Opens every file and directory to everyone, to simulate a copy with loose permissions. */
function loosen(root: string): void {
    for (const name of readdirSync(root)) {
        const path = join(root, name);
        if (lstatSync(path).isDirectory()) loosen(path);
        else chmodSync(path, 0o644);
    }
    chmodSync(root, 0o755);
}

const admin = (args: string[], dataDir: string) => nook(["admin", ...args, "--data-dir", dataDir], { port: 0 });

/** An empty directory open to everyone, as Docker made `/data` before, or as an operator creates a backup target. */
function openDir(prefix: string): string {
    const dir = join(makeTempDir(prefix), "dir");
    mkdirSync(dir, { mode: 0o755 });
    return dir;
}

test("the data directory, a backup and a restored copy hold nothing others can read, and start-up tightens a copy with loose permissions", { timeout: 240_000 }, async () => {
    const paths = dataPaths(makeTempDir("modes-lock-"));
    const lock = lockDataDir(paths);
    try {
        assert.equal(lstatSync(paths.lock).mode & 0o777, 0o600, "the lock is private before the server tightens the data directory");
    }
    finally {
        lock.release();
    }

    const dataDir = openDir("modes-data-");
    let server = await startServer(dataDir);
    started.push(server);
    const token = await adminToken(dataDir, server.port);
    const notes = await deploy(makeApp(notesServer()), { port: server.port, token });
    const signedIn = await signInToApp(server.port, await signInBrowser(server.port, "robin", OWNER_PASSWORD), notes.url);
    const browser = new Browser(server.port, notes.url);
    const upload = await browser.fetch("/storage", { method: "POST", headers: { "content-type": "text/plain", authorization: `Bearer ${signedIn.id_token}` }, body: "private bytes" });
    assert.equal(upload.status, 201, upload.text);
    await mutate(await browser.connect(), 1, "add", "a row");

    assert.deepEqual(loose(dataDir), [], "the running server's data directory");
    // From here the sources of each copy are open to everyone, so a copy that kept its source's mode would show.
    loosen(dataDir);
    const backupDir = openDir("modes-backup-");
    const backup = await admin(["backup", "--to", backupDir], dataDir);
    assert.equal(backup.code, 0, backup.stderr);
    assert.deepEqual(loose(backupDir), [], "the backup");
    loosen(backupDir);
    const restoredDir = openDir("modes-restored-");
    const restored = await admin(["restore", "--from", backupDir], restoredDir);
    assert.equal(restored.code, 0, restored.stderr);
    assert.deepEqual(loose(restoredDir), [], "the restored data directory");

    await server.kill();
    assert.notDeepEqual(loose(dataDir), []);
    server = await startServer(dataDir);
    started.push(server);
    assert.deepEqual(loose(dataDir), [], "start-up tightened the old data directory");
});
