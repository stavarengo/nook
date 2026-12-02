import { writeSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { currentHandler } from "../handler-scope.js";
import { ConfigError } from "./config.js";

/**
 * How long the main thread may go without turning its event loop before the process is ended.
 * The longest legitimate stall measured is a deploy that drops a populated table: SQLite deletes it in one
 * synchronous call, 4.6 s for 200,000 rows of 2 KB, so about 12 to 23 s at the default row and byte limits.
 * A false alarm aborts that deploy and takes every app down for a restart, so the limit leaves the worst case
 * more than twice the room, and a stuck server still recovers in about a minute.
 */
export const DEFAULT_WATCHDOG_MS = 60_000;
export const WATCHDOG_EXIT_CODE = 70;
const REPORT_KEY = "nook.watchdog.report";

export type StuckReport = { stalledMs: number; app: string | null; appId: string | null; handler: string | null };

const stuckListeners = new Set<(report: StuckReport) => void>();

/** Runs `listener` on the stuck main thread just before the process ends. It must be synchronous. */
export function whenStuck(listener: (report: StuckReport) => void): () => void {
    stuckListeners.add(listener);
    return () => stuckListeners.delete(listener);
}

export function watchdogMs(env: NodeJS.ProcessEnv): number {
    const raw = env.NOOK_WATCHDOG_MS?.trim();
    if (!raw) {
        return DEFAULT_WATCHDOG_MS;
    }
    if (!/^\d+$/.test(raw) || Number(raw) < 1000) {
        throw new ConfigError("NOOK_WATCHDOG_MS", `must be a whole number of milliseconds from 1000, got ${JSON.stringify(raw)}.`);
    }
    return Number(raw);
}

export type Watchdog = { stop(): Promise<void> };

/**
 * App code runs on the server's main thread, so a handler stuck in a loop stops every app and the control API,
 * and no timer on that thread can fire. A separate thread watches a heartbeat the main thread writes; when it stops
 * for `stallMs`, that thread pauses the main thread through the inspector, has it report the app and handler it was
 * running on standard error, and ends the process so the container restarts.
 */
export function startWatchdog(options: { stallMs: number; appName(appId: string): string | undefined }): Watchdog {
    const beat = new BigInt64Array(new SharedArrayBuffer(8));
    const touch = () => Atomics.store(beat, 0, BigInt(Date.now()));
    touch();
    const interval = setInterval(touch, Math.min(1000, Math.floor(options.stallMs / 4)));
    interval.unref();
    const report = (stalledMs: number): void => {
        const running = currentHandler();
        let app: string | null = null;
        try {
            app = running ? options.appName(running.appId) ?? null : null;
        }
        catch {
            // The report must go out even when the platform database cannot answer.
        }
        const stuck: StuckReport = { stalledMs, app, appId: running?.appId ?? null, handler: running?.handler ?? null };
        writeSync(2, `${JSON.stringify({ time: new Date().toISOString(), level: "error", msg: "watchdog: the server stopped answering; ending it so it restarts", ...stuck })}\n`);
        for (const listener of stuckListeners) {
            try {
                listener(stuck);
            }
            catch {
                // One failing listener must not keep the process from ending.
            }
        }
    };
    const globals = globalThis as Record<symbol, unknown>;
    globals[Symbol.for(REPORT_KEY)] = report;
    const worker = new Worker(new URL("./watchdog-thread.js", import.meta.url), {
        workerData: { beat: beat.buffer, stallMs: options.stallMs, exitCode: WATCHDOG_EXIT_CODE, reportKey: REPORT_KEY }
    });
    worker.unref();
    return {
        async stop() {
            clearInterval(interval);
            delete globals[Symbol.for(REPORT_KEY)];
            await worker.terminate();
        }
    };
}
