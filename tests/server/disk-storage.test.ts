import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
    DISK_STORAGE_FORMAT_VERSION,
    DiskStorageProvider,
    appStorageObjectKey,
    ownerStoragePrefix,
    handleStorageRequest,
    listAppStorageObjects,
    newObjectId
} from "../../dist/storage.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const plain = { contentType: "text/plain", metadata: {} };

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
    const root = mkdtempSync(path.join(tmpdir(), "nook-disk-storage-"));
    try {
        await fn(root);
    }
    finally {
        rmSync(root, { force: true, recursive: true });
    }
}

function objectFile(root: string, key: string): string {
    const segments = key.split("/");
    const leaf = segments.pop()!;
    return path.join(root, "objects", ...segments.map((segment) => `d_${segment}`), `f_${leaf}`);
}

function inode(filePath: string): string {
    const info = statSync(filePath);
    return `${info.dev}:${info.ino}`;
}

// Kill tests cannot tell an fsynced write from one still in the page cache, so record which inodes get synced.
async function recordSyncs(fn: () => Promise<void>): Promise<Set<string>> {
    const probe = await open(import.meta.filename, "r");
    const prototype = Object.getPrototypeOf(probe) as { sync: FileHandle["sync"] };
    await probe.close();
    const original = prototype.sync;
    const synced = new Set<string>();
    prototype.sync = async function (this: FileHandle) {
        const info = await this.stat();
        synced.add(`${info.dev}:${info.ino}`);
        return original.call(this);
    };
    try {
        await fn();
    }
    finally {
        prototype.sync = original;
    }
    return synced;
}

describe("DiskStorageProvider durability", () => {
    test("put syncs the object, its folder and every folder it created; delete syncs the folder it removed from", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            const putSyncs = await recordSyncs(() => provider.put("a/b/c", bytes("payload"), plain));
            const expected = [root, path.join(root, "objects"), path.join(root, "objects", "d_a"), path.join(root, "objects", "d_a", "d_b"), objectFile(root, "a/b/c")];
            for (const entry of expected) {
                assert.ok(putSyncs.has(inode(entry)), `put must sync ${path.relative(root, entry) || "the root"}`);
            }

            const secondPut = await recordSyncs(() => provider.put("a/b/d", bytes("more"), plain));
            assert.ok(secondPut.has(inode(path.join(root, "objects", "d_a", "d_b"))), "a put into an existing folder syncs that folder");
            assert.ok(secondPut.has(inode(objectFile(root, "a/b/d"))));

            const folder = inode(path.join(root, "objects", "d_a", "d_b"));
            assert.ok((await recordSyncs(() => provider.delete("a/b/c"))).has(folder), "delete syncs the folder it unlinked from");
            assert.ok((await recordSyncs(() => provider.deletePrefix("a/b/"))).has(inode(path.join(root, "objects", "d_a"))), "deletePrefix syncs the parent of the removed folder");
        });
    });

    test("a put into a root that does not exist yet syncs every folder it created above the root", async () => {
        await withRoot(async (parent) => {
            const root = path.join(parent, "new", "root");
            const synced = await recordSyncs(() => new DiskStorageProvider(root).put("k", bytes("x"), plain));
            for (const entry of [parent, path.join(parent, "new"), root]) {
                assert.ok(synced.has(inode(entry)), `put must sync ${entry}`);
            }
        });
    });

    test("never syncs above an existing root, so a parent the process cannot read does not block uploads", { skip: process.getuid?.() === 0 }, async () => {
        await withRoot(async (parent) => {
            const root = path.join(parent, "root");
            mkdirSync(root);
            chmodSync(parent, 0o311);
            try {
                await new DiskStorageProvider(root).put("a/b", bytes("x"), plain);
            }
            finally {
                chmodSync(parent, 0o755);
            }
            assert.equal((await new DiskStorageProvider(root).get("a/b"))?.size, 1);
        });
    });

    test("an upload never fails because the last file in its folder is being deleted", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            const failures: string[] = [];
            for (let index = 0; index < 100; index += 1) {
                await provider.put(`dir${index}/old`, bytes("x"), plain);
                const [, put] = await Promise.allSettled([provider.delete(`dir${index}/old`), provider.put(`dir${index}/new`, bytes("y"), plain)]);
                if (put.status === "rejected") {
                    failures.push(String(put.reason));
                }
            }
            assert.deepEqual(failures, []);
        });
    });

    test("the first put removes temp files a crash left behind more than an hour ago and keeps recent ones", async () => {
        await withRoot(async (root) => {
            await new DiskStorageProvider(root).put("seed", bytes("x"), plain);
            const stale = path.join(root, ".tmp", "1-0-dead.tmp");
            const recent = path.join(root, ".tmp", "2-0-live.tmp");
            writeFileSync(stale, Buffer.alloc(1024));
            writeFileSync(recent, Buffer.alloc(1024));
            const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
            utimesSync(stale, twoHoursAgo, twoHoursAgo);
            await new DiskStorageProvider(root).put("next", bytes("y"), plain);
            assert.deepEqual(readdirSync(path.join(root, ".tmp")), ["2-0-live.tmp"]);
        });
    });
});

