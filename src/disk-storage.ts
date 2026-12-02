import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
    UnreadableObjectError,
    type StorageListOptions,
    type StorageObjectHead,
    type StorageObjectSummary,
    type StorageProvider,
    type StoragePutOptions,
    type StorageReadResult
} from "./storage.js";

export const DISK_STORAGE_FORMAT_VERSION = 1;

const FORMAT_FILE = "FORMAT";
const FORMAT_NAME = "nook-disk-storage";
const OBJECT_MAGIC = Buffer.from("NKOBJ", "ascii");
const PREFIX_BYTES = OBJECT_MAGIC.byteLength + 1 + 4;
const MAX_HEADER_BYTES = 1024 * 1024;
const DIR_PREFIX = "d_";
const FILE_PREFIX = "f_";
const STALE_TEMP_MS = 60 * 60 * 1000;
const UNREADABLE_CONTENT_TYPE = "application/octet-stream";

type StoredEnvelopeHeader = {
    contentType: string;
    metadata: Record<string, string>;
    sha256: string;
    size: number;
};

type ObjectInfo = StorageObjectHead & { lastModified: string };

function errorCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
}

async function syncDir(dir: string): Promise<void> {
    const handle = await open(dir, "r");
    try {
        await handle.sync();
    }
    finally {
        await handle.close();
    }
}

async function readOptionalFile(filePath: string): Promise<string | null> {
    try {
        return await readFile(filePath, "utf8");
    }
    catch (error) {
        if (errorCode(error) === "ENOENT") {
            return null;
        }
        throw error;
    }
}

async function pathExists(filePath: string): Promise<boolean> {
    try {
        await stat(filePath);
        return true;
    }
    catch (error) {
        if (errorCode(error) === "ENOENT") {
            return false;
        }
        throw error;
    }
}

function formatContent(): string {
    return `${JSON.stringify({ format: FORMAT_NAME, version: DISK_STORAGE_FORMAT_VERSION })}\n`;
}

function assertSupportedFormat(rootDir: string, raw: string): void {
    let parsed: { format?: unknown; version?: unknown };
    try {
        parsed = JSON.parse(raw) as { format?: unknown; version?: unknown };
    }
    catch {
        parsed = {};
    }
    if (parsed.format !== FORMAT_NAME || typeof parsed.version !== "number" || !Number.isSafeInteger(parsed.version) || parsed.version < 1) {
        throw new Error(`Unrecognized disk storage root ${rootDir}: ${FORMAT_FILE} does not describe a Nook disk storage format.`);
    }
    if (parsed.version > DISK_STORAGE_FORMAT_VERSION) {
        throw new Error(
            `Unsupported disk storage format version ${parsed.version} in ${rootDir}; this runtime supports up to version ${DISK_STORAGE_FORMAT_VERSION}.`
        );
    }
}

function validateSegment(segment: string, label: string): void {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.includes("\0") || segment.includes("\\")) {
        throw new Error(`Invalid storage ${label} segment.`);
    }
}

function splitObjectKey(key: string): string[] {
    if (key.length === 0 || key.startsWith("/") || key.endsWith("/") || key.includes("\0") || key.includes("\\")) {
        throw new Error(`Invalid storage key "${key}".`);
    }
    const segments = key.split("/");
    for (const segment of segments) {
        validateSegment(segment, "key");
    }
    return segments;
}

function parsePrefix(prefix: string): { directoryBoundary: boolean; lastPart: string; parentSegments: string[] } {
    if (prefix.length === 0) {
        return { directoryBoundary: true, lastPart: "", parentSegments: [] };
    }
    if (prefix.startsWith("/") || prefix.includes("\0") || prefix.includes("\\")) {
        throw new Error(`Invalid storage prefix "${prefix}".`);
    }
    if (prefix.endsWith("/")) {
        const segments = prefix.slice(0, -1).split("/");
        for (const segment of segments) {
            validateSegment(segment, "prefix");
        }
        return { directoryBoundary: true, lastPart: "", parentSegments: segments };
    }
    const segments = prefix.split("/");
    const lastPart = segments.pop() ?? "";
    for (const segment of segments) {
        validateSegment(segment, "prefix");
    }
    validateSegment(lastPart, "prefix");
    return { directoryBoundary: false, lastPart, parentSegments: segments };
}

function bodyChecksum(body: Uint8Array): string {
    return createHash("sha256").update(body).digest("hex");
}

