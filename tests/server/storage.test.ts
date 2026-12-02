// File storage: routes, upload,
// download and delete rules, limits, and the memory provider.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test } from "node:test";
import {
    DiskStorageProvider,
    MemoryStorageProvider,
    STORAGE_BLOCKED_CONTENT_TYPES,
    STORAGE_LIST_SCAN_MAX_OBJECTS,
    STORAGE_MAX_FILE_BYTES,
    STORAGE_MAX_OWNER_BYTES,
    StorageError,
    deleteStorageObject,
    appStorageObjectKey,
    appStoragePrefix,
    detectBlockedContent,
    handleStorageRequest,
    listAppStorageObjects,
    newObjectId,
    ownerStoragePrefix,
    parseStorageRoute,
    type StorageProvider,
    type StorageRequest,
    type StorageRequester,
} from "../../dist/storage.js";

const ORIGIN = "https://app.example.com";
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
const bytes = (text: string) => new TextEncoder().encode(text);
const verified: StorageRequester = { email: "ada@example.com", emailVerified: true, isAuthenticated: true, userId: "local:usr_ada" };
const otherUser: StorageRequester = { ...verified, email: "bob@example.com", userId: "local:usr_bob" };
const guest: StorageRequester = { isAuthenticated: false, userId: "guest:abc" };
const signedOut: StorageRequester = { isAuthenticated: false, userId: null };

function request(overrides: Partial<StorageRequest>): StorageRequest {
    return {
        appId: "app_1",
        origin: ORIGIN,
        ownerId: "owner_1",
        provider: new MemoryStorageProvider(),
        requester: verified,
        requireSignedIn: true,
        requireVerifiedEmail: true,
        route: { action: "upload" },
        body: bytes("hello"),
        contentType: "text/plain",
        ...overrides
    };
}

async function rejectsWith(promise: Promise<unknown>, code: string, status: number, message: string | RegExp): Promise<void> {
    await assert.rejects(promise, (error: unknown) => {
        assert.ok(error instanceof StorageError, String(error));
        assert.equal(error.name, "StorageError");
        assert.equal(error.code, code);
        assert.equal(error.status, status);
        if (typeof message === "string") assert.equal(error.message, message);
        else assert.match(error.message, message);
        return true;
    });
}

type UploadJson = { contentType: string; key: string; size: number; url: string };
async function upload(overrides: Partial<StorageRequest>): Promise<UploadJson> {
    const result = await handleStorageRequest(request(overrides));
    assert.equal(result.status, 201);
    return result.json as UploadJson;
}

test("keys are namespaced by hashed owner and app ids", () => {
    assert.equal(ownerStoragePrefix("owner_1"), `owners/${hex("owner_1")}/`);
    assert.equal(appStoragePrefix("owner_1", "app_1"), `owners/${hex("owner_1")}/apps/${hex("app_1")}/`);
    assert.equal(appStorageObjectKey("owner_1", "app_1", "public", "ab"), `owners/${hex("owner_1")}/apps/${hex("app_1")}/public/ab`);
    assert.match(newObjectId(), /^[0-9a-f]{32}$/);
    assert.notEqual(newObjectId(), newObjectId());
});

test("parseStorageRoute", () => {
    const id = "0123456789abcdef0123456789abcdef";
    assert.deepEqual(parseStorageRoute("POST", "/storage"), { action: "upload" });
    assert.deepEqual(parseStorageRoute("POST", "/storage/"), { action: "upload" });
    assert.equal(parseStorageRoute("GET", "/storage"), null);
    assert.deepEqual(parseStorageRoute("GET", `/storage/public/${id}`), { action: "download", id, visibility: "public" });
    assert.deepEqual(parseStorageRoute("DELETE", `/storage/private/${id}`), { action: "delete", id, visibility: "private" });
    assert.equal(parseStorageRoute("PUT", `/storage/private/${id}`), null);
    assert.equal(parseStorageRoute("GET", `/storage/shared/${id}`), null);
    assert.equal(parseStorageRoute("GET", `/storage/public/${id.toUpperCase()}`), null);
    assert.equal(parseStorageRoute("GET", `/storage/public/${id}/x`), null);
    assert.equal(parseStorageRoute("GET", "/api/storage"), null);
});

