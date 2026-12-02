// app(), the handler helpers, endpoint(), the response helpers, and the
// server auth context: app() validation, handlers, and auth normalization.
import assert from "node:assert/strict";
import { test } from "node:test";
import { action, app, createAuthContext, empty, endpoint, json, mutation, query, redirect, string, table, text } from "../../dist/server.js";

test("app() returns the same definition with non-enumerable runtime hooks", () => {
    const definition = { name: "Notes", schema: { notes: table({ body: string() }) }, queries: {}, mutations: {} };
    const result = app(definition);
    assert.equal(result, definition);
    assert.deepEqual(Object.keys(result), ["name", "schema", "queries", "mutations"]);
    const createAuth = Object.getOwnPropertyDescriptor(result, "__nookCreateAuth");
    assert.equal(createAuth?.value, createAuthContext);
    assert.equal(createAuth?.enumerable, false);
    assert.equal(createAuth?.writable, false);
    const createDb = Object.getOwnPropertyDescriptor(result, "__nookCreateDb");
    assert.equal(typeof createDb?.value, "function");
    assert.equal(createDb?.enumerable, false);
    assert.equal(JSON.stringify(result).includes("__nook"), false);
});

test("app() database hook gives a table API per schema table, writable only on request", async () => {
    const result = app({ schema: { notes: table({ body: string() }) } });
    const operations: unknown[] = [];
    const executor = { execute: async (operation: unknown) => { operations.push(operation); return true; } };
    const createDb = (result as unknown as { __nookCreateDb(executor: unknown, writable: boolean): Record<string, Record<string, unknown>> }).__nookCreateDb;
    const readDb = createDb(executor, false);
    const writeDb = createDb(executor, true);
    assert.deepEqual(Object.keys(readDb), ["notes"]);
    assert.equal(typeof readDb.notes?.delete, "undefined");
    assert.equal(typeof writeDb.notes?.delete, "function");
    await (writeDb.notes?.delete as (id: string) => Promise<boolean>)("n1");
    assert.deepEqual(operations, [{ id: "n1", kind: "delete", table: "notes" }]);
});

test("app() rejects a missing definition", () => {
    assert.throws(() => app(undefined as never), {
        message: 'app() was called without a definition. Pass an object, for example app({ name: "My app", schema: {}, queries: {}, mutations: {} }).'
    });
});

test("app() rejects unknown options so a typo cannot fail open", () => {
    assert.throws(() => app({ name: "x", requireSignin: true } as never), {
        message: "Unknown app() option: requireSignin. Supported options: name, favicon, auth, schema, actions, queries, mutations, endpoints."
    });
});

test("app() validates the auth block", () => {
    assert.throws(() => app({ auth: [] } as never), { message: "app() auth must be an object." });
    assert.throws(() => app({ auth: null } as never), { message: "app() auth must be an object." });
    assert.throws(() => app({ auth: { requireSignin: true } } as never), {
        message: "Unknown app() auth option: requireSignin. Supported options: requireSignIn, onGuestUpgrade."
    });
    const withGetter = {};
    Object.defineProperty(withGetter, "requireSignIn", { enumerable: true, get: () => true });
    assert.throws(() => app({ auth: withGetter } as never), { message: "app() auth.requireSignIn cannot be an accessor." });
    assert.throws(() => app({ auth: { requireSignIn: "yes" } } as never), { message: "app() auth.requireSignIn must be a boolean." });
    assert.throws(() => app({ auth: { onGuestUpgrade: "fn" } } as never), { message: "app() auth.onGuestUpgrade must be a function." });
    const result = app({ auth: { requireSignIn: true, onGuestUpgrade: () => undefined } });
    assert.equal(result.auth?.requireSignIn, true);
});

test("query(), mutation() and action() return the handler unchanged", () => {
    const read = () => 1;
    const write = () => 2;
    const act = () => 3;
    assert.equal(query(read), read);
    assert.equal(mutation(write), write);
    assert.equal(action(act), act);
    const tool = query(read, { tool: { description: "Read", args: {} } } as never);
    assert.equal(tool, read);
});

test("endpoint() normalizes method and path and derives readOnly from the method", () => {
    const handler = () => "ok";
    assert.deepEqual(endpoint({ method: "get", path: "/a" }, handler), { handler, kind: "endpoint", method: "GET", path: "/a", readOnly: true });
    assert.equal(endpoint({ method: "head", path: "/a" }, handler).readOnly, true);
    assert.equal(endpoint({ method: "POST", path: "/a" }, handler).readOnly, false);
    assert.equal(endpoint({ method: "POST", path: "/a", readOnly: true }, handler).readOnly, true);
    assert.equal(endpoint({ method: "GET", path: "/a", readOnly: false }, handler).readOnly, false);
});

