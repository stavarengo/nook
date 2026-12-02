import { writeSync } from "node:fs";
import { Session } from "node:inspector";
import { workerData } from "node:worker_threads";

const { beat: buffer, stallMs, exitCode, reportKey } = workerData as { beat: SharedArrayBuffer; stallMs: number; exitCode: number; reportKey: string };
const beat = new BigInt64Array(buffer);
// A main thread blocked inside native code, such as a long SQLite call, pauses only when it returns to JavaScript.
const PAUSE_GRACE_MS = 5000;

function endProcess(stalledMs: number): void {
    setTimeout(() => {
        writeSync(2, `${JSON.stringify({ time: new Date().toISOString(), level: "error", msg: "watchdog: the server stopped answering and could not be paused; ending it so it restarts", stalledMs: stalledMs + PAUSE_GRACE_MS, app: null, appId: null, handler: null })}\n`);
        process.kill(process.pid, "SIGKILL");
    }, PAUSE_GRACE_MS);
    const session = new Session();
    session.connectToMainThread();
    session.on("Debugger.paused", ({ params }) => {
        const callFrameId = params.callFrames[0]?.callFrameId;
        // Both run on the paused main thread: first the report, in the async context of the stuck handler, then the exit.
        session.post("Debugger.evaluateOnCallFrame", { callFrameId, expression: `globalThis[Symbol.for(${JSON.stringify(reportKey)})]?.(${stalledMs})` }, () => {
            session.post("Debugger.evaluateOnCallFrame", { callFrameId, expression: `process.reallyExit(${exitCode})` });
        });
    });
    session.post("Debugger.enable", () => session.post("Debugger.pause"));
}

const timer = setInterval(() => {
    const stalledMs = Date.now() - Number(Atomics.load(beat, 0));
    if (stalledMs >= stallMs) {
        clearInterval(timer);
        endProcess(stalledMs);
    }
}, Math.min(1000, Math.floor(stallMs / 4)));
