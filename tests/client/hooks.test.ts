// Hooks and components of nook/client, rendered with preact into a fake DOM
// and fed by a scripted WebSocket.
import assert from "node:assert/strict";
import { test } from "node:test";
import { h, render, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { SIGN_IN, FakeWebSocket, GUEST_AUTH, installBrowser, settle, until } from "./browser.ts";
import { click, FakeElement, installDom } from "./dom.ts";

const page = installBrowser({ url: "https://app.example/", auth: { session: { auth: GUEST_AUTH }, authBaseUrl: SIGN_IN } });
const body = installDom(page.document);
const client = await import("../../dist/client.js");

type Item = { title: string };
let socket: FakeWebSocket;
const subscribed = (name: string) => {
    const frame = socket.sent.filter((candidate) => candidate.op === "query.subscribe" && candidate.name === name).at(-1);
    assert.ok(frame, `no subscription to ${name}`);
    return frame;
};
const result = (name: string, args: unknown[], data: unknown, invalidation = false) => {
    const frame = subscribed(name);
    const subscriptionId = `${name}:${JSON.stringify(args)}`;
    act(() => socket.receive(invalidation
        ? { op: "query.result", subscriptionId, name, invalidation: true, data }
        : { op: "query.result", subscriptionId, name, ok: true, id: frame.id, data }));
};
function mount(node: ComponentChildren): FakeElement {
    const root = new FakeElement("div");
    body.appendChild(root);
    act(() => render(node, root as unknown as Element));
    return root;
}
const titles = (items: Item[] | null | undefined) => (items === undefined ? "loading" : items === null ? "none" : items.map((item) => item.title).join(","));

function Todos() {
    return h("p", null, titles(client.useQuery<Item[], { list: string }>("todos", { list: "home" })));
}
const todos = mount(h(client.ErrorBoundary, null, h(Todos, null)));

test("useQuery returns undefined until the first result, then the server value", async () => {
    assert.equal(todos.textContent, "loading");
    await settle();
    socket = FakeWebSocket.latest();
    act(() => socket.open());
    assert.deepEqual(subscribed("todos").args, [{ list: "home" }]);
    result("todos", [{ list: "home" }], [{ title: "Milk" }]);
    assert.equal(todos.textContent, "Milk");
});

test("a query error is thrown to the ErrorBoundary; Retry renders the children again, which subscribe afresh", () => {
    const firstRequest = subscribed("todos").id;
    act(() => socket.receive({ op: "query.error", subscriptionId: 'todos:[{"list":"home"}]', name: "todos", error: "Missing index on todos." }));
    assert.equal(todos.find("h1").textContent, "The app query failed");
    assert.equal(todos.find("pre").textContent, "Missing index on todos.");
    // The fallback replaced the only component that watched the query.
    assert.deepEqual(socket.sent.at(-1), { op: "query.unsubscribe", subscriptionId: 'todos:[{"list":"home"}]' });
    const retry = todos.find("button");
    assert.equal(retry.textContent, "Retry");
    act(() => { click(retry); });
    assert.equal(todos.textContent, "loading");
    assert.notEqual(subscribed("todos").id, firstRequest);
    result("todos", [{ list: "home" }], [{ title: "Milk" }, { title: "Eggs" }]);
    assert.equal(todos.textContent, "Milk,Eggs");
});

test("a custom fallback gets the error and a retry function", async () => {
    function Broken(): never {
        throw new Error("Render failed.");
    }
    const root = mount(h(client.ErrorBoundary, { children: h(Broken, null), fallback: (error: Error) => h("p", null, `oops: ${error.message}`) }));
    assert.equal(root.textContent, "oops: Render failed.");
});

test("a cached null is a value, not loading", () => {
    function Latest() {
        return h("p", null, titles(client.useQuery<Item[] | null>("latest")));
    }
    const root = mount(h(Latest, null));
    assert.equal(root.textContent, "loading");
    assert.deepEqual(subscribed("latest").args, []);
    result("latest", [], null);
    assert.equal(root.textContent, "none");
    assert.equal(mount(h(Latest, null)).textContent, "none");
});

test("usePaginatedQuery subscribes once per cursor and joins the pages", () => {
    let feed: ReturnType<typeof client.usePaginatedQuery<Item>> | undefined;
    function Feed() {
        feed = client.usePaginatedQuery<Item>("feed", { tag: "news" }, { initialNumItems: 2 });
        return h("p", null, `${titles(feed.page)}|${feed.isDone}|${feed.continueCursor}`);
    }
    const root = mount(h(Feed, null));
    const first = [{ pagination: { cursor: null, numItems: 2 }, tag: "news" }];
    assert.deepEqual(subscribed("feed").args, first);
    assert.equal(root.textContent, "|false|null");
    result("feed", first, { page: [{ title: "A" }, { title: "B" }], isDone: false, continueCursor: "c2" });
    assert.equal(root.textContent, "A,B|false|c2");
    act(() => feed?.loadMore());
    const second = [{ pagination: { cursor: "c2", numItems: 2 }, tag: "news" }];
    assert.deepEqual(subscribed("feed").args, second);
    result("feed", second, { page: [{ title: "C" }], isDone: true, continueCursor: null });
    assert.equal(root.textContent, "A,B,C|true|null");
    // A changed first page starts over from it, and the later page stops.
    result("feed", first, { page: [{ title: "A2" }, { title: "B2" }], isDone: false, continueCursor: "c3" }, true);
    assert.equal(root.textContent, "A2,B2|false|c3");
    assert.deepEqual(socket.sent.at(-1), { op: "query.unsubscribe", subscriptionId: `feed:${JSON.stringify(second)}` });
});

test("useMutation and useAction send their calls and resolve with the result", async () => {
    let add: ((title: string) => Promise<unknown>) | undefined;
    let digest: ((limit: number) => Promise<unknown>) | undefined;
    function Controls() {
        add = client.useMutation<[string]>("addTodo");
        digest = client.useAction<[number]>("sendDigest");
        return null;
    }
    mount(h(Controls, null));
    const added = add?.("Bread");
    const mutation = socket.sent.at(-1);
    assert.deepEqual(mutation, { id: mutation?.id, op: "mutation.run", name: "addTodo", args: ["Bread"] });
    socket.receive({ op: "mutation.result", id: mutation?.id, ok: true, result: { id: "r9" } });
    assert.deepEqual(await added, { id: "r9" });
    const sent = digest?.(3);
    const action = socket.sent.at(-1);
    assert.deepEqual(action, { id: action?.id, op: "action.run", name: "sendDigest", args: [3] });
    socket.receive({ op: "action.result", id: action?.id, ok: true, result: "sent" });
    assert.equal(await sent, "sent");
});

test("useAuth shows the current identity and follows changes", () => {
    function Who() {
        const auth = client.useAuth();
        return h("p", null, `${auth.displayName}|${auth.userId}|${auth.isGuest}`);
    }
    const root = mount(h(Who, null));
    assert.equal(root.textContent, "Alice|guest:alice|true");
    act(() => socket.receive({ op: "auth.result", ok: true, auth: { ...GUEST_AUTH, displayName: "Alicia" } }));
    assert.equal(root.textContent, "Alicia|guest:alice|true");
});

test("SignIn renders a button that starts the sign-in service redirect", async () => {
    let cancel = true;
    const root = mount(h(client.SignIn, { className: "signin", onClick: (event: { defaultPrevented: boolean } & Partial<Event>) => { if (cancel) event.preventDefault?.(); } }));
    const button = root.find("button");
    assert.equal(button.textContent, "Sign in");
    assert.equal(button.getAttribute("type"), "button");
    click(button);
    cancel = false;
    click(button);
    await until(() => page.location.assigned.length > 0);
    await settle(10);
    // Only the second click, which the app did not cancel, started a redirect.
    assert.equal(page.location.assigned.length, 1);
    assert.ok(page.location.assigned[0].startsWith(`${SIGN_IN}/authorize?client_id=origin%3Ahttps%3A%2F%2Fapp.example&`));
});

test("createClient's useQuery sends a handler's positional arguments as they are", () => {
    const api = client.createClient();
    const useQuery = api.useQuery as unknown as (name: string, ...args: unknown[]) => unknown;
    function Pair() {
        return h("p", null, String(useQuery("pair", 1, "two")));
    }
    const root = mount(h(Pair, null));
    assert.deepEqual(subscribed("pair").args, [1, "two"]);
    result("pair", [1, "two"], 3);
    assert.equal(root.textContent, "3");
    assert.equal(api.storage, client.storage);
});

test("createClient({ optimistic: false }) turns predictions off for the page", async () => {
    client.createClient({ optimistic: false });
    const { reconnect } = await import("../../dist/client/transport.js");
    act(() => reconnect());
    await settle();
    socket = FakeWebSocket.latest();
    act(() => socket.open());
    assert.ok(socket.sent.some((frame) => frame.op === "query.subscribe"), "the new socket replays the mounted queries");
    // The new socket's first auth.result offers predictions. With them on, each replayed query would be described.
    act(() => socket.receive({ op: "auth.result", ok: true, auth: { ...GUEST_AUTH, displayName: "Alicia" }, optimistic: 1 }));
    assert.deepEqual(socket.sent.filter((frame) => frame.op === "optimistic.describe"), []);
});