function encodeEnvelope(body: Uint8Array, options: StoragePutOptions): Buffer {
    const header: StoredEnvelopeHeader = {
        contentType: options.contentType,
        metadata: { ...options.metadata },
        sha256: bodyChecksum(body),
        size: body.byteLength
    };
    const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
    const envelope = Buffer.allocUnsafe(PREFIX_BYTES + headerBuf.byteLength + body.byteLength);
    OBJECT_MAGIC.copy(envelope, 0);
    envelope[OBJECT_MAGIC.byteLength] = DISK_STORAGE_FORMAT_VERSION;
    envelope.writeUInt32BE(headerBuf.byteLength, OBJECT_MAGIC.byteLength + 1);
    headerBuf.copy(envelope, PREFIX_BYTES);
    envelope.set(body, PREFIX_BYTES + headerBuf.byteLength);
    return envelope;
}

function parseHeaderPrefix(prefix: Buffer): number {
    if (prefix.byteLength < PREFIX_BYTES || !prefix.subarray(0, OBJECT_MAGIC.byteLength).equals(OBJECT_MAGIC)) {
        throw new UnreadableObjectError("Corrupt disk storage object: missing header magic.");
    }
    const version = prefix[OBJECT_MAGIC.byteLength]!;
    if (version > DISK_STORAGE_FORMAT_VERSION) {
        throw new UnreadableObjectError(
            `Unsupported disk storage object format version ${version}; this runtime supports up to version ${DISK_STORAGE_FORMAT_VERSION}.`
        );
    }
    if (version !== DISK_STORAGE_FORMAT_VERSION) {
        throw new UnreadableObjectError(`Invalid disk storage object format version ${version}.`);
    }
    const headerLen = prefix.readUInt32BE(OBJECT_MAGIC.byteLength + 1);
    if (headerLen === 0 || headerLen > MAX_HEADER_BYTES) {
        throw new UnreadableObjectError(`Invalid disk storage object header length ${headerLen}.`);
    }
    return headerLen;
}

function parseHeaderJson(raw: Buffer): StoredEnvelopeHeader {
    let parsed: Partial<StoredEnvelopeHeader>;
    try {
        parsed = JSON.parse(raw.toString("utf8")) as Partial<StoredEnvelopeHeader>;
    }
    catch {
        throw new UnreadableObjectError("Corrupt disk storage object: malformed metadata header.");
    }
    if (typeof parsed !== "object" ||
        parsed === null ||
        typeof parsed.contentType !== "string" ||
        typeof parsed.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/.test(parsed.sha256) ||
        typeof parsed.size !== "number" ||
        !Number.isSafeInteger(parsed.size) ||
        parsed.size < 0 ||
        typeof parsed.metadata !== "object" ||
        parsed.metadata === null ||
        Array.isArray(parsed.metadata)) {
        throw new UnreadableObjectError("Corrupt disk storage object: malformed metadata header.");
    }
    const metadata: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.metadata)) {
        if (typeof v === "string") {
            metadata[k] = v;
        }
    }
    return {
        contentType: parsed.contentType,
        metadata,
        sha256: parsed.sha256,
        size: parsed.size
    };
}

export class DiskStorageProvider implements StorageProvider {
    readonly rootDir: string;
    // Directories whose entry in their parent is known to be on disk, so a put need not sync them again.
    private readonly durableDirs = new Set<string>();
    private formatVerified = false;
    private readonly formatPath: string;
    private readonly objectsDir: string;
    private readonly reportedUnreadable = new Set<string>();
    private readonly tmpDir: string;
    private writeReady: Promise<void> | undefined;

    constructor(rootDir: string) {
        this.rootDir = path.resolve(rootDir);
        this.formatPath = path.join(this.rootDir, FORMAT_FILE);
        this.objectsDir = path.join(this.rootDir, "objects");
        this.tmpDir = path.join(this.rootDir, ".tmp");
    }

    private objectPath(key: string): string {
        const segments = splitObjectKey(key);
        const leaf = segments.pop()!;
        return path.join(this.objectsDir, ...segments.map((segment) => `${DIR_PREFIX}${segment}`), `${FILE_PREFIX}${leaf}`);
    }

