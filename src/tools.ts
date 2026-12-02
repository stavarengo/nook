// Browser agent tools (WebMCP). A query, mutation, or action becomes a tool
// when its constructor gets a second `{ tool: { description, args } }`
// argument. `defineTool` checks the option and records it on the handler.
// The build reads it back with `serializeTools`, puts the result in the deploy
// artifact for `nook inspect`, and ships it in client.js, where
// `client/webmcp.ts` registers each tool with the browser.
const TOOL_KEY = "__nookTool";
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const TOOL_ARG_KINDS = new Set(["boolean", "id", "number", "string"]);
function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function serializeToolArg(name: string, field: unknown, where: string): ToolArgIr {
    if (!isRecord(field) || typeof field.kind !== "string") {
        throw new Error(`${where} tool arg ${name} is not a field. Use string(), number(), boolean(), or id("table") from "nook/server".`);
    }
    if (field.kind === "userId") {
        throw new Error(`${where} tool arg ${name} uses userId(). Read the caller from ctx.auth instead of taking a user ID as input.`);
    }
    if (!TOOL_ARG_KINDS.has(field.kind)) {
        throw new Error(`${where} tool arg ${name} has unsupported kind ${field.kind}. Use string(), number(), boolean(), or id("table").`);
    }
    if (field.defaultValue !== undefined) {
        throw new Error(`${where} tool arg ${name} has a .default(). Tool args cannot have defaults. Use .optional() and handle the missing value in the handler.`);
    }
    return {
        kind: field.kind as ToolArgIr["kind"],
        ...(field.optionalValue === true ? { optional: true } : {}),
        ...(field.kind === "id" && typeof field.refTable === "string" ? { table: field.refTable } : {})
    };
}
import type { ToolArgIr, ToolIr } from "./_core/index.js";
import type { AnyField, TableColumns } from "./database/schema.js";
/** Tool arguments: database field builders without `.default()`. */
export type ToolArgs = Record<string, AnyField & {
    readonly __hasDefault?: false;
}>;
/** The object a tool handler receives, typed from its `args`. */
export type ToolInput<TArgs extends ToolArgs> = TableColumns<{
    fields: TArgs;
}>;
export type ToolOptions<TArgs extends ToolArgs | undefined = ToolArgs | undefined> = {
    /** What the tool does and when an agent should call it. Browser agents read this. */
    description: string;
    /** The tool's input fields. Omit it when the tool takes no input. */
    args?: TArgs;
};
export type HandlerOptions<TArgs extends ToolArgs | undefined = ToolArgs | undefined> = {
    /** Expose this handler to browser agents as a WebMCP tool. */
    tool: ToolOptions<TArgs>;
};
/**
 * Checks a handler's `{ tool }` option and records it on the handler. Returns
 * the same handler, so the runtime and the static analyzers see no change.
 */
export function defineTool<THandler extends (...args: never[]) => unknown>(handler: THandler, kind: "action" | "mutation" | "query", options: unknown): THandler {
    if (options === undefined) {
        return handler;
    }
    const where = `${kind}()`;
    if (typeof handler !== "function") {
        throw new Error(`${where} needs a handler function as its first argument.`);
    }
    if (!isRecord(options) || !isRecord(options.tool)) {
        throw new Error(`${where} options must look like { tool: { description: "...", args: { ... } } }.`);
    }
    for (const key of Object.keys(options)) {
        if (key !== "tool") {
            throw new Error(`Unknown ${where} option: ${key}. Supported options: tool.`);
        }
    }
    const { tool } = options as { tool: Record<string, unknown> };
    for (const key of Object.keys(tool)) {
        if (key !== "description" && key !== "args") {
            throw new Error(`Unknown ${where} tool option: ${key}. Supported options: description, args.`);
        }
    }
    if (typeof tool.description !== "string" || !tool.description.trim()) {
        throw new Error(`${where} tool.description must be a non-empty string that tells an agent what the tool does.`);
    }
    let args;
    if (tool.args !== undefined) {
        if (!isRecord(tool.args)) {
            throw new Error(`${where} tool.args must be an object of fields, for example { text: string() }.`);
        }
        args = Object.fromEntries(Object.entries(tool.args).map(([name, field]) => [name, serializeToolArg(name, field, where)]));
    }
    const declaration = { description: tool.description.trim(), ...(args ? { args } : {}) };
    Object.defineProperty(handler, TOOL_KEY, { configurable: true, enumerable: false, value: declaration, writable: false });
    return handler;
}
const handlerMaps: [string, ToolIr["kind"]][] = [
    ["queries", "query"],
    ["mutations", "mutation"],
    ["actions", "action"]
];
/**
 * The tools an app declares, keyed by handler name. Throws when a name is
 * not a valid tool name or two handler kinds share a tool name.
 */
export function serializeTools(app: object): Record<string, ToolIr> {
    const tools = new Map<string, ToolIr>();
    for (const [mapName, kind] of handlerMaps) {
        const handlers = (app as Record<string, unknown>)[mapName];
        for (const [name, handler] of Object.entries(isRecord(handlers) ? handlers : {})) {
            const declaration = typeof handler === "function" ? Object.getOwnPropertyDescriptor(handler, TOOL_KEY)?.value : undefined;
            if (!isRecord(declaration)) {
                continue;
            }
            if (!TOOL_NAME_PATTERN.test(name)) {
                throw new Error(`Tool ${mapName}.${name} has an invalid name. Tool names use 1 to 128 letters, numbers, underscores, dots, or dashes.`);
            }
            const existing = tools.get(name);
            if (existing) {
                throw new Error(`Two handlers use the tool name ${name}: the ${existing.kind} and the ${kind}. Rename one of them.`);
            }
            tools.set(name, { kind, ...declaration } as ToolIr);
        }
    }
    return Object.fromEntries(tools);
}
