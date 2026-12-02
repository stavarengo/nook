import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { LogEntry } from "../../runtime.js";

export type AppLogBounds = {
    /** A segment file is closed and a new one started once it reaches this size. */
    segmentBytes: number;
    /** Older segments beyond this many are deleted, so one app keeps at most about segments × segmentBytes. */
    segments: number;
    /** Entries older than this are not read, and a segment whose newest entry is older is deleted. */
    maxAgeMs: number;
    /** A longer entry keeps its level, time and message, and its data is replaced by a note. */
    entryBytes: number;
};

export const APP_LOG_BOUNDS: AppLogBounds = {
    segmentBytes: 1024 * 1024,
    segments: 5,
    maxAgeMs: 30 * 86_400_000,
    entryBytes: 16 * 1024
};

export const RECENT_LOG_ENTRIES = 100;

const SEGMENT_PATTERN = /^(\d{8})\.jsonl$/;

function segmentsOf(dir: string): number[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((name) => {
        const match = SEGMENT_PATTERN.exec(name);
        return match ? [Number(match[1])] : [];
    }).sort((left, right) => left - right);
}

function segmentPath(dir: string, sequence: number): string {
    return join(dir, `${String(sequence).padStart(8, "0")}.jsonl`);
}

function line(entry: LogEntry, entryBytes: number): string {
    let text: string;
    try {
        text = JSON.stringify({ at: entry.at, level: entry.level, message: entry.message, data: entry.data });
    }
    catch {
        text = JSON.stringify({ at: entry.at, level: entry.level, message: entry.message, data: "[data that cannot be written as JSON]" });
    }
    if (Buffer.byteLength(text) > entryBytes) {
        text = JSON.stringify({ at: entry.at, level: entry.level, message: entry.message.slice(0, entryBytes / 4), data: `[${Buffer.byteLength(text)} bytes, longer than the ${entryBytes} kept per entry]` });
    }
    return `${text}\n`;
}

type OpenSegment = { fd: number; sequence: number; bytes: number };

/**
 * Each app's log entries on disk, under `<root>/<app id>/` in numbered segment files of JSON lines.
 * Writes go straight to the file, so an entry written just before a crash or a watchdog exit is there after the
 * restart. Size and age are bounded by `APP_LOG_BOUNDS`.
 */
export class AppLogStore {
    private readonly open = new Map<string, OpenSegment>();

    constructor(readonly root: string, private readonly bounds: AppLogBounds = APP_LOG_BOUNDS, private readonly now: () => number = Date.now) {}

    append(appId: string, entry: LogEntry): void {
        const text = line(entry, this.bounds.entryBytes);
        let segment = this.open.get(appId) ?? this.openLatest(appId);
        if (segment.bytes > 0 && segment.bytes + Buffer.byteLength(text) > this.bounds.segmentBytes) {
            closeSync(segment.fd);
            segment = this.openSegment(appId, segment.sequence + 1);
            this.prune(appId);
        }
        segment.bytes += writeSync(segment.fd, text);
    }

    private openLatest(appId: string): OpenSegment {
        const dir = join(this.root, appId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        this.prune(appId);
        const latest = segmentsOf(dir).at(-1);
        return this.openSegment(appId, latest ?? 1);
    }

    private openSegment(appId: string, sequence: number): OpenSegment {
        const fd = openSync(segmentPath(join(this.root, appId), sequence), "a", 0o600);
        const segment = { fd, sequence, bytes: fstatSync(fd).size };
        this.open.set(appId, segment);
        return segment;
    }

    private prune(appId: string): void {
        const dir = join(this.root, appId);
        const sequences = segmentsOf(dir);
        const current = this.open.get(appId)?.sequence;
        const cutoff = this.now() - this.bounds.maxAgeMs;
        sequences.forEach((sequence, index) => {
            if (sequence === current) return;
            const path = segmentPath(dir, sequence);
            if (index < sequences.length - this.bounds.segments || statSync(path).mtimeMs < cutoff) {
                unlinkSync(path);
            }
        });
    }

    /** Stops writing to `appId`'s log, for an app whose data is being removed. */
    release(appId: string): void {
        const segment = this.open.get(appId);
        if (segment) {
            closeSync(segment.fd);
            this.open.delete(appId);
        }
    }

    close(): void {
        for (const appId of [...this.open.keys()]) this.release(appId);
    }
}

/**
 * The newest `limit` log entries of an app, oldest first, read from disk. Works for an app in any state, and
 * while the server runs: this is how the inspection route, `nook logs` and the console read an app's logs.
 */
export function recentAppLogs(root: string, appId: string, options: { limit?: number; now?: number; maxAgeMs?: number } = {}): LogEntry[] {
    const limit = options.limit ?? RECENT_LOG_ENTRIES;
    const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? APP_LOG_BOUNDS.maxAgeMs);
    const dir = join(root, appId);
    const found: LogEntry[] = [];
    for (const sequence of segmentsOf(dir).reverse()) {
        let text: string;
        try {
            text = readFileSync(segmentPath(dir, sequence), "utf8");
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
        }
        const lines = text.split("\n");
        for (let index = lines.length - 1; index >= 0 && found.length < limit; index -= 1) {
            let entry: LogEntry;
            try {
                entry = JSON.parse(lines[index]) as LogEntry;
            }
            catch {
                // An empty line, or the tail of a write a power cut interrupted.
                continue;
            }
            if (Date.parse(entry.at) >= cutoff) found.push(entry);
        }
        if (found.length >= limit) break;
    }
    return found.reverse();
}