    // Reads create nothing. A tree with objects but no FORMAT file is refused rather than guessed at.
    private async verifyFormat(): Promise<boolean> {
        if (this.formatVerified) {
            return true;
        }
        let raw = await readOptionalFile(this.formatPath);
        if (raw === null && await pathExists(this.objectsDir)) {
            // FORMAT is written before objects/ exists, so a concurrent first put may have just created both.
            raw = await readOptionalFile(this.formatPath);
            if (raw === null) {
                throw new Error(`Unrecognized disk storage root ${this.rootDir}: objects/ exists but ${FORMAT_FILE} is missing.`);
            }
        }
        if (raw === null) {
            return false;
        }
        assertSupportedFormat(this.rootDir, raw);
        this.formatVerified = true;
        return true;
    }

    private prepareForWrite(): Promise<void> {
        this.writeReady ??= (async () => {
            const formatted = await this.verifyFormat();
            // The root's own entry belongs to whoever created it; sync above the root only for the folders made here.
            const createdFrom = await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
            if (createdFrom !== undefined) {
                for (let current = this.rootDir; ; current = path.dirname(current)) {
                    await syncDir(path.dirname(current));
                    if (current === createdFrom) {
                        break;
                    }
                }
            }
            await mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
            if (!formatted) {
                await this.writeFormat();
            }
            await this.removeStaleTemps();
        })().catch((error: unknown) => {
            this.writeReady = undefined;
            throw error;
        });
        return this.writeReady;
    }

    private async writeFormat(): Promise<void> {
        const tempPath = await this.writeTemp(Buffer.from(formatContent(), "utf8"));
        try {
            await link(tempPath, this.formatPath);
        }
        catch (error) {
            if (errorCode(error) !== "EEXIST") {
                throw error;
            }
        }
        finally {
            await unlink(tempPath).catch(() => undefined);
        }
        await syncDir(this.rootDir);
        assertSupportedFormat(this.rootDir, await readFile(this.formatPath, "utf8"));
        this.formatVerified = true;
    }

    // A crash between writing a temp file and moving it into place leaves it behind. Best effort: a failure here never fails a put.
    private async removeStaleTemps(): Promise<void> {
        try {
            const cutoff = Date.now() - STALE_TEMP_MS;
            for (const name of await readdir(this.tmpDir)) {
                const tempPath = path.join(this.tmpDir, name);
                try {
                    if ((await stat(tempPath)).mtimeMs < cutoff) {
                        await unlink(tempPath);
                    }
                }
                catch {
                    // Another process may have moved or removed it.
                }
            }
        }
        catch {
            // Nothing to sweep.
        }
    }

    private async ensureDurableDir(dir: string): Promise<void> {
        if (this.durableDirs.has(dir)) {
            return;
        }
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // A concurrent put may have created part of this path without syncing it yet, so sync every entry up to a known durable one.
        const synced: string[] = [];
        for (let current = dir; current !== this.rootDir && !this.durableDirs.has(current); current = path.dirname(current)) {
            await syncDir(path.dirname(current));
            synced.push(current);
        }
        for (const entry of synced) {
            this.durableDirs.add(entry);
        }
    }

    private async writeTemp(contents: Buffer): Promise<string> {
        const tempPath = path.join(this.tmpDir, `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`);
        const handle = await open(tempPath, "wx", 0o600);
        try {
            await handle.writeFile(contents);
            await handle.sync();
        }
        catch (error) {
            await handle.close().catch(() => undefined);
            await unlink(tempPath).catch(() => undefined);
            throw error;
        }
        await handle.close();
        return tempPath;
    }

    private reportUnreadable(filePath: string, error: Error): void {
        if (this.reportedUnreadable.has(filePath)) {
            return;
        }
        this.reportedUnreadable.add(filePath);
        console.warn(`Disk storage object ${filePath} is unreadable: ${error.message} It is listed by its file size so quotas stay honest, and reads of it fail until it is deleted or restored from a backup.`);
    }

