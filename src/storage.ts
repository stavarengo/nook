// Built-in file storage: uploads and downloads over plain HTTP, kept on disk by a
// server and in memory by `nook dev`.
//
// This module is a self-contained HTTP surface: each runtime (a server's and the
// dev server's) resolves the requester's auth and the target app its own way, then hands a `StorageRequest` to
// `handleStorageRequest`, which validates, talks to a `StorageProvider`, and returns
// a plain `StorageHttpResult` the caller writes to the response.
import { createHash, randomBytes } from "node:crypto";
import type { Auth } from "./_core/index.js";
/** The default `maxFileBytes`: 5 MiB per file. */
export const STORAGE_MAX_FILE_BYTES: number = 5 * 1024 * 1024;
/** The default `maxOwnerBytes`: 100 MiB per owner across all their apps. */
export const STORAGE_MAX_OWNER_BYTES: number = 100 * 1024 * 1024;
const OBJECT_ID_BYTES = 16;
const OBJECT_ID_PATTERN = /^[0-9a-f]{32}$/u;
const CONTENT_TYPE_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/u;
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const STATUS_BY_CODE = {
    blocked_type: 415,
    forbidden: 403,
    invalid_request: 400,
    not_found: 404,
    quota_exceeded: 413,
    too_large: 413,
    unavailable: 503,
    damaged: 500
};
export type StorageVisibility = "private" | "public";
export type StorageObjectSummary = {
    contentType?: string;
    key: string;
    lastModified?: string;
    size: number;
};
export type StoragePutOptions = {
    contentType: string;
    ifAbsent?: boolean;
    metadata: Record<string, string>;
};
export type StorageObjectHead = {
    contentType: string;
    metadata: Record<string, string>;
    size: number;
};
export type StorageReadResult = StorageObjectHead & {
    body: Uint8Array;
};
export type StorageListOptions = {
    maxObjects?: number;
};
export type StorageProvider = {
    put(key: string, body: Uint8Array, options: StoragePutOptions): Promise<void>;
    get(key: string): Promise<StorageReadResult | null>;
    head(key: string): Promise<StorageObjectHead | null>;
    delete(key: string): Promise<void>;
    deletePrefix?(prefix: string): Promise<void>;
    list(prefix: string, options?: StorageListOptions): Promise<StorageObjectSummary[]>;
};
export type StorageErrorCode = "blocked_type" | "damaged" | "forbidden" | "invalid_request" | "not_found" | "quota_exceeded" | "too_large" | "unavailable";
/** A provider throws this for an object whose stored bytes it cannot read back: corrupt, truncated, or written by a newer version. Retrying does not help. */
export class UnreadableObjectError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UnreadableObjectError";
    }
}
export class StorageError extends Error {
    readonly code: StorageErrorCode;
    constructor(code: StorageErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.code = code;
        this.name = "StorageError";
    }
    get status(): number {
        return STATUS_BY_CODE[this.code];
    }
}
function hashId(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}
export type StorageRequester = Pick<Auth, "email" | "emailVerified" | "isAuthenticated" | "userId">;
export type StorageRoute = {
    action: "upload";
} | {
    action: "delete" | "download";
    id: string;
    visibility: StorageVisibility;
};
export type StorageRequest = {
    beforeDownload?: () => Promise<void>;
    appId: string;
    /** The account that owns the app. Storage keys and the quota are per owner. */
    ownerId: string;
    origin: string;
    provider: StorageProvider | null;
    requester: StorageRequester;
    /** Uploads, deletes and private reads need a signed-in account, not only a guest session. */
    requireSignedIn: boolean;
    /** Uploads and deletes need an email address the sign-in service verified. */
    requireVerifiedEmail: boolean;
    /** The largest upload in bytes. Defaults to STORAGE_MAX_FILE_BYTES. */
    maxFileBytes?: number;
    /** The bytes one owner may store across all their apps. Defaults to STORAGE_MAX_OWNER_BYTES. */
    maxOwnerBytes?: number;
    resolveUserId?: (userId: string) => Promise<string>;
    route: StorageRoute;
    body?: Uint8Array;
    contentType?: string;
    makePublic?: boolean;
};
export type StorageHttpResult = {
    body?: Uint8Array;
    headers?: Record<string, string>;
    json?: unknown;
    status: number;
};
// All files of one owner share this prefix across all their apps, so the storage
// quota adds up everything under it.
export function ownerStoragePrefix(ownerId: string): string {
    return `owners/${hashId(ownerId)}/`;
}
// All files of one app share this prefix within the owner's.
export function appStoragePrefix(ownerId: string, appId: string): string {
    return `${ownerStoragePrefix(ownerId)}apps/${hashId(appId)}/`;
}
export function appStorageObjectKey(ownerId: string, appId: string, visibility: StorageVisibility, id: string): string {
    return `${appStoragePrefix(ownerId, appId)}${visibility}/${id}`;
}
export function newObjectId(): string {
    return randomBytes(OBJECT_ID_BYTES).toString("hex");
}
function isVisibility(value: unknown): value is StorageVisibility {
    return value === "private" || value === "public";
}
// Parse an app-relative path (basePath already stripped) into a storage route, or
// `null` if it is not a storage request. Shapes: `POST /storage`,
// `GET|DELETE /storage/{public|private}/{id}`.
export function parseStorageRoute(method: string, pathname: string): StorageRoute | null {
    const parts = pathname.split("/").filter(Boolean);
    if (parts[0] !== "storage") {
        return null;
    }
    if (parts.length === 1) {
        return method === "POST" ? { action: "upload" } : null;
    }
    if (parts.length === 3 && isVisibility(parts[1]) && OBJECT_ID_PATTERN.test(parts[2])) {
        if (method === "GET") {
            return { action: "download", id: parts[2], visibility: parts[1] };
        }
        if (method === "DELETE") {
            return { action: "delete", id: parts[2], visibility: parts[1] };
        }
    }
    return null;
}
function sanitizeContentType(value: string | undefined): string {
    if (!value) {
        return DEFAULT_CONTENT_TYPE;
    }
    const normalized = value.split(";")[0]?.trim().toLowerCase() ?? "";
    return CONTENT_TYPE_PATTERN.test(normalized) ? normalized : DEFAULT_CONTENT_TYPE;
}
// Content types that are hard-banned at upload: native executables, installers,
// scripts, and browser-active documents (HTML/JS). Storage serves user files from
// the app's own origin, so active documents are an XSS/phishing surface, and
// executables make Nook a malware host. There is no legitimate "host my HTML in
// storage" use case — apps ship their UI through the app bundle.
export const STORAGE_BLOCKED_CONTENT_TYPES: ReadonlySet<string> = new Set([
    // Browser-active documents
    "text/html",
    "application/xhtml+xml",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "text/ecmascript",
    "application/ecmascript",
    // Windows executables
    "application/x-msdownload",
    "application/x-msdos-program",
    "application/vnd.microsoft.portable-executable",
    "application/bat",
    "application/x-bat",
    "application/cmd",
    "application/x-cmd",
    // Unix executables
    "application/x-executable",
    "application/x-elf",
    "application/x-mach-binary",
    // Shell and scripting languages
    "application/x-sh",
    "text/x-sh",
    "application/x-shellscript",
    "text/x-shellscript",
    "application/x-csh",
    "text/x-csh",
    "application/x-perl",
    "text/x-perl",
    "application/x-python",
    "text/x-python",
    "application/x-python-script",
    "text/x-python-script",
    "application/x-tcl",
    "text/x-tcl",
    // Java
    "application/java-archive",
    "application/x-java-archive",
    "application/x-java-vm",
    // Disk images and app packages
    "application/x-iso9660-image",
    "application/x-apple-diskimage",
    "application/x-dmg",
    "application/vnd.apple.installer+xml",
    "application/vnd.android.package-archive",
    "application/x-ms-application"
]);
function startsWithBytes(body: Uint8Array, signature: number[], offset = 0): boolean {
    if (body.byteLength < offset + signature.length) {
        return false;
    }
    return signature.every((byte, index) => body[offset + index] === byte);
}
// Magic-byte detection so a renamed executable declared as e.g. `image/png` is
// still rejected. Covers PE (`MZ`: .exe/.dll/.scr), ELF, Mach-O (all endiannesses;
// 0xCAFEBABE doubles as Java class files), and shebang scripts. HTML gets a cheap
// prefix sniff for the unambiguous cases; the declared-type denylist plus
// `storedFileHeaders` cover the rest.
export function detectBlockedContent(body: Uint8Array): "executable" | "html" | null {
    const executableSignatures = [
        [0x4d, 0x5a], // PE ("MZ")
        [0x7f, 0x45, 0x4c, 0x46], // ELF
        [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit BE
        [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit BE
        [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit LE
        [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit LE
        [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal / Java class
        [0xca, 0xfe, 0xba, 0xbf], // Mach-O universal 64-bit
        [0x23, 0x21] // Shebang ("#!")
    ];
    if (executableSignatures.some((signature) => startsWithBytes(body, signature))) {
        return "executable";
    }
    let start = startsWithBytes(body, [0xef, 0xbb, 0xbf]) ? 3 : 0;
    while (start < body.byteLength && (body[start] === 0x09 || body[start] === 0x0a || body[start] === 0x0d || body[start] === 0x20)) {
        start += 1;
    }
    const prefix = new TextDecoder("utf-8", { fatal: false })
        .decode(body.subarray(start, start + 16))
        .toLowerCase();
    if (prefix.startsWith("<!doctype html") || prefix.startsWith("<html") || prefix.startsWith("<script")) {
        return "html";
    }
    return null;
}
// Types a browser opened on directly shows as a picture, a player or text, never as a
// document that runs script: images other than SVG, audio, video, plain text, JSON.
// Any XML type can be a scripted document, and `unknown/unknown` and the like are
// sniffed into HTML once `nosniff` is gone, so the list allows rather than denies.
function opensInert(contentType: string): boolean {
    const [type, subtype = ""] = contentType.split("/");
    if (subtype.includes("xml")) {
        return false;
    }
    return type === "image" || type === "audio" || type === "video" || contentType === "text/plain" || contentType === "application/json";
}
/**
 * The headers of a stored file's download. User bytes are served from the app's own
 * origin. The sandbox CSP gives a rendered document an opaque origin without script,
 * but a proxy can strip or replace it, so every type that could render as a document
 * also goes out as an attachment: opened directly it downloads, while `<img>`, media
 * and `fetch` ignore the disposition. HTML or script that reached the file store out
 * of band loses its type as well.
 */
export function storedFileHeaders(contentType: string): Record<string, string> {
    const active = /html|javascript|ecmascript/u.test(contentType);
    return {
        "Content-Type": active ? DEFAULT_CONTENT_TYPE : contentType,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        ...(active || !opensInert(contentType) ? { "Content-Disposition": "attachment" } : {})
    };
}
// Writes (upload, delete) need a guest session or sign-in, plus what the two
// settings add. `nook dev` turns both off so local iteration needs no sign-in.
/** Who uploads or deletes for `request`, or a StorageError when they may not. A server calls it before reading an upload's body, too. */
export function ensureWriter(request: Pick<StorageRequest, "ownerId" | "requester" | "requireSignedIn" | "requireVerifiedEmail">): {
    ownerId: string;
    userId: string;
} {
    const { email, emailVerified, isAuthenticated, userId } = request.requester;
    if (!userId) {
        throw new StorageError("forbidden", "A guest session or sign-in is required.");
    }
    if (request.requireSignedIn && !isAuthenticated) {
        throw new StorageError("forbidden", "Uploads need a signed-in account. Sign the user in before calling upload.");
    }
    if (request.requireVerifiedEmail && (!email || emailVerified !== true)) {
        throw new StorageError("forbidden", "Uploads need an account with a verified email address. Sign in with such an account before calling upload.");
    }
    return { ownerId: request.ownerId, userId };
}
// Storage I/O can fail transiently or be misconfigured. Any non-Storage error
// from a provider call becomes a retryable `unavailable` (a 503 instead of a raw
// 500). The provider error rides along as `cause` so the server can log it.
// A provider can also fail after it applied the write, so a write says the
// outcome is unknown instead of promising that nothing changed. `what` names the
// operation, because an upload cannot be checked by key: the key only comes back
// when the put succeeds.
async function callProvider<T>(what: "delete" | "read" | "upload", operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    }
    catch (error) {
        if (error instanceof StorageError) {
            throw error;
        }
        if (error instanceof UnreadableObjectError) {
            throw new StorageError("damaged", "This file is stored but its bytes on the server are damaged, so it cannot be read, and retrying will not help. Delete it and upload it again, or ask the server's operator to restore it from a backup.", { cause: error });
        }
        const detail = what === "read"
            ? "Nothing was changed, so retry the request."
            : what === "upload"
                ? "The upload may already have been stored under a key you never received. List your files before you upload again, or the retry can leave a duplicate."
                : "The delete may already have been applied. List your files before you retry.";
        throw new StorageError("unavailable", `The storage backend did not answer, so this request has no confirmed result. ${detail}`, {
            cause: error
        });
    }
}
async function ownerBytesUsed(provider: StorageProvider, ownerId: string): Promise<number> {
    const objects = await callProvider("read", () => provider.list(ownerStoragePrefix(ownerId)));
    return objects.reduce((total, object) => total + object.size, 0);
}
// Uploads for one owner wait for each other, so two cannot both pass the quota check.
const ownerUploadChains = new Map<string, Promise<void>>();
async function withOwnerUploadLock<T>(ownerId: string, run: () => Promise<T>): Promise<T> {
    const previous = ownerUploadChains.get(ownerId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const next = previous.catch(() => undefined).then(() => held);
    ownerUploadChains.set(ownerId, next);
    await previous.catch(() => undefined);
    try {
        return await run();
    }
    finally {
        release();
        if (ownerUploadChains.get(ownerId) === next) {
            ownerUploadChains.delete(ownerId);
        }
    }
}
// Both the app's delete route and the owner's delete through the control API use this path.
export async function deleteStorageObject(provider: StorageProvider, key: string): Promise<void> {
    await callProvider("delete", () => provider.delete(key));
}
export async function handleStorageRequest(request: StorageRequest): Promise<StorageHttpResult> {
    const { provider, route } = request;
    if (!provider) {
        // `provider` is the server's file store. A missing one is a server
        // configuration problem that no CLI command can fix.
        throw new StorageError("unavailable", "This Nook server has no file storage configured, so file storage is unavailable for every app on it. Retry later, and report it if it keeps failing.");
    }
    if (route.action === "upload") {
        const { ownerId, userId } = ensureWriter(request);
        const body = request.body ?? new Uint8Array(0);
        if (body.byteLength === 0) {
            throw new StorageError("invalid_request", "The upload body is empty. Send the file bytes as the request body.");
        }
        const maxFileBytes = request.maxFileBytes ?? STORAGE_MAX_FILE_BYTES;
        const maxOwnerBytes = request.maxOwnerBytes ?? STORAGE_MAX_OWNER_BYTES;
        if (body.byteLength > maxFileBytes) {
            throw new StorageError("too_large", `The upload is ${body.byteLength} bytes, past the ${maxFileBytes} byte per-file limit. Upload a smaller file, or split it into parts.`);
        }
        const declaredType = sanitizeContentType(request.contentType);
        if (STORAGE_BLOCKED_CONTENT_TYPES.has(declaredType) || detectBlockedContent(body)) {
            throw new StorageError("blocked_type", "Nook storage refuses executables, HTML, and scripts because they are served from the app origin. Upload images, media, or data files instead.");
        }
        const visibility = request.makePublic ? "public" : "private";
        const id = newObjectId();
        const contentType = declaredType;
        const objectKey = appStorageObjectKey(ownerId, request.appId, visibility, id);
        const upload = async () => {
            if (await ownerBytesUsed(provider, ownerId) + body.byteLength > maxOwnerBytes) {
                throw new StorageError("quota_exceeded", `The owner of this app has used their ${maxOwnerBytes} byte storage quota across all their apps. Delete files you no longer need before uploading more.`);
            }
            await callProvider("upload", () => provider.put(objectKey, body, {
                contentType,
                metadata: {
                    "created-at": new Date().toISOString(),
                    "uploader-email": request.requester.email ?? "",
                    "uploader-id": userId
                }
            }));
            const key = `${visibility}/${id}`;
            return {
                json: { contentType, key, size: body.byteLength, url: `${request.origin}/storage/${key}` },
                status: 201
            };
        };
        return withOwnerUploadLock(ownerId, upload);
    }
    if (route.action === "download") {
        // Private reads follow the requireSignedIn write gate, so a guest that may
        // upload, as in `nook dev`, can also read its private uploads back.
        if (route.visibility === "private" &&
            (!request.requester.userId || (request.requireSignedIn && !request.requester.isAuthenticated))) {
            throw new StorageError("forbidden", "This file is private to signed-in users. Sign the user in, then read it again.");
        }
        await request.beforeDownload?.();
        const stored = await callProvider("read", () => provider.get(appStorageObjectKey(request.ownerId, request.appId, route.visibility, route.id)));
        if (!stored) {
            throw new StorageError("not_found", "No stored file has that key. List the keys you uploaded before reading one.");
        }
        return {
            body: stored.body,
            headers: {
                "Cache-Control": route.visibility === "public" ? "public, max-age=3600" : "private, no-store",
                ...storedFileHeaders(stored.contentType.toLowerCase())
            },
            status: 200
        };
    }
    // route.action === "delete". Scope deletion to the object's uploader, so one end
    // user cannot delete another's files — public object ids appear in their URLs, so
    // without this any signed-in user could delete them. (A sign-in to an app carries
    // no server role, so the app's owner gets no override here either; the owner
    // deletes through the control API with `nook storage delete` instead.)
    const { ownerId, userId } = ensureWriter(request);
    const key = appStorageObjectKey(ownerId, request.appId, route.visibility, route.id);
    // If the object exists, only its uploader may delete it. A missing `uploader-id`
    // (an object we can't attribute) is treated as not yours. Deny rather than fall
    // open. A missing object (head === null) falls through to an idempotent delete.
    const head = await callProvider("read", () => provider.head(key));
    const uploaderId = head?.metadata["uploader-id"];
    const resolvedUploaderId = uploaderId && request.resolveUserId
        ? await request.resolveUserId(uploaderId)
        : uploaderId;
    if (head && resolvedUploaderId !== userId) {
        throw new StorageError("forbidden", "Only the user who uploaded a file can delete it. Sign in as that user, or delete a file this user uploaded.");
    }
    await deleteStorageObject(provider, key);
    return { status: 204 };
}
export type AppStorageObject = {
    contentType: string;
    createdAt: string | null;
    id: string;
    key: string;
    size: number;
    uploaderEmail: string | null;
    uploaderId: string | null;
    visibility: StorageVisibility;
};
export type AppStorageListing = {
    objects: AppStorageObject[];
    totalBytes: number;
    totalCount: number;
    truncated: boolean;
};
export const STORAGE_LIST_SCAN_MAX_OBJECTS = 10_000;
const LIST_METADATA_MAX_OBJECTS = 500;
const LIST_METADATA_CONCURRENCY = 8;
// Owner-facing listing of one app's files, newest first, with uploader
// attribution from file metadata. It is bounded on purpose, so that a hostile flood
// of tiny files cannot make the listing itself unusable:
//   - the key scan stops at STORAGE_LIST_SCAN_MAX_OBJECTS (totals are exact
//     unless `truncated` reports the cap was hit);
//   - metadata requires a HEAD per object, so after sorting the scan newest-first
//     by the provider's `lastModified` (free in list responses), only the newest
//     LIST_METADATA_MAX_OBJECTS objects are described.
export async function listAppStorageObjects(provider: StorageProvider, { appId, ownerId }: {
    appId: string;
    ownerId: string;
}): Promise<AppStorageListing> {
    const prefix = appStoragePrefix(ownerId, appId);
    // Fetch one object beyond the cap as a sentinel: exactly-at-cap inventories are
    // complete and must not be reported as truncated.
    const scanned = await callProvider("read", () => provider.list(prefix, { maxObjects: STORAGE_LIST_SCAN_MAX_OBJECTS + 1 }));
    const scanTruncated = scanned.length > STORAGE_LIST_SCAN_MAX_OBJECTS;
    const stored = scanTruncated ? scanned.slice(0, STORAGE_LIST_SCAN_MAX_OBJECTS) : scanned;
    const parsed = stored.flatMap((object) => {
        const [visibility, id, ...rest] = object.key.slice(prefix.length).split("/");
        if (rest.length > 0 || !visibility || !isVisibility(visibility) || !id || !OBJECT_ID_PATTERN.test(id)) {
            return [];
        }
        return [{ id, lastModified: object.lastModified ?? "", size: object.size, visibility }];
    });
    parsed.sort((a, b) => b.lastModified.localeCompare(a.lastModified));
    const described = parsed.slice(0, LIST_METADATA_MAX_OBJECTS);
    const objects = new Array<AppStorageObject>(described.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(LIST_METADATA_CONCURRENCY, described.length) }, async () => {
        while (next < described.length) {
            const index = next;
            next += 1;
            const entry = described[index];
            const head = await callProvider("read", () => provider.head(appStorageObjectKey(ownerId, appId, entry.visibility, entry.id)));
            objects[index] = {
                contentType: head?.contentType ?? DEFAULT_CONTENT_TYPE,
                createdAt: head?.metadata["created-at"] || entry.lastModified || null,
                id: entry.id,
                key: `${entry.visibility}/${entry.id}`,
                size: head?.size ?? entry.size,
                uploaderEmail: head?.metadata["uploader-email"] || null,
                uploaderId: head?.metadata["uploader-id"] || null,
                visibility: entry.visibility
            };
        }
    });
    await Promise.all(workers);
    objects.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    return {
        objects,
        totalBytes: parsed.reduce((total, entry) => total + entry.size, 0),
        totalCount: parsed.length,
        truncated: parsed.length > described.length || scanTruncated
    };
}
type MemoryStoredObject = {
    body: Uint8Array;
    contentType: string;
    lastModified: string;
    metadata: Record<string, string>;
};
// In-memory provider backing `nook dev`; resets when the dev process restarts.
export class MemoryStorageProvider implements StorageProvider {
    private readonly objects = new Map<string, MemoryStoredObject>();
    async put(key: string, body: Uint8Array, options: StoragePutOptions): Promise<void> {
        if (options.ifAbsent && this.objects.has(key)) {
            throw new Error("A stored object already has this key.");
        }
        this.objects.set(key, {
            body: Uint8Array.from(body),
            contentType: options.contentType,
            lastModified: new Date().toISOString(),
            metadata: { ...options.metadata }
        });
    }
    async get(key: string): Promise<StorageReadResult | null> {
        const stored = this.objects.get(key);
        return stored
            ? {
                body: Uint8Array.from(stored.body),
                contentType: stored.contentType,
                metadata: { ...stored.metadata },
                size: stored.body.byteLength
            }
            : null;
    }
    async head(key: string): Promise<StorageObjectHead | null> {
        const stored = this.objects.get(key);
        return stored
            ? {
                contentType: stored.contentType,
                metadata: { ...stored.metadata },
                size: stored.body.byteLength
            }
            : null;
    }
    async delete(key: string): Promise<void> {
        this.objects.delete(key);
    }
    async deletePrefix(prefix: string): Promise<void> {
        for (const key of Array.from(this.objects.keys())) {
            if (key.startsWith(prefix)) {
                this.objects.delete(key);
            }
        }
    }
    async list(prefix: string, options: StorageListOptions = {}): Promise<StorageObjectSummary[]> {
        const summaries: StorageObjectSummary[] = [];
        for (const [key, stored] of this.objects) {
            if (options.maxObjects !== undefined && summaries.length >= options.maxObjects) {
                break;
            }
            if (key.startsWith(prefix)) {
                summaries.push({
                    contentType: stored.contentType,
                    key,
                    lastModified: stored.lastModified,
                    size: stored.body.byteLength
                });
            }
        }
        return summaries;
    }
}
export { DISK_STORAGE_FORMAT_VERSION, DiskStorageProvider } from "./disk-storage.js";
