// Run an app's queries, mutations, actions, and endpoints against the local
// StateCell with the resolved auth and server env.
import { fork } from "node:child_process";
import { ACTION_ARGS_MAX_BYTES, ACTION_RESULT_MAX_BYTES, cloneJson, errorMessage, stableJsonByteLength } from "../../_core/index.js";
import { withinHandler } from "../../handler-scope.js";
import { createAuthContext } from "../../server.js";
import { normalizeEndpointResponse } from "./http-adapters.js";
import type { Auth } from "../../auth.js";
import type { DatabaseExecutor, DatabaseOperation, ReadDatabase, WriteDatabase } from "../../database/query.js";
import type { DatabaseAuthorization, LogBuffer, StateCell } from "../../runtime.js";
export function createContext<DB extends ReadDatabase | WriteDatabase>({ db, auth, logs, env }: {
    db: DB;
    auth: Auth;
    logs: LogBuffer;
    env: Record<string, string>;
}): {
    auth: import("../../server.js").AuthContext;
    db: DB;
    env: Record<string, string>;
    log: import("../../runtime.js").Logger;
} {
    return {
        auth: createAuthContext(auth),
        db,
        env,
        log: logs.createLogger()
    };
}
function assertAppAuth(app: AppAuthPolicy, auth: Auth): void {
    if (app.auth?.requireSignIn) {
        createAuthContext(auth).requireSignedIn();
    }
}
function ownHandler(handlers: AppHandlerMap, name: string): LocalHandler | undefined {
    if (!handlers || !Object.prototype.hasOwnProperty.call(handlers, name)) {
        return undefined;
    }
    const handler = handlers[name];
    return typeof handler === "function" ? handler as LocalHandler : undefined;
}
type LocalHandler = (ctx: unknown, ...args: unknown[]) => unknown;
type AppHandlerMap = Record<string, (ctx: never, ...args: never[]) => unknown> | undefined;
type AppAuthPolicy = {
    auth?: {
        requireSignIn?: boolean;
    };
};
export async function runQuery({ app, stateCell, auth, logs, env, name, args = [], authorize }: {
    app: AppAuthPolicy & {
        queries?: AppHandlerMap;
    };
    stateCell: StateCell;
    auth: Auth;
    logs: LogBuffer;
    env: Record<string, string>;
    name: string;
    args?: unknown[];
    authorize?: DatabaseAuthorization;
}): Promise<unknown> {
    assertAppAuth(app, auth);
    const handler = ownHandler(app.queries, name);
    if (!handler) {
        throw new Error(`Unknown query: ${name}`);
    }
    return stateCell.read((db) => withinHandler(stateCell.appId, `query ${name}`, () => handler(createContext({ db, auth, logs, env }), ...args)), name, authorize);
}
export async function runMutation({ app, stateCell, auth, logs, env, name, args, authorize }: {
    app: AppAuthPolicy & {
        mutations?: AppHandlerMap;
    };
    stateCell: StateCell;
    auth: Auth;
    logs: LogBuffer;
    env: Record<string, string>;
    name: string;
    args: unknown[];
    authorize?: DatabaseAuthorization;
}): Promise<{
    result: unknown;
    changedTables: string[];
}> {
    assertAppAuth(app, auth);
    const handler = ownHandler(app.mutations, name);
    if (!handler) {
        throw new Error(`Unknown mutation: ${name}`);
    }
    return stateCell.transaction(async (db) => await withinHandler(stateCell.appId, `mutation ${name}`, () => handler(createContext({ db, auth, logs, env }), ...args)), authorize);
}
export async function runAction({ app, stateCell, auth, logs, env, name, args, signal, serverOut, authorize, workerEnv }: {
    app: AppAuthPolicy & {
        actions?: AppHandlerMap;
    };
    stateCell: StateCell;
    auth: Auth;
    logs: LogBuffer;
    env: Record<string, string>;
    name: string;
    args: unknown[];
    signal?: AbortSignal;
    serverOut?: string;
    authorize?: DatabaseAuthorization;
    /** The environment the action worker starts with. Omit to inherit this process's. */
    workerEnv?: NodeJS.ProcessEnv;
}): Promise<{} | null> {
    assertAppAuth(app, auth);
    if (stableJsonByteLength(args) > ACTION_ARGS_MAX_BYTES) {
        throw new Error(`Action arguments exceed ${ACTION_ARGS_MAX_BYTES} bytes.`);
    }
    const handler = ownHandler(app.actions, name);
    if (!handler) {
        throw new Error(`Unknown action: ${name}`);
    }
    signal?.throwIfAborted();
    const result = serverOut
        ? await stateCell.read((_db, executor) => runLocalActionWorker({ args, auth, env, executor, logs, name, serverOut, signal, workerEnv }), name, authorize)
        : await stateCell.read((db) => withinHandler(stateCell.appId, `action ${name}`, () => handler(createContext({ db, auth, logs, env }), ...args)), name, authorize);
    signal?.throwIfAborted();
    const jsonResult = cloneJson(result ?? null);
    if (stableJsonByteLength(jsonResult) > ACTION_RESULT_MAX_BYTES) {
        throw new Error(`Action result exceeds ${ACTION_RESULT_MAX_BYTES} bytes.`);
    }
    return jsonResult;
}
// Every field a worker message may carry. Values come over IPC, so each is checked where it is read.
type ActionWorkerMessage = {
    data?: unknown;
    error?: unknown;
    id?: unknown;
    level?: unknown;
    ok?: unknown;
    operation?: unknown;
    result?: unknown;
    text?: unknown;
    type?: unknown;
};
function runLocalActionWorker({ args, auth, env, executor, logs, name, serverOut, signal, workerEnv }: {
    args: unknown[];
    auth: Auth;
    env: Record<string, string>;
    executor: DatabaseExecutor;
    logs: LogBuffer;
    name: string;
    serverOut: string;
    signal?: AbortSignal;
    workerEnv?: NodeJS.ProcessEnv;
}): Promise<unknown> {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const child = fork(new URL("../action-worker.js", import.meta.url), [], {
            env: workerEnv,
            serialization: "json",
            stdio: ["ignore", "ignore", "ignore", "ipc"]
        });
        let settled = false;
        const finish = (outcome: { error?: unknown; result?: unknown }) => {
            if (settled) {
                return;
            }
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            child.removeAllListeners("message");
            child.removeListener("error", onError);
            child.removeListener("exit", onExit);
            const settle = () => outcome.error ? reject(outcome.error) : resolve(outcome.result);
            if (child.exitCode !== null || child.signalCode !== null) {
                settle();
                return;
            }
            child.once("exit", settle);
            child.kill("SIGKILL");
        };
        const onAbort = () => finish({
            error: signal?.reason instanceof Error ? signal.reason : new Error("Action cancelled.")
        });
        const onError = (error: Error) => finish({ error });
        const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => finish({
            error: new Error(`Local action worker exited before returning a result. code=${code ?? "null"} signal=${exitSignal ?? "null"}`)
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", onError);
        child.on("exit", onExit);
        if (signal?.aborted) {
            onAbort();
            return;
        }
        child.on("message", (raw) => {
            if (!raw || typeof raw !== "object") {
                return;
            }
            const message = raw as ActionWorkerMessage;
            if (message.type === "local-action.database" && typeof message.id === "number") {
                const reply = (response: Record<string, unknown>) => {
                    if (settled || !child.connected) {
                        return;
                    }
                    try {
                        child.send(response, () => undefined);
                    }
                    catch {
                        // The action may have been cancelled between the connection check and send.
                    }
                };
                void executor.execute(message.operation as DatabaseOperation).then((result) => reply({ id: message.id, ok: true, result, type: "local-action.database.result" }), (error: unknown) => reply({
                    error: errorMessage(error),
                    id: message.id,
                    ok: false,
                    type: "local-action.database.result"
                }));
            }
            else if (message.type === "local-action.log") {
                const level = message.level === "error" ? "error" : message.level === "warn" ? "warn" : "info";
                logs.append(level, String(message.text ?? ""), message.data);
            }
            else if (message.type === "local-action.result") {
                finish(message.ok ? { result: message.result } : { error: new Error(String(message.error ?? "Action failed.")) });
            }
        });
        child.send({ args, auth, env, name, serverOut, type: "local-action.run" }, (error) => {
            if (error) {
                finish({ error });
            }
        });
    });
}
export async function runEndpoint({ app = {}, stateCell, auth, logs, env, endpoint, request, authorize }: {
    app?: AppAuthPolicy;
    stateCell: StateCell;
    auth: Auth;
    logs: LogBuffer;
    env: Record<string, string>;
    endpoint: {
        handler: unknown;
        name: string;
        readOnly?: boolean;
    };
    request: unknown;
    authorize?: DatabaseAuthorization;
}): Promise<{
    result: {
        body: Buffer<ArrayBufferLike>;
        headers: Record<string, string>;
        status: number;
    };
    changedTables: string[];
}> {
    assertAppAuth(app, auth);
    if (typeof endpoint.handler !== "function") {
        throw new Error(`Unknown endpoint: ${endpoint.name}`);
    }
    const run = async (db: ReadDatabase | WriteDatabase) => {
        const result = await withinHandler(stateCell.appId, `endpoint ${endpoint.name}`, () => (endpoint.handler as LocalHandler)(createContext({ db, auth, logs, env }), request));
        return normalizeEndpointResponse(result);
    };
    if (endpoint.readOnly) {
        return { changedTables: [], result: await stateCell.read(run, endpoint.name, authorize) };
    }
    return stateCell.transaction(run, authorize);
}