test("detectBlockedContent recognises executables and obvious HTML", () => {
    const signatures = [[0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe], [0xca, 0xfe, 0xba, 0xbf], [0x23, 0x21]];
    for (const signature of signatures) {
        assert.equal(detectBlockedContent(Uint8Array.from([...signature, 0, 0])), "executable", signature.join(","));
    }
    assert.equal(detectBlockedContent(Uint8Array.from([0x4d])), null);
    assert.equal(detectBlockedContent(Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes(" \n\t<!DOCTYPE HTML>")])), "html");
    assert.equal(detectBlockedContent(bytes("<html>")), "html");
    assert.equal(detectBlockedContent(bytes("<script>alert(1)</script>")), "html");
    assert.equal(detectBlockedContent(bytes("<svg></svg>")), null);
    assert.equal(detectBlockedContent(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
    assert.equal(STORAGE_BLOCKED_CONTENT_TYPES.has("text/html"), true);
    assert.equal(STORAGE_BLOCKED_CONTENT_TYPES.has("application/x-msdownload"), true);
    assert.equal(STORAGE_BLOCKED_CONTENT_TYPES.has("image/png"), false);
});

test("a host without a provider has no storage", async () => {
    await rejectsWith(handleStorageRequest(request({ provider: null })), "unavailable", 503, "This Nook server has no file storage configured, so file storage is unavailable for every app on it. Retry later, and report it if it keeps failing.");
});

test("uploads follow the signed-in and verified-email settings, each on its own", async () => {
    await rejectsWith(handleStorageRequest(request({ requester: signedOut })), "forbidden", 403, "A guest session or sign-in is required.");
    await rejectsWith(handleStorageRequest(request({ requester: signedOut, requireSignedIn: false, requireVerifiedEmail: false })), "forbidden", 403, "A guest session or sign-in is required.");
    const needsSignIn = "Uploads need a signed-in account. Sign the user in before calling upload.";
    const needsEmail = "Uploads need an account with a verified email address. Sign in with such an account before calling upload.";
    await rejectsWith(handleStorageRequest(request({ requester: guest })), "forbidden", 403, needsSignIn);
    await rejectsWith(handleStorageRequest(request({ requester: guest, requireVerifiedEmail: false })), "forbidden", 403, needsSignIn);
    await rejectsWith(handleStorageRequest(request({ requester: guest, requireSignedIn: false })), "forbidden", 403, needsEmail);
    await rejectsWith(handleStorageRequest(request({ requester: { ...verified, emailVerified: false } })), "forbidden", 403, needsEmail);
    await rejectsWith(handleStorageRequest(request({ requester: { ...verified, email: "" } })), "forbidden", 403, needsEmail);
    await rejectsWith(handleStorageRequest(request({ requester: { ...verified, emailVerified: undefined } })), "forbidden", 403, needsEmail);
    // A signed-in account without an email address may upload when only sign-in is required.
    await upload({ requester: { isAuthenticated: true, userId: "local:usr_carol" }, requireVerifiedEmail: false });
    await upload({ requester: guest, requireSignedIn: false, requireVerifiedEmail: false });
});

test("upload body and type limits", async () => {
    await rejectsWith(handleStorageRequest(request({ body: new Uint8Array(0) })), "invalid_request", 400, "The upload body is empty. Send the file bytes as the request body.");
    await rejectsWith(handleStorageRequest(request({ body: undefined })), "invalid_request", 400, "The upload body is empty. Send the file bytes as the request body.");
    await rejectsWith(handleStorageRequest(request({ body: new Uint8Array(STORAGE_MAX_FILE_BYTES + 1) })), "too_large", 413, "The upload is 5242881 bytes, past the 5242880 byte per-file limit. Upload a smaller file, or split it into parts.");
    const blocked = "Nook storage refuses executables, HTML, and scripts because they are served from the app origin. Upload images, media, or data files instead.";
    await rejectsWith(handleStorageRequest(request({ contentType: "Text/HTML; charset=utf-8" })), "blocked_type", 415, blocked);
    await rejectsWith(handleStorageRequest(request({ body: Uint8Array.from([0x4d, 0x5a, 0x90]), contentType: "image/png" })), "blocked_type", 415, blocked);
    assert.equal(STORAGE_MAX_FILE_BYTES, 5 * 1024 * 1024);
    const exact = await upload({ body: new Uint8Array(STORAGE_MAX_FILE_BYTES) });
    assert.equal(exact.size, STORAGE_MAX_FILE_BYTES);
});

