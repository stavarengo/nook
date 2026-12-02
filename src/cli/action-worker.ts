import { pathToFileURL } from "node:url";
import { errorMessage } from "../_core/index.js";
import type { DatabaseExecutor, DatabaseOperation } from "../database/query.js";
type RunMessage = {
    args: unknown[];
    auth: unknown;
    env: Record<string, string>;
    name: string;
    serverOut: string;
    type: "local-action.run";
};
type LocalActionHandler = (ctx: {
    auth: unknown;
    db: unknown;
    env: Record<string, string>;
    log: Record<"error" | "info" | "warn", (text: string, data?: unknown) => void>;
}, ...args: unknown[]) => unknown;
type LocalActionBundle = {
    actions?: Record<string, unknown>;
    __nookCreateAuth?: unknown;
    __nookCreateDb?: unknown;
};
let nextDatabaseId = 1;
const pendingDatabase = new Map<number, {
    reject: (error: unknown) => void;
    resolve: (value: unknown) => void;
}>();
const pendingOperations = new Set<Promise<unknown>>();
function send(message: Record<string, unknown>): void {
    if (!process.send) {
        throw new Error("Local action worker IPC is unavailable.");
    }
    process.send(message);
}
function executeDatabase(operation: DatabaseOperation): Promise<unknown> {
    const id = nextDatabaseId++;
    const request = new Promise<unknown>((resolve, reject) => {
        pendingDatabase.set(id, { reject, resolve });
        try {
            send({ id, operation, type: "local-action.database" });
        }
        catch (error) {
            pendingDatabase.delete(id);
            reject(error);
        }
    });
    pendingOperations.add(request);
    void request.then(() => pendingOperations.delete(request), () => pendingOperations.delete(request));
    return request;
}
async function run(message: RunMessage): Promise<void> {
    const module: { default: LocalActionBundle } = await import(`${pathToFileURL(message.serverOut).href}?action=${Date.now()}`);
    const app = module.default;
    const handler = app.actions && Object.hasOwn(app.actions, message.name)
        ? app.actions?.[message.name]
        : undefined;
    if (typeof handler !== "function") {
        throw new Error(`Unknown action: ${message.name}`);
    }
    if (typeof app.__nookCreateDb !== "function") {
        throw new Error("Local action bundle is missing its database runtime binding.");
    }
    const result = await (handler as LocalActionHandler)({
        auth: typeof app.__nookCreateAuth === "function" ? (app.__nookCreateAuth as (auth: unknown) => unknown)(message.auth) : message.auth,
        db: (app.__nookCreateDb as (executor: DatabaseExecutor, writable: boolean) => unknown)({ execute: executeDatabase }, false),
        env: message.env,
        log: {
            error: (text: string, data?: unknown) => send({ data, level: "error", text, type: "local-action.log" }),
            info: (text: string, data?: unknown) => send({ data, level: "info", text, type: "local-action.log" }),
            warn: (text: string, data?: unknown) => send({ data, level: "warn", text, type: "local-action.log" })
        }
    }, ...message.args);
    await Promise.allSettled([...pendingOperations]);
    send({ ok: true, result, type: "local-action.result" });
}
process.on("message", (message) => {
    if (!message || typeof message !== "object") {
        return;
    }
    const value = message as {
        error?: unknown;
        id?: unknown;
        ok?: unknown;
        result?: unknown;
        type?: unknown;
    };
    if (value.type === "local-action.database.result" && typeof value.id === "number") {
        const pending = pendingDatabase.get(value.id);
        if (!pending) {
            return;
        }
        pendingDatabase.delete(value.id);
        if (value.ok) {
            pending.resolve(value.result);
        }
        else {
            pending.reject(new Error(String(value.error ?? "Local action database operation failed.")));
        }
        return;
    }
    if (value.type === "local-action.run") {
        void run(value as RunMessage).catch((error: unknown) => {
            send({ error: errorMessage(error), ok: false, type: "local-action.result" });
        });
    }
});