describe("DiskStorageProvider format", () => {
    test("persists objects and metadata across reopening, marks the root and leaves no temp files", async () => {
        await withRoot(async (root) => {
            const fresh = new DiskStorageProvider(root);
            assert.equal(await fresh.get("owners/o/apps/a/public/abc"), null);
            assert.deepEqual(await fresh.list(""), []);
            assert.deepEqual(readdirSync(root), [], "reads create nothing");

            await fresh.put("owners/o/apps/a/public/abc", bytes("payload"), {
                contentType: "image/webp",
                metadata: { "created-at": "2026-01-01T00:00:00.000Z", "uploader-id": "u1" }
            });
            await assert.rejects(
                fresh.put("owners/o/apps/a/public/abc", bytes("other"), { contentType: "image/webp", ifAbsent: true, metadata: {} }),
                { message: "A stored object already has this key." }
            );
            assert.deepEqual(readdirSync(path.join(root, ".tmp")), []);
            assert.deepEqual(JSON.parse(readFileSync(path.join(root, "FORMAT"), "utf8")), { format: "nook-disk-storage", version: DISK_STORAGE_FORMAT_VERSION });

            const reopened = new DiskStorageProvider(root);
            assert.deepEqual(await reopened.get("owners/o/apps/a/public/abc"), {
                body: bytes("payload"),
                contentType: "image/webp",
                metadata: { "created-at": "2026-01-01T00:00:00.000Z", "uploader-id": "u1" },
                size: 7
            });
            const listed = await reopened.list("owners/o/apps/a/");
            assert.deepEqual(listed.map(({ key, size }) => ({ key, size })), [{ key: "owners/o/apps/a/public/abc", size: 7 }]);
            assert.ok(listed[0]?.lastModified && !Number.isNaN(Date.parse(listed[0].lastModified)));
        });
    });

    test("refuses a root marked with a newer format, an unknown marker, or objects without a marker", async () => {
        await withRoot(async (root) => {
            await new DiskStorageProvider(root).put("a/b", bytes("x"), plain);
            const marker = path.join(root, "FORMAT");

            writeFileSync(marker, JSON.stringify({ format: "nook-disk-storage", version: DISK_STORAGE_FORMAT_VERSION + 1 }));
            const newer = new DiskStorageProvider(root);
            const newerMessage = new RegExp(`Unsupported disk storage format version ${DISK_STORAGE_FORMAT_VERSION + 1}`);
            await assert.rejects(newer.get("a/b"), newerMessage);
            await assert.rejects(newer.list(""), newerMessage);
            await assert.rejects(newer.put("a/c", bytes("x"), plain), newerMessage);

            writeFileSync(marker, "something else");
            await assert.rejects(new DiskStorageProvider(root).head("a/b"), /FORMAT does not describe a Nook disk storage format/);

            unlinkSync(marker);
            const unmarked = new DiskStorageProvider(root);
            await assert.rejects(unmarked.list(""), /objects\/ exists but FORMAT is missing/);
            await assert.rejects(unmarked.put("a/c", bytes("x"), plain), /objects\/ exists but FORMAT is missing/);
        });
    });

    test("refuses an object whose body changed on disk without changing its length", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            await provider.put("k/x", bytes("hello"), plain);
            const file = objectFile(root, "k/x");
            const raw = readFileSync(file);
            raw[raw.byteLength - 1] ^= 0x01;
            writeFileSync(file, raw);
            await assert.rejects(provider.get("k/x"), { message: "Corrupt disk storage object: body checksum mismatch." });
        });
    });
});

