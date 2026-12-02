// Registers the app's tagged queries, mutations, and actions as WebMCP tools,
// so a browser agent can call them in the user's tab. The build puts the tool
// list in `globalThis.__NOOK_TOOLS__` (see cli/build.ts). Browsers without
// WebMCP skip this. Tools run through the same session and transport as the
// app's own UI, so the server applies the same auth and handler checks.
import { ensureAuthInitialized } from "./auth.js";
import { addAuthListener, canAccessApp, getAuth, removeAuthListener } from "./internal.js";
import { addQueryListener, hasQueryValue, querySubscriptionTuple, removeQueryListener, request, runMutation, type QueryMetadata } from "./transport.js";
function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function inputSchema(args: Record<string, ToolArgIr> = {}) {
    const properties = Object.fromEntries(Object.entries(args).map(([name, arg]) => [
        name,
        arg.kind === "id"
            ? { type: "string", description: `ID of a row in the ${arg.table ?? "app"} table.` }
            : { type: arg.kind }
    ]));
    const required = Object.entries(args).filter(([, arg]) => !arg.optional).map(([name]) => name);
    return { type: "object", properties, required, additionalProperties: false };
}
function argMatches(arg: ToolArgIr, value: unknown): boolean {
    if (arg.kind === "number")
        return typeof value === "number" && Number.isFinite(value);
    if (arg.kind === "boolean")
        return typeof value === "boolean";
    return typeof value === "string";
}
import type { ToolArgIr, ToolIr } from "../_core/index.js";
/** The parts of the WebMCP `ModelContext` interface this module uses. */
export type ModelContextLike = {
    registerTool(tool: {
        name: string;
        description: string;
        inputSchema: object;
        annotations?: {
            readOnlyHint?: boolean;
        };
        execute(input: unknown, options?: {
            signal?: AbortSignal;
        }): Promise<unknown>;
    }, options?: {
        signal?: AbortSignal;
    }): unknown;
};
/**
 * Checks agent input against the tool's args and returns the handler's
 * arguments after `ctx`: none for a tool without args, else one object.
 */
export function toolCallArgs(name: string, tool: ToolIr, input: unknown): unknown[] {
    const value = input ?? {};
    if (!isRecord(value)) {
        throw new Error(`Tool ${name} takes a JSON object as input.`);
    }
    const args = tool.args ?? {};
    for (const key of Object.keys(value)) {
        if (!Object.hasOwn(args, key)) {
            const known = Object.keys(args);
            throw new Error(`Tool ${name} has no input ${key}. ${known.length > 0 ? `Inputs: ${known.join(", ")}.` : "It takes no input."}`);
        }
    }
    const clean: [string, unknown][] = [];
    for (const [key, arg] of Object.entries(args)) {
        const given = Object.hasOwn(value, key) ? value[key] : undefined;
        if (given === undefined) {
            if (!arg.optional)
                throw new Error(`Tool ${name} needs input ${key} (${arg.kind === "id" ? "string" : arg.kind}).`);
            continue;
        }
        if (!argMatches(arg, given)) {
            throw new Error(`Tool ${name} input ${key} must be a ${arg.kind === "id" ? "string" : arg.kind}.`);
        }
        clean.push([key, given]);
    }
    return tool.args ? [Object.fromEntries(clean)] : [];
}
function accessError() {
    return new Error(getAuth().error ?? "Sign in to this app before using its tools.");
}
// Reads a query's current result once. A query already on screen answers from
// its cached value. Otherwise this subscribes until the first result arrives,
// or until the page loses access, which closes the connection.
function readQueryOnce(name: string, args: unknown[], signal: AbortSignal | undefined): Promise<unknown> {
    const subscription = querySubscriptionTuple(name, args);
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (settle: () => void) => {
            if (settled)
                return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            removeAuthListener(onAuth);
            // The listener can run inside addQueryListener, before it returns.
            queueMicrotask(() => removeQueryListener(subscription.subscriptionId, listener));
            settle();
        };
        const listener = (value: unknown, metadata?: QueryMetadata) => {
            if (metadata?.error)
                finish(() => reject(metadata.error));
            else if (hasQueryValue(subscription.subscriptionId))
                finish(() => resolve(value));
        };
        const onAbort = () => finish(() => reject(signal?.reason ?? new Error(`Tool ${name} was canceled.`)));
        const onAuth = () => {
            if (!getAuth().isLoading && !canAccessApp())
                finish(() => reject(accessError()));
        };
        if (signal?.aborted) {
            reject(signal.reason ?? new Error(`Tool ${name} was canceled.`));
            return;
        }
        signal?.addEventListener("abort", onAbort);
        addAuthListener(onAuth);
        addQueryListener(subscription, listener);
    });
}
async function runTool(name: string, tool: ToolIr, input: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const args = toolCallArgs(name, tool, input);
    await ensureAuthInitialized();
    signal?.throwIfAborted();
    if (!canAccessApp()) {
        throw accessError();
    }
    if (tool.kind === "query")
        return readQueryOnce(name, args, signal);
    if (tool.kind === "mutation")
        return runMutation(name, args);
    return request("action.run", { name, args });
}
/** Registers each tool with the page's model context. Returns the names it registered. */
export function registerTools(tools: Record<string, ToolIr>, modelContext: ModelContextLike): string[] {
    const registered: string[] = [];
    for (const [name, tool] of Object.entries(tools)) {
        try {
            const result = modelContext.registerTool({
                name,
                description: tool.description,
                inputSchema: inputSchema(tool.args),
                ...(tool.kind === "query" ? { annotations: { readOnlyHint: true } } : {}),
                execute: (input, options) => runTool(name, tool, input, options?.signal)
            });
            // Current browsers return a promise. Report a failed registration, but do not break the page.
            if (result instanceof Promise) {
                result.catch((error) => console.warn(`Nook could not register WebMCP tool ${name}.`, error));
            }
            registered.push(name);
        }
        catch (error) {
            console.warn(`Nook could not register WebMCP tool ${name}.`, error);
        }
    }
    return registered;
}
type PageModelContext = {
    modelContext?: Partial<ModelContextLike>;
};
// The spec moved `modelContext` from navigator to document in Chrome 150.
function pageModelContext() {
    const fromDocument = typeof document === "undefined" ? undefined : (document as Document & PageModelContext).modelContext;
    const fromNavigator = typeof navigator === "undefined" ? undefined : (navigator as Navigator & PageModelContext).modelContext;
    const modelContext = fromDocument ?? fromNavigator;
    return typeof modelContext?.registerTool === "function" ? modelContext as ModelContextLike : undefined;
}
// The build only sets this from serializeTools output.
const tools = (globalThis as typeof globalThis & { __NOOK_TOOLS__?: Record<string, ToolIr> }).__NOOK_TOOLS__;
const modelContext = isRecord(tools) ? pageModelContext() : undefined;
if (isRecord(tools) && modelContext) {
    registerTools(tools, modelContext);
}
