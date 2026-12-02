import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
const generatedDirectoryNames = new Set([
    ".cache",
    ".nyc_output",
    ".parcel-cache",
    ".pnpm-store",
    ".turbo",
    ".vite",
    "build",
    "coverage",
    "dist"
]);
function normalizePath(path: string): string {
    return path.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}
function cloneFileBytes(fileBytes: Map<string, Uint8Array>): Map<string, Uint8Array> {
    const cloned = new Map<string, Uint8Array>();
    for (const [path, bytes] of fileBytes) {
        cloned.set(path, new Uint8Array(bytes));
    }
    return cloned;
}
export type SourceFiles = Map<string, string>;
/** The read side of a source store, as the compiler and favicon resolver need it. */
export type SourceStoreLike = {
    hasFile?(path: string): boolean;
    listFiles(): Promise<string[]>;
    readFile(path: string): Promise<string>;
    readFileBytes?(path: string): Promise<Uint8Array>;
};
type Snapshot = {
    id: string;
    message: string;
    at: string;
    files: SourceFiles;
    fileBytes: Map<string, Uint8Array>;
};
/** The source store and dev file watcher both skip dependencies, VCS data, build output, the app binding and secret env files. */
export function shouldSkipSourceEntry(entry: {
    isDirectory(): boolean;
    name: string;
}, isRootEntry: boolean): boolean {
    const isRootBinding = isRootEntry && entry.name === "nook.json";
    const isServerEnv = isRootEntry && entry.name === ".env.nook.server";
    const isEnvTemplate = entry.name === ".env.example" || entry.name === ".env.sample";
    const isSecretEnv = (entry.name === ".env" || entry.name.startsWith(".env.") || entry.name === ".envrc") &&
        !isServerEnv &&
        !isEnvTemplate;
    return (entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === ".nook" ||
        entry.name === ".DS_Store" ||
        (entry.isDirectory() && generatedDirectoryNames.has(entry.name)) ||
        isRootBinding ||
        isSecretEnv);
}
async function readDirectory(rootDir: string, dir: string = rootDir, files: SourceFiles = new Map(), fileBytes: Map<string, Uint8Array> = new Map()): Promise<{
    fileBytes: Map<string, Uint8Array>;
    files: SourceFiles;
}> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (shouldSkipSourceEntry(entry, dir === rootDir)) {
            continue;
        }
        const absolutePath = join(dir, entry.name);
        if (entry.isDirectory()) {
            await readDirectory(rootDir, absolutePath, files, fileBytes);
            continue;
        }
        if (!entry.isFile()) {
            continue;
        }
        const storePath = normalizePath(relative(rootDir, absolutePath).split(sep).join("/"));
        const bytes = await readFile(absolutePath);
        fileBytes.set(storePath, new Uint8Array(bytes));
        files.set(storePath, bytes.toString("utf8"));
    }
    return { fileBytes, files };
}
export class MemorySourceStore {
    files: SourceFiles;
    fileBytes: Map<string, Uint8Array>;
    snapshots: Map<string, Snapshot>;
    archived: boolean;
    constructor(files: SourceFiles = new Map(), snapshots: Map<string, Snapshot> = new Map(), fileBytes: Map<string, Uint8Array> = new Map()) {
        this.files = new Map(files);
        this.fileBytes = cloneFileBytes(fileBytes);
        for (const [path, bytes] of this.fileBytes) {
            if (!this.files.has(path)) {
                this.files.set(path, Buffer.from(bytes).toString("utf8"));
            }
        }
        this.snapshots = new Map(snapshots);
        this.archived = false;
    }
    clone(): MemorySourceStore {
        return MemorySourceStore.fromState(this.files, this.snapshots, this.fileBytes);
    }
    /** Copies state verbatim, without the constructor's fileBytes-to-files
     *  mirroring — a caller may have removed a text entry on purpose while
     *  its bytes remain, and a copy must not resurrect it. */
    private static fromState(files: SourceFiles, snapshots: Map<string, Snapshot>, fileBytes: Map<string, Uint8Array>): MemorySourceStore {
        const store = new MemorySourceStore();
        store.files = new Map(files);
        store.fileBytes = cloneFileBytes(fileBytes);
        store.snapshots = new Map(snapshots);
        return store;
    }
    hasFile(path: string): boolean {
        return this.files.has(normalizePath(path));
    }
    async readFile(path: string): Promise<string> {
        const normalized = normalizePath(path);
        const contents = this.files.get(normalized);
        if (contents === undefined) {
            throw new Error(`Source file not found: ${normalized}`);
        }
        return contents;
    }
    async readFileBytes(path: string): Promise<Uint8Array> {
        const normalized = normalizePath(path);
        const bytes = this.fileBytes.get(normalized);
        if (bytes !== undefined) {
            return new Uint8Array(bytes);
        }
        const contents = this.files.get(normalized);
        if (contents === undefined) {
            throw new Error(`Source file not found: ${normalized}`);
        }
        return new TextEncoder().encode(contents);
    }
    async writeFile(path: string, contents: string): Promise<void> {
        if (this.archived) {
            throw new Error("Cannot write to an archived source store.");
        }
        const normalized = normalizePath(path);
        this.files.set(normalized, contents);
        this.fileBytes.set(normalized, new TextEncoder().encode(contents));
    }
    async writeFileBytes(path: string, bytes: Uint8Array): Promise<void> {
        if (this.archived) {
            throw new Error("Cannot write to an archived source store.");
        }
        const normalized = normalizePath(path);
        this.fileBytes.set(normalized, new Uint8Array(bytes));
        this.files.set(normalized, Buffer.from(bytes).toString("utf8"));
    }
    async listFiles(root: string = ""): Promise<string[]> {
        const normalizedRoot = normalizePath(root);
        return Array.from(this.files.keys())
            .filter((path) => path === normalizedRoot || path.startsWith(normalizedRoot ? `${normalizedRoot}/` : ""))
            .sort();
    }
    async snapshot(message: string = ""): Promise<string> {
        const id = randomUUID();
        this.snapshots.set(id, {
            id,
            message,
            at: new Date().toISOString(),
            fileBytes: cloneFileBytes(this.fileBytes),
            files: new Map(this.files)
        });
        return id;
    }
    async fork(snapshotId: string): Promise<MemorySourceStore> {
        const snapshot = this.snapshots.get(snapshotId);
        if (!snapshot) {
            throw new Error(`Unknown source snapshot: ${snapshotId}`);
        }
        return MemorySourceStore.fromState(snapshot.files, this.snapshots, snapshot.fileBytes);
    }
    async archive(): Promise<void> {
        this.archived = true;
    }
}
export async function createMemorySourceStoreFromDirectory(rootDir: string): Promise<MemorySourceStore> {
    const { fileBytes, files } = await readDirectory(rootDir);
    return new MemorySourceStore(files, new Map(), fileBytes);
}
export function sourcePathJoin(...parts: string[]): string {
    return normalizePath(posix.join(...parts));
}
export function sourcePathDirname(path: string): string {
    return normalizePath(posix.dirname(normalizePath(path)));
}
