import assert from "node:assert/strict";
import { test } from "node:test";
import { action, boolean, id, mutation, number, query, string, userId } from "../../dist/server.js";
import { defineTool, serializeTools } from "../../dist/tools.js";

const handler = () => async () => null;
const fails = (options: unknown, message: string, kind: "action" | "mutation" | "query" = "query") => {
    assert.throws(() => defineTool(handler(), kind, options), (error: unknown) => error instanceof Error && error.message === message);
};

test("defineTool without options returns the handler untouched", () => {
    const fn = handler();
    assert.equal(defineTool(fn, "query", undefined), fn);
    assert.deepEqual(serializeTools({ queries: { fn } }), {});
});

test("defineTool records a trimmed declaration without changing the handler", () => {
    const fn = handler();
    const returned = defineTool(fn, "mutation", {
        tool: {
            description: "  Add a todo.  ",
            args: { text: string(), done: boolean().optional(), count: number(), list: id("lists"), parent: id("todos").optional() }
        }
    });
    assert.equal(returned, fn);
    assert.deepEqual(Object.keys(fn), []);
    assert.deepEqual(serializeTools({ mutations: { add: fn } }), {
        add: {
            kind: "mutation",
            description: "Add a todo.",
            args: {
                text: { kind: "string" },
                done: { kind: "boolean", optional: true },
                count: { kind: "number" },
                list: { kind: "id", table: "lists" },
                parent: { kind: "id", optional: true, table: "todos" }
            }
        }
    });
});

test("a tool without args has no args key", () => {
    const fn = defineTool(handler(), "action", { tool: { description: "Ping." } });
    assert.deepEqual(serializeTools({ actions: { ping: fn } }), { ping: { kind: "action", description: "Ping." } });
});

test("defineTool rejects malformed options with clear error messages", () => {
    assert.throws(() => defineTool("nope" as unknown as () => void, "query", {}), { message: "query() needs a handler function as its first argument." });
    for (const options of [null, [], "tool", {}, { tool: [] }, { tool: null }]) {
        fails(options, 'query() options must look like { tool: { description: "...", args: { ... } } }.');
    }
    fails({ tool: { description: "x" }, extra: 1 }, "Unknown action() option: extra. Supported options: tool.", "action");
    fails({ tool: { description: "x", name: "y" } }, "Unknown query() tool option: name. Supported options: description, args.");
    for (const description of [undefined, "", "   ", 5]) {
        fails({ tool: { description } }, "query() tool.description must be a non-empty string that tells an agent what the tool does.");
    }
    for (const args of [null, [], "text"]) {
        fails({ tool: { description: "x", args } }, "query() tool.args must be an object of fields, for example { text: string() }.", "query");
    }
});

test("defineTool rejects tool args that are not plain tool fields", () => {
    fails({ tool: { description: "x", args: { text: 5 } } }, 'mutation() tool arg text is not a field. Use string(), number(), boolean(), or id("table") from "nook/server".', "mutation");
    fails({ tool: { description: "x", args: { text: { kind: 1 } } } }, 'query() tool arg text is not a field. Use string(), number(), boolean(), or id("table") from "nook/server".');
    fails({ tool: { description: "x", args: { owner: userId() } } }, "query() tool arg owner uses userId(). Read the caller from ctx.auth instead of taking a user ID as input.");
    fails({ tool: { description: "x", args: { blob: { kind: "json" } } } }, 'query() tool arg blob has unsupported kind json. Use string(), number(), boolean(), or id("table").');
    fails({ tool: { description: "x", args: { n: number().default(1) } } }, "query() tool arg n has a .default(). Tool args cannot have defaults. Use .optional() and handle the missing value in the handler.");
});

test("serializeTools keys tools by handler name across queries, mutations and actions", () => {
    const app = {
        queries: { list: defineTool(handler(), "query", { tool: { description: "List." } }), plain: handler() },
        mutations: { add: defineTool(handler(), "mutation", { tool: { description: "Add." } }) },
        actions: "not a record",
        endpoints: { other: defineTool(handler(), "query", { tool: { description: "Ignored map." } }) }
    };
    const tools = serializeTools(app);
    assert.deepEqual(Object.keys(tools), ["list", "add"]);
    assert.deepEqual(tools.list, { kind: "query", description: "List." });
    assert.deepEqual(serializeTools({}), {});
});

test("serializeTools rejects invalid and duplicate tool names", () => {
    const tool = (kind: "action" | "mutation" | "query") => defineTool(handler(), kind, { tool: { description: "T." } });
    assert.throws(() => serializeTools({ queries: { "bad name": tool("query") } }), {
        message: "Tool queries.bad name has an invalid name. Tool names use 1 to 128 letters, numbers, underscores, dots, or dashes."
    });
    assert.throws(() => serializeTools({ actions: { ["a".repeat(129)]: tool("action") } }), {
        message: `Tool actions.${"a".repeat(129)} has an invalid name. Tool names use 1 to 128 letters, numbers, underscores, dots, or dashes.`
    });
    const longest = "a.B_9-x".repeat(19).slice(0, 128);
    assert.deepEqual(Object.keys(serializeTools({ queries: { [longest]: tool("query") } })), [longest]);
    assert.throws(() => serializeTools({ queries: { list: tool("query") }, mutations: { list: tool("mutation") } }), {
        message: "Two handlers use the tool name list: the query and the mutation. Rename one of them."
    });
    assert.deepEqual(Object.keys(serializeTools({ queries: { "bad name": handler() } })), []);
});

test("nook/server records tool options on the handler", () => {
    const fn = handler();
    assert.equal(query(fn), fn);
    assert.equal(mutation(fn, { tool: { description: "M." } }), fn);
    assert.deepEqual(serializeTools({ mutations: { m: fn } }), { m: { kind: "mutation", description: "M." } });
    assert.throws(() => action(handler(), { tool: { description: "" } }), {
        message: "action() tool.description must be a non-empty string that tells an agent what the tool does."
    });
});
