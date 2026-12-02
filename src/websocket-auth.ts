import { WEBSOCKET_AUTH_MAX_BYTES, WEBSOCKET_AUTH_TIMEOUT_MS } from "./_core/index.js";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
/** Admit one identity frame. No application frames run while verification is pending. */
export function authenticateWebSocket<T>(ws: WebSocket, req: IncomingMessage, verify: () => Promise<T>, accept: (value: T) => void): Promise<void> {
    return new Promise((resolve) => {
        let finished = false;
        let verifying = false;
        const cleanup = () => {
            finished = true;
            clearTimeout(timer);
            ws.off("message", message);
            if (!verifying)
                resolve();
        };
        const stop = () => {
            if (finished)
                return;
            cleanup();
            // Terminate also bounds peers that never answer a close frame.
            ws.terminate();
        };
        const message = (raw: WebSocket.RawData, binary: boolean) => {
            if (verifying || binary)
                return stop();
            const bytes = Array.isArray(raw) ? raw.reduce((sum, part) => sum + part.length, 0) : raw.byteLength;
            if (bytes > WEBSOCKET_AUTH_MAX_BYTES)
                return stop();
            let frame: unknown;
            try {
                frame = JSON.parse(String(raw));
            }
            catch {
                return stop();
            }
            if (!frame || typeof frame !== "object" || !("op" in frame) || frame.op !== "auth.connect" ||
                !("token" in frame) || typeof frame.token !== "string" || !frame.token || /\s|,/.test(frame.token) ||
                req.headers.authorization !== undefined || req.headers["x-nook-token"] !== undefined)
                return stop();
            verifying = true;
            // Keep the credential in memory for the existing per-operation revocation check.
            req.headers["x-nook-token"] = frame.token;
            void verify().then((value) => {
                if (finished || ws.readyState !== ws.OPEN)
                    return;
                try {
                    accept(value);
                }
                catch {
                    ws.terminate();
                }
                finally {
                    cleanup();
                }
            }).catch(stop).finally(() => { verifying = false; resolve(); });
        };
        const timer = setTimeout(stop, WEBSOCKET_AUTH_TIMEOUT_MS);
        timer.unref();
        ws.on("message", message);
        // Receiver errors can arrive after terminate(), including another frame in the same read.
        ws.on("error", stop);
        ws.once("close", () => {
            stop();
            ws.off("error", stop);
        });
    });
}