describe("DiskStorageProvider unreadable objects", () => {
    test("are listed and described by their file size, never served, and never block the owner's uploads or listing", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            const goodKey = appStorageObjectKey("owner_1", "app_1", "public", newObjectId());
            const truncatedKey = appStorageObjectKey("owner_1", "app_1", "public", newObjectId());
            const newerKey = appStorageObjectKey("owner_1", "app_1", "private", newObjectId());
            for (const key of [goodKey, truncatedKey, newerKey]) {
                await provider.put(key, bytes("hello"), { contentType: "image/png", metadata: { "uploader-id": "local:usr_ada" } });
            }
            truncateSync(objectFile(root, truncatedKey), 12);
            const newerFile = objectFile(root, newerKey);
            const raw = readFileSync(newerFile);
            raw[5] = DISK_STORAGE_FORMAT_VERSION + 1;
            writeFileSync(newerFile, raw);

            const warnings: string[] = [];
            const originalWarn = console.warn;
            console.warn = (message: string) => {
                warnings.push(message);
            };
            try {
                const listed = new Map((await provider.list(ownerStoragePrefix("owner_1"))).map((summary) => [summary.key, summary]));
                assert.equal(listed.size, 3);
                assert.deepEqual([listed.get(goodKey)?.contentType, listed.get(goodKey)?.size], ["image/png", 5]);
                assert.deepEqual([listed.get(truncatedKey)?.contentType, listed.get(truncatedKey)?.size], ["application/octet-stream", 12]);
                assert.equal(listed.get(newerKey)?.contentType, "application/octet-stream");
                assert.deepEqual(await provider.head(truncatedKey), { contentType: "application/octet-stream", metadata: {}, size: 12 });

                await assert.rejects(provider.get(truncatedKey), { message: "Corrupt disk storage object: truncated metadata header." });
                await assert.rejects(provider.get(newerKey), /Unsupported disk storage object format version/);

                const download = handleStorageRequest({
                    appId: "app_1",
                    origin: "https://app.example.com",
                    ownerId: "owner_1",
                    provider,
                    requester: { emailVerified: false, isAuthenticated: false, userId: null },
                    requireSignedIn: false,
                    requireVerifiedEmail: false,
                    route: { action: "download", id: truncatedKey.split("/").at(-1)!, visibility: "public" }
                });
                await assert.rejects(download, { code: "damaged", status: 500, message: /damaged, so it cannot be read, and retrying will not help/ });

                const listing = await listAppStorageObjects(provider, { appId: "app_1", ownerId: "owner_1" });
                assert.equal(listing.totalCount, 3);
                const upload = await handleStorageRequest({
                    body: bytes("new file"),
                    contentType: "text/plain",
                    appId: "app_1",
                    origin: "https://app.example.com",
                    ownerId: "owner_1",
                    provider,
                    requester: { email: "ada@example.com", emailVerified: true, isAuthenticated: true, userId: "local:usr_ada" },
                    requireSignedIn: true,
                    requireVerifiedEmail: true,
                    route: { action: "upload" }
                });
                assert.equal(upload.status, 201);
                await provider.list(ownerStoragePrefix("owner_1"));
            }
            finally {
                console.warn = originalWarn;
            }
            assert.equal(warnings.length, 2, "each unreadable object is reported once");
            assert.ok(warnings.every((warning) => warning.includes("is unreadable")));

            await provider.delete(truncatedKey);
            assert.equal(await provider.head(truncatedKey), null);
        });
    });
});

describe("DiskStorageProvider keys", () => {
    test("concurrent ifAbsent writes admit exactly one writer", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
                provider.put("race/key", bytes(`v${index}`), { contentType: "text/plain", ifAbsent: true, metadata: { winner: String(index) } })
            ));
            const losers = results.filter((result) => result.status === "rejected");
            assert.equal(results.length - losers.length, 1);
            for (const loser of losers) {
                assert.equal(loser.status === "rejected" && loser.reason instanceof Error ? loser.reason.message : null, "A stored object already has this key.");
            }
            assert.deepEqual(readdirSync(path.join(root, ".tmp")), []);
        });
    });

    test("rejects traversal and malformed keys or prefixes", async () => {
        await withRoot(async (root) => {
            const provider = new DiskStorageProvider(root);
            for (const badKey of ["", "/leading", "trailing/", "a//b", "../escape", "a/../b", "a/./b", "a\\b", "a\0b"]) {
                await assert.rejects(provider.put(badKey, bytes("x"), plain));
                await assert.rejects(provider.get(badKey));
                await assert.rejects(provider.head(badKey));
                await assert.rejects(provider.delete(badKey));
            }
            for (const badPrefix of ["/leading", "a//b", "../escape", "a/../b", "a\\b", "a\0b"]) {
                await assert.rejects(provider.list(badPrefix));
                await assert.rejects(provider.deletePrefix(badPrefix));
            }
            assert.deepEqual(readdirSync(root), [], "rejected keys create nothing");
        });
    });
});
