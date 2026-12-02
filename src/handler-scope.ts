import { AsyncLocalStorage } from "node:async_hooks";

/** Which app's code is running, and which of its handlers. */
export type RunningHandler = { appId: string; handler: string };

const scope = new AsyncLocalStorage<RunningHandler>();

/**
 * Runs `fn` as the handler `handler` of app `appId`. The label follows the work across every `await` inside it,
 * so a handler stuck in a loop after its first await is still named.
 */
export function withinHandler<T>(appId: string, handler: string, fn: () => T): T {
    return scope.run({ appId, handler }, fn);
}

/** The handler whose code is running right now, if any. */
export function currentHandler(): RunningHandler | undefined {
    return scope.getStore();
}
