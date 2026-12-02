// client-webmcp: tagged handlers become WebMCP tools that run as the tab's user.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeWebSocket, GUEST_AUTH, installBrowser, settle } from "./browser.ts";
import type { ModelContextLike } from "../../dist/client/webmcp.js";
import type { ToolIr } from "../../dist/_core/index.js";

type Registered = Parameters<ModelContextLike["registerTool"]>[0];
const TOOLS: Record<string, ToolIr> = {
    addTodo: { kind: "mutation", description: "Add a todo.", args: { title: { kind: "string" }, listId: { kind: "id", table: "lists", optional: true } } },
    todos: { kind: "query", description: "List todos." },
    sendDigest: { kind: "action", description: "Email a digest.", args: { dryRun: { kind: "boolean", optional: true }, limit: { kind: "number" } } }
};
const fromDocument: Registered[] = [];
const fromNavigator: Registered[] = [];
const page = installBrowser({
    url: "https://app.example/",
    auth: { session: { auth: GUEST_AUTH } },
    navigator: { modelContext: { registerTool: (tool: Registered) => { fromNavigator.push(tool); } } }
});
page.document.modelContext = { registerTool: (tool: Registered) => { fromDocument.push(tool); return Promise.resolve(); } };
(globalThis as { __NOOK_TOOLS__?: unknown }).__NOOK_TOOLS__ = TOOLS;
const warnings: unknown[][] = [];
console.warn = (...args: unknown[]) => { warnings.push(args); };
const { registerTools, toolCallArgs } = await import("../../dist/client/webmcp.js");
const { stopAuthAfterConnectionFailure } = await import("../../dist/client/auth.js");

const tool = (name: string) => {
    const found = fromDocument.find((candidate) => candidate.name === name);
    assert.ok(found, `tool ${name} was not registered`);
    return found;
};

test("registers every tagged handler with document.modelContext at load, ahead of navigator.modelContext", () => {
    assert.deepEqual(fromDocument.map((registered) => registered.name), ["addTodo", "todos", "sendDigest"]);
    assert.deepEqual(fromNavigator, []);
});

test("each tool carries its description and a closed JSON schema; only queries are read-only", () => {
    assert.deepEqual({ ...tool("addTodo"), execute: undefined }, {
        name: "addTodo",
        description: "Add a todo.",
        inputSchema: {
            type: "object",
            properties: { title: { type: "string" }, listId: { type: "string", description: "ID of a row in the lists table." } },
            required: ["title"],
            additionalProperties: false
        },
        execute: undefined
    });
    assert.deepEqual({ ...tool("todos"), execute: undefined }, {
        name: "todos",
        description: "List todos.",
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
        annotations: { readOnlyHint: true },
        execute: undefined
    });
    assert.deepEqual(tool("sendDigest").inputSchema, {
        type: "object",
        properties: { dryRun: { type: "boolean" }, limit: { type: "number" } },
        required: ["limit"],
        additionalProperties: false
    });
    assert.equal(tool("sendDigest").annotations, undefined);
});

test("agent input is checked against the tool's arguments", () => {
    const addTodo = TOOLS.addTodo;
    assert.deepEqual(toolCallArgs("addTodo", addTodo, { title: "Milk" }), [{ title: "Milk" }]);
    assert.deepEqual(toolCallArgs("addTodo", addTodo, { title: "Milk", listId: undefined }), [{ title: "Milk" }]);
    assert.deepEqual(toolCallArgs("todos", TOOLS.todos, undefined), []);
    assert.deepEqual(toolCallArgs("todos", TOOLS.todos, null), []);
    const refused: [string, unknown, string][] = [
        ["addTodo", ["Milk"], "Tool addTodo takes a JSON object as input."],
        ["addTodo", "Milk", "Tool addTodo takes a JSON object as input."],
        ["addTodo", { title: "Milk", color: "red" }, "Tool addTodo has no input color. Inputs: title, listId."],
        ["todos", { list: "home" }, "Tool todos has no input list. It takes no input."],
        ["addTodo", {}, "Tool addTodo needs input title (string)."],
        ["addTodo", { title: 7 }, "Tool addTodo input title must be a string."],
        ["addTodo", { title: "Milk", listId: 3 }, "Tool addTodo input listId must be a string."],
        ["sendDigest", { limit: "5" }, "Tool sendDigest input limit must be a number."],
        ["sendDigest", { limit: Number.POSITIVE_INFINITY }, "Tool sendDigest input limit must be a number."],
        ["sendDigest", { limit: 5, dryRun: "yes" }, "Tool sendDigest input dryRun must be a boolean."]
    ];
    for (const [name, input, message] of refused) {
        assert.throws(() => toolCallArgs(name, TOOLS[name], input), { message });
    }
});