test("endpoint() rejects a non-boolean readOnly", () => {
    assert.throws(() => endpoint({ method: "GET", path: "/a", readOnly: "yes" } as never, () => null), {
        message: 'endpoint() got readOnly: "yes". Pass true or false. GET and HEAD default to true. Other methods default to false.'
    });
});

test("json(), text(), empty() and redirect() build endpoint responses", () => {
    assert.deepEqual(json({ a: 1 }), { body: '{"a":1}', headers: { "Content-Type": "application/json; charset=utf-8" }, kind: "response", status: 200 });
    assert.equal(json(undefined).body, "null");
    assert.deepEqual(json([], { status: 201, headers: { "X-A": "1" } }).headers, { "Content-Type": "application/json; charset=utf-8", "X-A": "1" });
    assert.equal(json([], { status: 201 }).status, 201);
    assert.deepEqual(text(42), { body: "42", headers: { "Content-Type": "text/plain; charset=utf-8" }, kind: "response", status: 200 });
    assert.equal(text(null).body, "");
    assert.deepEqual(text("x", { headers: { "Content-Type": "text/csv" } }).headers, { "Content-Type": "text/csv" });
    assert.deepEqual(empty(), { body: "", headers: {}, kind: "response", status: 204 });
    assert.equal(empty({ status: 205 }).status, 205);
    assert.deepEqual(redirect("/next"), { body: "", headers: { Location: "/next" }, kind: "response", status: 302 });
    assert.equal(redirect("/next", { status: 303 }).status, 303);
});

test("auth context: anything unrecognized is signed out", () => {
    for (const input of [undefined, null, "local:usr", {}, { userId: "", provider: "local", isAuthenticated: true }, { userId: "u", provider: "", isAuthenticated: true }, { userId: "u", provider: 5, isAuthenticated: true }, { userId: "u", isAuthenticated: true }]) {
        const auth = createAuthContext(input);
        assert.equal(auth.userId, null);
        assert.equal(auth.provider, null);
        assert.equal(auth.displayName, "Signed out");
        assert.equal(auth.isSignedIn, false);
        assert.throws(() => auth.requireIdentity(), { message: "A guest session or sign-in is required." });
        assert.throws(() => auth.requireSignedIn(), { message: "Sign in is required." });
    }
});

test("auth context: signed-out never carries profile fields", () => {
    const auth = createAuthContext({ email: "a@b.c", provider: "local", isAuthenticated: false, userId: "local:usr_x" });
    assert.equal(auth.userId, null);
    assert.equal("email" in auth, false);
});

test("auth context: guest", () => {
    const auth = createAuthContext({ provider: "guest", userId: "guest:abc", subject: "s", picture: 7 });
    const { requireIdentity, requireSignedIn, ...fields } = auth;
    assert.deepEqual(fields, { subject: "s", displayName: "Guest", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: "guest:abc" });
    assert.equal(requireIdentity().userId, "guest:abc");
    assert.throws(() => requireSignedIn(), { message: "Sign in is required." });
    // A guest that claims to be authenticated is not trusted as either shape.
    assert.equal(createAuthContext({ provider: "guest", userId: "guest:abc", isAuthenticated: true }).userId, null);
});

test("auth context: signed in keeps only well-typed profile fields", () => {
    const auth = createAuthContext({
        provider: "local",
        isAuthenticated: true,
        userId: "local:usr_1",
        displayName: "Ada",
        email: "ada@example.com",
        emailVerified: true,
        identityAliases: ["local:ps_1", 3, "local:ps_2"],
        picture: "https://example.com/p.png",
        extra: "dropped"
    });
    const { requireIdentity, requireSignedIn, ...fields } = auth;
    assert.deepEqual(fields, {
        identityAliases: ["local:ps_1", "local:ps_2"],
        email: "ada@example.com",
        emailVerified: true,
        picture: "https://example.com/p.png",
        displayName: "Ada",
        isAuthenticated: true,
        isGuest: false,
        isSignedIn: true,
        provider: "local",
        userId: "local:usr_1"
    });
    assert.equal(requireSignedIn().userId, "local:usr_1");
    assert.equal(requireIdentity().userId, "local:usr_1");
    assert.equal(createAuthContext({ provider: "local", isAuthenticated: true, userId: "local:usr_1" }).displayName, "User");
    assert.equal(createAuthContext({ provider: "local", isAuthenticated: true, isGuest: true, userId: "local:usr_1" }).userId, null);
    assert.equal(createAuthContext({ provider: "local", isAuthenticated: true, isSignedIn: false, userId: "local:usr_1" }).userId, null);
});

test("auth context: a provider the bundled code has never heard of is still signed in", () => {
    const auth = createAuthContext({ provider: "example-idp", isAuthenticated: true, userId: "example-idp:usr_1" });
    assert.equal(auth.isSignedIn, true);
    assert.equal(auth.provider, "example-idp");
    assert.equal(auth.requireSignedIn().userId, "example-idp:usr_1");
});