    private async readObjectInfo(filePath: string): Promise<ObjectInfo | null> {
        let handle;
        try {
            handle = await open(filePath, "r");
        }
        catch (error) {
            if (errorCode(error) === "ENOENT") {
                return null;
            }
            throw error;
        }
        try {
            const fileStat = await handle.stat();
            const lastModified = fileStat.mtime.toISOString();
            try {
                const prefixBuf = Buffer.allocUnsafe(PREFIX_BYTES);
                const prefixRead = await handle.read(prefixBuf, 0, PREFIX_BYTES, 0);
                const headerLen = parseHeaderPrefix(prefixBuf.subarray(0, prefixRead.bytesRead));
                const headerBuf = Buffer.allocUnsafe(headerLen);
                const { bytesRead } = await handle.read(headerBuf, 0, headerLen, PREFIX_BYTES);
                if (bytesRead !== headerLen) {
                    throw new UnreadableObjectError("Corrupt disk storage object: truncated metadata header.");
                }
                const header = parseHeaderJson(headerBuf);
                if (fileStat.size !== PREFIX_BYTES + headerLen + header.size) {
                    throw new UnreadableObjectError("Corrupt disk storage object: body size mismatch.");
                }
                return { contentType: header.contentType, lastModified, metadata: header.metadata, size: header.size };
            }
            catch (error) {
                if (!(error instanceof UnreadableObjectError)) {
                    throw error;
                }
                // One bad file must not hide its owner's other objects or let the quota undercount.
                this.reportUnreadable(filePath, error);
                return { contentType: UNREADABLE_CONTENT_TYPE, lastModified, metadata: {}, size: fileStat.size };
            }
        }
        finally {
            await handle.close();
        }
    }

    async put(key: string, body: Uint8Array, options: StoragePutOptions): Promise<void> {
        const targetPath = this.objectPath(key);
        const targetDir = path.dirname(targetPath);
        const envelope = encodeEnvelope(body, options);
        await this.prepareForWrite();
        await this.ensureDurableDir(targetDir);
        const tempPath = await this.writeTemp(envelope);
        if (options.ifAbsent) {
            try {
                await link(tempPath, targetPath);
            }
            catch (error) {
                if (errorCode(error) === "EEXIST") {
                    throw new Error("A stored object already has this key.");
                }
                throw error;
            }
            finally {
                await unlink(tempPath).catch(() => undefined);
            }
        }
        else {
            try {
                await rename(tempPath, targetPath);
            }
            catch (error) {
                await unlink(tempPath).catch(() => undefined);
                throw error;
            }
        }
        await syncDir(targetDir);
    }

    async get(key: string): Promise<StorageReadResult | null> {
        const targetPath = this.objectPath(key);
        await this.verifyFormat();
        try {
            return await this.readObject(targetPath);
        }
        catch (error) {
            if (error instanceof UnreadableObjectError) {
                this.reportUnreadable(targetPath, error);
            }
            throw error;
        }
    }

    private async readObject(targetPath: string): Promise<StorageReadResult | null> {
        let raw: Buffer;
        try {
            raw = await readFile(targetPath);
        }
        catch (error) {
            if (errorCode(error) === "ENOENT") {
                return null;
            }
            throw error;
        }
        const headerLen = parseHeaderPrefix(raw.subarray(0, PREFIX_BYTES));
        const bodyOffset = PREFIX_BYTES + headerLen;
        if (raw.byteLength < bodyOffset) {
            throw new UnreadableObjectError("Corrupt disk storage object: truncated metadata header.");
        }
        const header = parseHeaderJson(raw.subarray(PREFIX_BYTES, bodyOffset));
        if (raw.byteLength !== bodyOffset + header.size) {
            throw new UnreadableObjectError("Corrupt disk storage object: body size mismatch.");
        }
        const body = Uint8Array.from(raw.subarray(bodyOffset));
        if (bodyChecksum(body) !== header.sha256) {
            throw new UnreadableObjectError("Corrupt disk storage object: body checksum mismatch.");
        }
        return {
            body,
            contentType: header.contentType,
            metadata: { ...header.metadata },
            size: header.size
        };
    }

    // An unreadable object is described by its file size with no metadata, so listings and owner deletes still work; `get` refuses it.
    async head(key: string): Promise<StorageObjectHead | null> {
        const targetPath = this.objectPath(key);
        await this.verifyFormat();
        const info = await this.readObjectInfo(targetPath);
        if (!info) {
            return null;
        }
        return {
            contentType: info.contentType,
            metadata: { ...info.metadata },
            size: info.size
        };
    }

    // Empty folders are left in place: removing them would race a put that just created its folder.
    async delete(key: string): Promise<void> {
        const targetPath = this.objectPath(key);
        await this.verifyFormat();
        try {
            await unlink(targetPath);
        }
        catch (error) {
            if (errorCode(error) !== "ENOENT") {
                throw error;
            }
            return;
        }
        await syncDir(path.dirname(targetPath));
    }