test("a registration that throws is reported and skipped; one that rejects is reported", async () => {
    const names = registerTools(TOOLS, {
        registerTool: (registered) => {
            if (registered.name === "todos") throw new Error("duplicate");
            if (registered.name === "sendDigest") return Promise.reject(new Error("denied"));
            return undefined;
        }
    });
    assert.deepEqual(names, ["addTodo", "sendDigest"]);
    await settle();
    assert.deepEqual(warnings.map(([message]) => message), ["Nook could not register WebMCP tool todos.", "Nook could not register WebMCP tool sendDigest."]);
});

let socket: FakeWebSocket;
test("a mutation tool runs the mutation over the tab's own connection", async () => {
    const result = tool("addTodo").execute({ title: "Milk" });
    await settle();
    socket = FakeWebSocket.latest();
    socket.open();
    const frame = socket.sent.find((candidate) => candidate.op === "mutation.run");
    assert.deepEqual(frame, { id: frame?.id, op: "mutation.run", name: "addTodo", args: [{ title: "Milk" }] });
    socket.receive({ op: "mutation.result", id: frame?.id, ok: true, result: { id: "r1" } });
    assert.deepEqual(await result, { id: "r1" });
});

test("an action tool sends action.run with the checked input", async () => {
    const result = tool("sendDigest").execute({ limit: 5 });
    await settle();
    const frame = socket.sent.find((candidate) => candidate.op === "action.run");
    assert.deepEqual(frame, { id: frame?.id, op: "action.run", name: "sendDigest", args: [{ limit: 5 }] });
    socket.receive({ op: "action.result", id: frame?.id, ok: true, result: "sent" });
    assert.equal(await result, "sent");
});

test("a query tool answers with the query's first result, then unsubscribes", async () => {
    const result = tool("todos").execute(undefined);
    await settle();
    const frame = socket.sent.find((candidate) => candidate.op === "query.subscribe");
    assert.deepEqual(frame, { args: [], id: frame?.id, name: "todos", op: "query.subscribe", patches: true });
    socket.receive({ op: "query.result", subscriptionId: "todos:[]", name: "todos", ok: true, id: frame?.id, data: [{ id: "r1", title: "Milk" }] });
    assert.deepEqual(await result, [{ id: "r1", title: "Milk" }]);
    await settle();
    assert.deepEqual(socket.sent.at(-1), { op: "query.unsubscribe", subscriptionId: "todos:[]" });
});

test("a canceled query tool rejects with the abort reason and stops watching", async () => {
    const controller = new AbortController();
    const result = tool("todos").execute(undefined, { signal: controller.signal });
    await settle();
    controller.abort(new Error("Agent gave up."));
    await assert.rejects(result, { message: "Agent gave up." });
    await settle();
    assert.deepEqual(socket.sent.at(-1), { op: "query.unsubscribe", subscriptionId: "todos:[]" });
});

test("a tab without access to the app refuses tool calls with the session error", async () => {
    stopAuthAfterConnectionFailure("The app connection could not be opened. Retry to try again.");
    await assert.rejects(tool("addTodo").execute({ title: "Milk" }), { message: "The app connection could not be opened. Retry to try again." });
});