test("the per-file limit is a parameter", async () => {
    await rejectsWith(handleStorageRequest(request({ body: new Uint8Array(11), maxFileBytes: 10 })), "too_large", 413, "The upload is 11 bytes, past the 10 byte per-file limit. Upload a smaller file, or split it into parts.");
    assert.equal((await upload({ body: new Uint8Array(10), maxFileBytes: 10 })).size, 10);
    const large = STORAGE_MAX_FILE_BYTES + 1;
    assert.equal((await upload({ body: new Uint8Array(large), maxFileBytes: large })).size, large);
});

test("an upload stores the bytes privately by default and returns its key and URL", async () => {
    const provider = new MemoryStorageProvider();
    const result = await upload({ provider, contentType: "Image/PNG; foo=bar" });
    assert.match(result.key, /^private\/[0-9a-f]{32}$/);
    assert.deepEqual(result, { contentType: "image/png", key: result.key, size: 5, url: `${ORIGIN}/storage/${result.key}` });
    const [visibility, id] = result.key.split("/") as ["private", string];
    const head = await provider.head(appStorageObjectKey("owner_1", "app_1", visibility, id));
    assert.equal(head?.contentType, "image/png");
    assert.equal(head?.metadata["uploader-id"], "local:usr_ada");
    assert.equal(head?.metadata["uploader-email"], "ada@example.com");
    assert.ok(!Number.isNaN(Date.parse(head?.metadata["created-at"] ?? "")));
    const publicResult = await upload({ provider, makePublic: true, contentType: "nonsense" });
    assert.match(publicResult.key, /^public\//);
    assert.equal(publicResult.contentType, "application/octet-stream");
    assert.equal((await upload({ provider, contentType: undefined })).contentType, "application/octet-stream");
});

test("with both settings off, as in nook dev, a guest writes under the given owner", async () => {
    const provider = new MemoryStorageProvider();
    const result = await upload({ provider, ownerId: "local", requester: guest, requireSignedIn: false, requireVerifiedEmail: false });
    const [, id] = result.key.split("/");
    const head = await provider.head(appStorageObjectKey("local", "app_1", "private", id ?? ""));
    assert.equal(head?.metadata["uploader-id"], "guest:abc");
    assert.equal(head?.metadata["uploader-email"], "");
});

// Wraps a memory provider and reports `phantomBytes` already used under the owner.
// A slow listing answers with the state from when it was asked, as a remote file store's listing does.
function quotaProvider(ownerId: string, phantomBytes: number, listDelayMs = 0): StorageProvider {
    const inner = new MemoryStorageProvider();
    return {
        put: (key, body, options) => inner.put(key, body, options),
        get: (key) => inner.get(key),
        head: (key) => inner.head(key),
        delete: (key) => inner.delete(key),
        list: async (prefix, options) => {
            const listed = await inner.list(prefix, options);
            await delay(listDelayMs);
            return prefix === ownerStoragePrefix(ownerId) ? [...listed, { key: `${prefix}elsewhere/x`, size: phantomBytes }] : listed;
        }
    } satisfies StorageProvider;
}

test("the per-owner quota counts every app of the owner", async () => {
    assert.equal(STORAGE_MAX_OWNER_BYTES, 100 * 1024 * 1024);
    await rejectsWith(handleStorageRequest(request({ provider: quotaProvider("owner_1", STORAGE_MAX_OWNER_BYTES - 4) })), "quota_exceeded", 413, "The owner of this app has used their 104857600 byte storage quota across all their apps. Delete files you no longer need before uploading more.");
    await upload({ provider: quotaProvider("owner_1", STORAGE_MAX_OWNER_BYTES - 5) });
});

test("the per-owner quota is a parameter", async () => {
    await rejectsWith(handleStorageRequest(request({ maxOwnerBytes: 1000, provider: quotaProvider("owner_1", 996) })), "quota_exceeded", 413, "The owner of this app has used their 1000 byte storage quota across all their apps. Delete files you no longer need before uploading more.");
    await upload({ maxOwnerBytes: 1000, provider: quotaProvider("owner_1", 995) });
    await upload({ maxOwnerBytes: STORAGE_MAX_OWNER_BYTES * 2, provider: quotaProvider("owner_1", STORAGE_MAX_OWNER_BYTES) });
});

test("concurrent uploads by one owner are serialized against the quota", async () => {
    const provider = quotaProvider("owner_1", STORAGE_MAX_OWNER_BYTES - 8, 20);
    const results = await Promise.allSettled([handleStorageRequest(request({ provider })), handleStorageRequest(request({ provider }))]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected");
    assert.equal(rejected?.status === "rejected" && rejected.reason instanceof StorageError ? rejected.reason.code : null, "quota_exceeded");
});

test("provider failures become retryable unavailable errors that say what may have happened", async () => {
    const cause = new Error("socket hang up");
    const failing = (method: keyof StorageProvider): StorageProvider => {
        const inner = new MemoryStorageProvider();
        const provider: StorageProvider = {
            put: (key, body, options) => inner.put(key, body, options),
            get: (key) => inner.get(key),
            head: (key) => inner.head(key),
            delete: (key) => inner.delete(key),
            list: (prefix, options) => inner.list(prefix, options)
        };
        provider[method] = async () => { throw cause; };
        return provider;
    };
    const prefix = "The storage backend did not answer, so this request has no confirmed result.";
    await assert.rejects(handleStorageRequest(request({ provider: failing("list") })), (error: unknown) => {
        assert.ok(error instanceof StorageError);
        assert.equal(error.code, "unavailable");
        assert.equal(error.status, 503);
        assert.equal(error.message, `${prefix} Nothing was changed, so retry the request.`);
        assert.equal(error.cause, cause);
        return true;
    });
    await rejectsWith(handleStorageRequest(request({ provider: failing("put") })), "unavailable", 503, `${prefix} The upload may already have been stored under a key you never received. List your files before you upload again, or the retry can leave a duplicate.`);
    const id = newObjectId();
    await rejectsWith(handleStorageRequest(request({ provider: failing("delete"), route: { action: "delete", id, visibility: "public" } })), "unavailable", 503, `${prefix} The delete may already have been applied. List your files before you retry.`);
    await rejectsWith(handleStorageRequest(request({ provider: failing("get"), requester: signedOut, route: { action: "download", id, visibility: "public" } })), "unavailable", 503, `${prefix} Nothing was changed, so retry the request.`);
    const own = new StorageError("not_found", "custom");
    const passthrough = failing("get");
    passthrough.get = async () => { throw own; };
    await assert.rejects(handleStorageRequest(request({ provider: passthrough, route: { action: "download", id, visibility: "public" } })), (error) => error === own);
});

test("downloads: visibility rules and response headers", async () => {
    const provider = new MemoryStorageProvider();
    const privateKey = (await upload({ provider, contentType: "image/png" })).key;
    const publicKey = (await upload({ provider, makePublic: true, contentType: "image/png" })).key;
    const route = (key: string) => {
        const [visibility, id] = key.split("/") as ["private" | "public", string];
        return { action: "download" as const, id, visibility };
    };
    const privateOnly = "This file is private to signed-in users. Sign the user in, then read it again.";
    await rejectsWith(handleStorageRequest(request({ provider, requester: signedOut, route: route(privateKey) })), "forbidden", 403, privateOnly);
    await rejectsWith(handleStorageRequest(request({ provider, requester: guest, route: route(privateKey) })), "forbidden", 403, privateOnly);
    let hooked = 0;
    const result = await handleStorageRequest(request({ provider, requester: otherUser, route: route(privateKey), beforeDownload: async () => { hooked += 1; } }));
    assert.equal(hooked, 1);
    assert.deepEqual(result, {
        body: bytes("hello"),
        headers: {
            "Cache-Control": "private, no-store",
            "Content-Type": "image/png",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff"
        },
        status: 200
    });
    const publicRead = await handleStorageRequest(request({ provider, requester: signedOut, route: route(publicKey) }));
    assert.equal(publicRead.headers?.["Cache-Control"], "public, max-age=3600");
    const notFound = "No stored file has that key. List the keys you uploaded before reading one.";
    await rejectsWith(handleStorageRequest(request({ provider, route: { action: "download", id: newObjectId(), visibility: "public" } })), "not_found", 404, notFound);
});

test("downloads in local dev let a guest read private files", async () => {
    const provider = new MemoryStorageProvider();
    const dev = { ownerId: "local", provider, requester: guest, requireSignedIn: false, requireVerifiedEmail: false };
    const key = (await upload(dev)).key;
    const [, id] = key.split("/");
    const result = await handleStorageRequest(request({ ...dev, route: { action: "download", id: id ?? "", visibility: "private" } }));
    assert.equal(result.status, 200);
});

test("browser-active content written out of band is served as a download", async () => {
    const provider = new MemoryStorageProvider();
    const id = newObjectId();
    await provider.put(appStorageObjectKey("owner_1", "app_1", "public", id), bytes("<p>"), { contentType: "text/html", metadata: {} });
    const result = await handleStorageRequest(request({ provider, route: { action: "download", id, visibility: "public" } }));
    assert.equal(result.headers?.["Content-Type"], "application/octet-stream");
    assert.equal(result.headers?.["Content-Disposition"], "attachment");
});

test("a file a browser could run as a document is served as a download and keeps its type", async () => {
    const provider = new MemoryStorageProvider();
    const served = async (contentType: string) => {
        const { key } = await upload({ provider, makePublic: true, contentType, body: bytes("<x/>") });
        const result = await handleStorageRequest(request({ provider, route: { action: "download", id: key.split("/")[1] ?? "", visibility: "public" } }));
        return [result.headers?.["Content-Type"], result.headers?.["Content-Disposition"] ?? "inline"];
    };
    for (const type of ["image/svg+xml", "application/xml", "text/xml", "application/rss+xml", "unknown/unknown", "application/octet-stream", "application/pdf", "text/css", "multipart/x-mixed-replace"]) {
        assert.deepEqual(await served(type), [type, "attachment"], type);
    }
    for (const type of ["image/png", "image/gif", "audio/mpeg", "video/mp4", "text/plain", "application/json"]) {
        assert.deepEqual(await served(type), [type, "inline"], type);
    }
});

test("only the uploader can delete a file; a missing file deletes idempotently", async () => {
    const provider = new MemoryStorageProvider();
    const key = (await upload({ provider, makePublic: true })).key;
    const [, id] = key.split("/");
    const route = { action: "delete" as const, id: id ?? "", visibility: "public" as const };
    const objectKey = appStorageObjectKey("owner_1", "app_1", "public", id ?? "");
    await rejectsWith(handleStorageRequest(request({ provider, requester: otherUser, route })), "forbidden", 403, "Only the user who uploaded a file can delete it. Sign in as that user, or delete a file this user uploaded.");
    await rejectsWith(handleStorageRequest(request({ provider, requester: signedOut, route })), "forbidden", 403, "A guest session or sign-in is required.");
    assert.ok(await provider.head(objectKey));
    assert.deepEqual(await handleStorageRequest(request({ provider, route })), { status: 204 });
    assert.equal(await provider.head(objectKey), null);
    assert.deepEqual(await handleStorageRequest(request({ provider, route })), { status: 204 });
});

test("delete resolves uploader aliases and denies unattributed objects", async () => {
    const provider = new MemoryStorageProvider();
    const id = newObjectId();
    const objectKey = appStorageObjectKey("owner_1", "app_1", "private", id);
    const route = { action: "delete" as const, id, visibility: "private" as const };
    await provider.put(objectKey, bytes("x"), { contentType: "text/plain", metadata: { "uploader-id": "guest:old" } });
    const resolved: string[] = [];
    const resolveUserId = async (userId: string) => { resolved.push(userId); return "local:usr_ada"; };
    assert.deepEqual(await handleStorageRequest(request({ provider, resolveUserId, route })), { status: 204 });
    assert.deepEqual(resolved, ["guest:old"]);
    await provider.put(objectKey, bytes("x"), { contentType: "text/plain", metadata: {} });
    await rejectsWith(handleStorageRequest(request({ provider, route })), "forbidden", 403, /^Only the user who uploaded/);
});

test("deleteStorageObject removes the object", async () => {
    const provider = new MemoryStorageProvider();
    await provider.put("k", bytes("abc"), { contentType: "text/plain", metadata: {} });
    await deleteStorageObject(provider, "k");
    assert.equal(await provider.head("k"), null);
});

test("listAppStorageObjects describes one app's files, newest first", async () => {
    const provider = new MemoryStorageProvider();
    const prefix = appStoragePrefix("owner_1", "app_1");
    const ids = [newObjectId(), newObjectId(), newObjectId()];
    await provider.put(`${prefix}private/${ids[0]}`, bytes("aa"), { contentType: "image/png", metadata: { "created-at": "2026-01-01T00:00:00.000Z", "uploader-email": "ada@example.com", "uploader-id": "local:usr_ada" } });
    await provider.put(`${prefix}public/${ids[1]}`, bytes("bbb"), { contentType: "text/plain", metadata: { "created-at": "2026-03-01T00:00:00.000Z" } });
    await provider.put(`${prefix}public/${ids[2]}`, bytes("c"), { contentType: "text/csv", metadata: { "created-at": "2026-02-01T00:00:00.000Z", "uploader-email": "", "uploader-id": "" } });
    await provider.put(`${prefix}public/not-an-id`, bytes("ignored"), { contentType: "text/plain", metadata: {} });
    await provider.put(`${prefix}public/${newObjectId()}/nested`, bytes("ignored"), { contentType: "text/plain", metadata: {} });
    await provider.put(`${appStoragePrefix("owner_1", "app_2")}public/${newObjectId()}`, bytes("other app"), { contentType: "text/plain", metadata: {} });
    const listing = await listAppStorageObjects(provider, { appId: "app_1", ownerId: "owner_1" });
    assert.deepEqual(listing, {
        objects: [
            { contentType: "text/plain", createdAt: "2026-03-01T00:00:00.000Z", id: ids[1], key: `public/${ids[1]}`, size: 3, uploaderEmail: null, uploaderId: null, visibility: "public" },
            { contentType: "text/csv", createdAt: "2026-02-01T00:00:00.000Z", id: ids[2], key: `public/${ids[2]}`, size: 1, uploaderEmail: null, uploaderId: null, visibility: "public" },
            { contentType: "image/png", createdAt: "2026-01-01T00:00:00.000Z", id: ids[0], key: `private/${ids[0]}`, size: 2, uploaderEmail: "ada@example.com", uploaderId: "local:usr_ada", visibility: "private" }
        ],
        totalBytes: 6,
        totalCount: 3,
        truncated: false
    });
});

test("listAppStorageObjects bounds the scan and the metadata lookups", async () => {
    const prefix = appStoragePrefix("owner_1", "app_1");
    const scanned: Array<{ key: string; lastModified: string; size: number }> = [];
    for (let index = 0; index <= STORAGE_LIST_SCAN_MAX_OBJECTS; index += 1) {
        scanned.push({ key: `${prefix}public/${index.toString(16).padStart(32, "0")}`, lastModified: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(), size: 1 });
    }
    const listOptions: unknown[] = [];
    let heads = 0;
    const provider: StorageProvider = {
        put: async () => undefined,
        get: async () => null,
        head: async () => { heads += 1; return null; },
        delete: async () => undefined,
        list: async (_prefix, options) => { listOptions.push(options); return scanned; }
    };
    const listing = await listAppStorageObjects(provider, { appId: "app_1", ownerId: "owner_1" });
    assert.deepEqual(listOptions, [{ maxObjects: STORAGE_LIST_SCAN_MAX_OBJECTS + 1 }]);
    assert.equal(listing.totalCount, STORAGE_LIST_SCAN_MAX_OBJECTS);
    assert.equal(listing.totalBytes, STORAGE_LIST_SCAN_MAX_OBJECTS);
    assert.equal(listing.truncated, true);
    assert.equal(listing.objects.length, 500);
    assert.equal(heads, 500);
    // Without a HEAD the listing falls back to the scan's own fields.
    assert.deepEqual(listing.objects[0], { contentType: "application/octet-stream", createdAt: scanned[STORAGE_LIST_SCAN_MAX_OBJECTS - 1]?.lastModified, id: (STORAGE_LIST_SCAN_MAX_OBJECTS - 1).toString(16).padStart(32, "0"), key: `public/${(STORAGE_LIST_SCAN_MAX_OBJECTS - 1).toString(16).padStart(32, "0")}`, size: 1, uploaderEmail: null, uploaderId: null, visibility: "public" });
    const exact = await listAppStorageObjects({ ...provider, list: async () => scanned.slice(0, 500) }, { appId: "app_1", ownerId: "owner_1" });
    assert.equal(exact.truncated, false);
});

function describeStorageProviderContract(
    name: string,
    createFixture: () => { cleanup: () => void; provider: StorageProvider & { deletePrefix(prefix: string): Promise<void> } }
): void {
    const withProvider = async (
        fn: (provider: StorageProvider & { deletePrefix(prefix: string): Promise<void> }) => Promise<void>
    ): Promise<void> => {
        const fixture = createFixture();
        try {
            await fn(fixture.provider);
        }
        finally {
            fixture.cleanup();
        }
    };

    describe(`${name}: storage provider contract`, () => {
        test("keeps copies, preserves metadata, honours list limits and ifAbsent, and deletes idempotently", async () => {
            await withProvider(async (provider) => {
                const body = bytes("abc");
                const meta = { m: "1" };
                await provider.put("a/1", body, { contentType: "text/plain", metadata: meta });
                await provider.put("a/2", bytes("de"), { contentType: "text/csv", metadata: {} });
                await provider.put("b/1", bytes("f"), { contentType: "text/plain", metadata: {} });
                body[0] = 0x7a;
                meta.m = "mutated";
                const stored = await provider.get("a/1");
                assert.deepEqual(stored, { body: bytes("abc"), contentType: "text/plain", metadata: { m: "1" }, size: 3 });
                if (stored) {
                    stored.body[0] = 0x7a;
                    stored.metadata.m = "changed";
                }
                assert.deepEqual(await provider.head("a/1"), { contentType: "text/plain", metadata: { m: "1" }, size: 3 });
                const listedA = await provider.list("a/");
                assert.deepEqual(
                    listedA.map(({ key, size, contentType }) => ({ key, size, contentType })),
                    [{ key: "a/1", size: 3, contentType: "text/plain" }, { key: "a/2", size: 2, contentType: "text/csv" }]
                );
                for (const summary of listedA) {
                    assert.ok(summary.lastModified && !Number.isNaN(Date.parse(summary.lastModified)));
                }
                assert.deepEqual((await provider.list("a/", { maxObjects: 1 })).map((o) => o.key), ["a/1"]);
                assert.deepEqual(await provider.list("a/", { maxObjects: 0 }), []);
                await provider.delete("a/1");
                await provider.delete("a/1");
                await provider.delete("missing/key");
                assert.equal(await provider.get("a/1"), null);
                assert.equal(await provider.head("a/1"), null);
                await provider.put("a/2", bytes("x"), { contentType: "text/plain", metadata: {} });
                assert.equal((await provider.get("a/2"))?.size, 1);
                await assert.rejects(
                    provider.put("a/2", bytes("x"), { contentType: "text/plain", ifAbsent: true, metadata: {} }),
                    { message: "A stored object already has this key." }
                );
                await provider.put("a/3", bytes("ok"), { contentType: "text/plain", ifAbsent: true, metadata: { k: "v" } });
                assert.deepEqual(await provider.head("a/3"), { contentType: "text/plain", metadata: { k: "v" }, size: 2 });
            });
        });

        test("removes everything under a prefix without touching sibling prefixes", async () => {
            await withProvider(async (provider) => {
                await provider.put("app1/public/a", bytes("1"), { contentType: "text/plain", metadata: {} });
                await provider.put("app1/private/b", bytes("22"), { contentType: "text/plain", metadata: {} });
                await provider.put("app1/private/b/nested", bytes("333"), { contentType: "text/plain", metadata: {} });
                await provider.put("app10/public/c", bytes("4"), { contentType: "text/plain", metadata: {} });
                await provider.put("app2/public/d", bytes("5"), { contentType: "text/plain", metadata: {} });

                await provider.deletePrefix("app1/");
                assert.deepEqual(await provider.list("app1/"), []);
                assert.equal(await provider.head("app1/public/a"), null);
                assert.equal(await provider.head("app1/private/b/nested"), null);
                assert.deepEqual((await provider.list("app10/")).map((o) => o.key), ["app10/public/c"]);
                assert.deepEqual((await provider.list("app2/")).map((o) => o.key), ["app2/public/d"]);

                await provider.deletePrefix("app1");
                assert.deepEqual(await provider.list("app10/"), []);
                assert.deepEqual((await provider.list("")).map((o) => o.key), ["app2/public/d"]);

                await provider.deletePrefix("nonexistent/");
                assert.deepEqual((await provider.list("")).map((o) => o.key), ["app2/public/d"]);
            });
        });

        test("supports HTTP upload, download, listing an app's files and delete end to end", async () => {
            await withProvider(async (provider) => {
                const uploaded = await upload({ provider, makePublic: true, contentType: "image/png", body: bytes("png-bytes") });
                const [visibility, id] = uploaded.key.split("/") as ["public", string];
                const downloaded = await handleStorageRequest(request({
                    provider,
                    requester: signedOut,
                    route: { action: "download", id, visibility }
                }));
                assert.equal(downloaded.status, 200);
                assert.deepEqual(downloaded.body, bytes("png-bytes"));
                assert.equal(downloaded.headers?.["Content-Type"], "image/png");

                const prefix = appStoragePrefix("owner_1", "app_1");
                await provider.put(`${prefix}public/not-an-id`, bytes("ignored"), { contentType: "text/plain", metadata: {} });
                await provider.put(`${prefix}public/${id}/nested`, bytes("ignored"), { contentType: "text/plain", metadata: {} });

                const listing = await listAppStorageObjects(provider, { appId: "app_1", ownerId: "owner_1" });
                assert.equal(listing.totalCount, 1);
                assert.equal(listing.totalBytes, 9);
                assert.equal(listing.objects[0]?.key, uploaded.key);
                assert.equal(listing.objects[0]?.uploaderId, "local:usr_ada");

                assert.deepEqual(await handleStorageRequest(request({
                    provider,
                    route: { action: "delete", id, visibility }
                })), { status: 204 });
                assert.deepEqual(await handleStorageRequest(request({
                    provider,
                    route: { action: "delete", id, visibility }
                })), { status: 204 });
            });
        });
    });
}

describeStorageProviderContract("MemoryStorageProvider", () => ({
    cleanup: () => undefined,
    provider: new MemoryStorageProvider()
}));

describeStorageProviderContract("DiskStorageProvider", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nook-disk-storage-contract-"));
    return {
        cleanup: () => rmSync(dir, { force: true, recursive: true }),
        provider: new DiskStorageProvider(dir)
    };
});