    async deletePrefix(prefix: string): Promise<void> {
        const parsed = parsePrefix(prefix);
        await this.verifyFormat();
        this.durableDirs.clear();
        if (parsed.directoryBoundary) {
            const targetDir = parsed.parentSegments.length === 0
                ? this.objectsDir
                : path.join(this.objectsDir, ...parsed.parentSegments.map((segment) => `${DIR_PREFIX}${segment}`));
            if (!await pathExists(targetDir)) {
                return;
            }
            await rm(targetDir, { force: true, recursive: true });
            await syncDir(path.dirname(targetDir));
            return;
        }
        const parentDir = path.join(this.objectsDir, ...parsed.parentSegments.map((segment) => `${DIR_PREFIX}${segment}`));
        let entries;
        try {
            entries = await readdir(parentDir, { withFileTypes: true });
        }
        catch (error) {
            if (errorCode(error) === "ENOENT") {
                return;
            }
            throw error;
        }
        for (const entry of entries) {
            if (entry.name.startsWith(FILE_PREFIX) && entry.name.slice(FILE_PREFIX.length).startsWith(parsed.lastPart)) {
                await unlink(path.join(parentDir, entry.name)).catch((error) => {
                    if (errorCode(error) !== "ENOENT") {
                        throw error;
                    }
                });
            }
            else if (entry.name.startsWith(DIR_PREFIX) && entry.name.slice(DIR_PREFIX.length).startsWith(parsed.lastPart)) {
                await rm(path.join(parentDir, entry.name), { force: true, recursive: true });
            }
        }
        await syncDir(parentDir);
    }

    async list(prefix: string, options: StorageListOptions = {}): Promise<StorageObjectSummary[]> {
        if (options.maxObjects !== undefined && options.maxObjects <= 0) {
            return [];
        }
        const parsed = parsePrefix(prefix);
        await this.verifyFormat();
        const startDir = path.join(this.objectsDir, ...parsed.parentSegments.map((segment) => `${DIR_PREFIX}${segment}`));
        const summaries: StorageObjectSummary[] = [];
        const limit = options.maxObjects ?? Number.POSITIVE_INFINITY;

        const walk = async (dirPath: string, keySegments: string[], segmentFilter: string): Promise<void> => {
            if (summaries.length >= limit) {
                return;
            }
            let entries;
            try {
                entries = await readdir(dirPath, { withFileTypes: true });
            }
            catch (error) {
                if (errorCode(error) === "ENOENT") {
                    return;
                }
                throw error;
            }
            const decoded: Array<{ fullPath: string; isDir: boolean; segment: string }> = [];
            for (const entry of entries) {
                if (entry.isFile() && entry.name.startsWith(FILE_PREFIX)) {
                    const segment = entry.name.slice(FILE_PREFIX.length);
                    if (segmentFilter === "" || segment.startsWith(segmentFilter)) {
                        decoded.push({ fullPath: path.join(dirPath, entry.name), isDir: false, segment });
                    }
                }
                else if (entry.isDirectory() && entry.name.startsWith(DIR_PREFIX)) {
                    const segment = entry.name.slice(DIR_PREFIX.length);
                    if (segmentFilter === "" || segment.startsWith(segmentFilter)) {
                        decoded.push({ fullPath: path.join(dirPath, entry.name), isDir: true, segment });
                    }
                }
            }
            // Order leaf `f_x` before subtree `d_x` so full keys arrive in lexicographic order.
            decoded.sort((left, right) => {
                if (left.segment !== right.segment) {
                    return left.segment < right.segment ? -1 : 1;
                }
                return left.isDir === right.isDir ? 0 : left.isDir ? 1 : -1;
            });
            for (const item of decoded) {
                if (summaries.length >= limit) {
                    return;
                }
                if (item.isDir) {
                    await walk(item.fullPath, [...keySegments, item.segment], "");
                }
                else {
                    const info = await this.readObjectInfo(item.fullPath);
                    if (!info) {
                        continue;
                    }
                    summaries.push({
                        contentType: info.contentType,
                        key: [...keySegments, item.segment].join("/"),
                        lastModified: info.lastModified,
                        size: info.size
                    });
                }
            }
        };

        await walk(startDir, parsed.parentSegments, parsed.directoryBoundary ? "" : parsed.lastPart);
        return summaries;
    }
}
