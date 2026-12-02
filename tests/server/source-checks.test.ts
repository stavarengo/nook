// The source checks and the artifact helpers: forbidden-API source scan,
// schema/auth/endpoint serialization, server-env payload limits, diagnostics,
// and what src/artifact/index.ts exports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as artifact from "../../dist/artifact/index.js";
import { describeValue, diagnostic, schemaNamePattern, validateEndpointRoute, type Diagnostic } from "../../dist/artifact/diagnostics.js";
import { isPlainObject, rec } from "../../dist/artifact/json.js";
import { byteLength, sha256, validateServerEnvPayload, validateServerEnvValues } from "../../dist/artifact/shared.js";
import { forbiddenSourceDiagnostics, readSourceFiles, serializeAuth, serializeEndpoints, serializeSchema } from "../../dist/artifact/source-scan.js";
import { boolean, endpoint, id, string, table, userId } from "../../dist/server.js";

const messages = (diagnostics: Diagnostic[]) => diagnostics.map((d) => d.message);
const scan = (contents: string, options: Parameters<typeof forbiddenSourceDiagnostics>[1] = {}) => messages(forbiddenSourceDiagnostics([{ contents, path: "server/index.ts" }], options));

const FORBIDDEN = {
    eval: "eval is not available in app server code. Write the logic out as normal code.",
    Function: "Function constructors are not available in app server code. Declare the function with function or an arrow instead.",
    dynamicImport: "Dynamic import is not available in app server code. Move the import to a static import at the top of the file.",
    while: "while loops are not available in app server code. Iterate a collection with for...of, or use a for loop with a fixed bound.",
    unboundedFor: "Unbounded for loops are not available in app server code. Give the loop a start and an end, or iterate a collection with for...of.",
    process: "process is not available in app server code. Remove the process reference. For configuration, put the value in .env.nook.server and read it with ctx.env in a handler.",
    globalThis: "globalThis is not available in app server code. Keep state in the database through ctx.db instead of on a global.",
    timers: "Timers are not available in app server code. A handler runs to completion, so do the work inline instead of scheduling it.",
    where: "where() reads the whole table and throws when it runs. Declare an index and use withIndex().",
    orderBy: "orderBy() sorts the whole table in memory and throws when it runs. Use index traversal with order().",
    all: "all() is not part of the database API and throws when it runs. Use collect(), take(), first(), or paginate().",
    nodeBuiltin: "Node built-ins are not available in app server code. Remove the node: import and use the Nook server API from nook/server.",
    escapedSpecifier: "Import paths cannot use string escapes. Write the module name directly.",
    escapedIdentifier: "Identifiers cannot use Unicode escapes. Write the name directly."
};

test("each forbidden API is reported", () => {
    assert.deepEqual(scan("eval ('1')"), [FORBIDDEN.eval]);
    assert.deepEqual(scan("new Function('x')"), [FORBIDDEN.Function]);
    assert.deepEqual(scan("await import('./x.js')"), [FORBIDDEN.dynamicImport]);
    assert.deepEqual(scan("while (true) {}"), [FORBIDDEN.while]);
    assert.deepEqual(scan("for ( ; ; ) {}"), [FORBIDDEN.unboundedFor]);
    assert.deepEqual(scan("const key = process.env.KEY"), [FORBIDDEN.process]);
    assert.deepEqual(scan("globalThis.cache = 1"), [FORBIDDEN.globalThis]);
    assert.deepEqual(scan("setTimeout(run, 1); setInterval(run, 1)"), [FORBIDDEN.timers, FORBIDDEN.timers]);
    assert.deepEqual(scan('import fs from "node:fs";'), [FORBIDDEN.nodeBuiltin]);
    assert.deepEqual(scan('export { x } from "node:path";'), [FORBIDDEN.nodeBuiltin]);
    assert.deepEqual(scan('import fs from "node\\x3afs";'), [FORBIDDEN.escapedSpecifier]);
    assert.deepEqual(scan("const x = f\\u0065tch;"), [FORBIDDEN.escapedIdentifier]);
    assert.deepEqual(scan("for (let i = 0; i < 3; i += 1) {} for (const x of xs) {}"), []);
    assert.deepEqual(scan("const r = await fetch(url)"), [], "apps may call fetch from server code");
});

test("the unindexed database calls are reported only when asked", () => {
    const source = "ctx.db.notes.where(x).orderBy(y).all(); await Promise.all(work); await Promise .all(more)";
    assert.deepEqual(scan(source), []);
    assert.deepEqual(scan(source, { reportUnindexedCalls: true }), [FORBIDDEN.where, FORBIDDEN.orderBy, FORBIDDEN.all]);
});

test("comments, strings, templates and regexes are not executable code", () => {
    assert.deepEqual(scan("#!/usr/bin/env node eval(1)\nconst ok = 1;"), []);
    assert.deepEqual(scan("// eval(code)\n/* eval(1) */ const s = 'eval(code)'; const t = \"process\";"), []);
    assert.deepEqual(scan("const t = `call eval(code) later`;"), []);
    assert.deepEqual(scan("const t = `${eval(code)}`;"), [FORBIDDEN.eval]);
    assert.deepEqual(scan("return /eval\\(/.test(v);"), []);
    assert.deepEqual(scan("const x = (/eval/).source;"), []);
    // A slash after a value is division, so the right-hand side stays visible.
    assert.deepEqual(scan("const x = total / eval(code);"), [FORBIDDEN.eval]);
    assert.deepEqual(scan("const x = value!! / eval(code);"), [FORBIDDEN.eval]);
    assert.deepEqual(scan("const x = Array<any> / eval(code);"), [FORBIDDEN.eval]);
    assert.deepEqual(scan("return !!/eval\\(/.test(v);"), []);
    // Line comments end at U+2028, so what follows still runs.
    assert.deepEqual(scan("// note eval(code)"), [FORBIDDEN.eval]);
});

test("only server and shared files are scanned, or exactly the server inputs when given", () => {
    const files = [
        { contents: "globalThis.x = 1", path: "server/index.ts" },
        { contents: "eval(1)", path: "shared/util.ts" },
        { contents: "process.env", path: "client/main.tsx" },
        { contents: "while (x) {}", path: "__nook/generated.ts" }
    ];
    assert.deepEqual(forbiddenSourceDiagnostics(files), [diagnostic("server/index.ts", FORBIDDEN.globalThis), diagnostic("shared/util.ts", FORBIDDEN.eval)]);
    assert.deepEqual(forbiddenSourceDiagnostics(files, { serverInputs: ["client/main.tsx"] }), [diagnostic("client/main.tsx", FORBIDDEN.process)]);
    assert.deepEqual(forbiddenSourceDiagnostics(files, { serverInputs: [] }).length, 2);
});

test("readSourceFiles hashes every source file except Nook's own", async () => {
    const files: Record<string, string> = { "server/index.ts": "export {}", "__nook/x.ts": "eval(1)", "nook.json": "{}", ".env.nook.server": "A=1", "client/a.ts": "é" };
    const read = await readSourceFiles({ listFiles: async () => Object.keys(files), readFile: async (path) => files[path] ?? "" });
    assert.deepEqual(read, [
        { bytes: 2, contents: "é", hash: `sha256:${createHash("sha256").update("é").digest("hex")}`, path: "client/a.ts" },
        { bytes: 9, contents: "export {}", hash: `sha256:${createHash("sha256").update("export {}").digest("hex")}`, path: "server/index.ts" }
    ]);
    const viaBytes = await readSourceFiles({ listFiles: async () => ["server/a.ts"], readFile: async () => "text", readFileBytes: async () => Uint8Array.from([1, 2, 3]) });
    assert.equal(viaBytes[0]?.bytes, 3);
});

test("serializeSchema keeps Nook table definitions and reports everything else", () => {
    const notes = table({ body: string(), done: boolean().default(false), owner: userId().optional(), project: id("projects") }).index("by_owner", ["owner", "createdAt"]);
    const { diagnostics, schema } = serializeSchema({ notes, projects: table({ title: string() }) });
    assert.deepEqual(diagnostics, []);
    assert.deepEqual(schema, {
        notes: {
            kind: "table",
            fields: {
                body: { defaultValue: undefined, kind: "string" },
                done: { defaultValue: false, kind: "boolean" },
                owner: { defaultValue: undefined, kind: "userId", optional: true },
                project: { defaultValue: undefined, kind: "id", refTable: "projects" }
            },
            indexes: [{ fields: ["owner", "createdAt"], name: "by_owner" }]
        },
        projects: { kind: "table", fields: { title: { defaultValue: undefined, kind: "string" } }, indexes: [] }
    });
});

test("serializeSchema diagnostics", () => {
    const bad = serializeSchema({
        notTable: { kind: "view" },
        notes: {
            kind: "table",
            fields: {
                weird: { kind: "date" },
                owner: { kind: "userId", refTable: "users" },
                stamp: { kind: "string", defaultValue: () => "now" },
                count: { kind: "number", defaultValue: Number.NaN },
                parent: { kind: "id", refTable: "missing" }
            },
            indexes: [{ name: "a", fields: [] }, { name: "b", fields: ["owner"] }, { name: "b", fields: ["owner"] }, { name: "c", fields: ["owner", "owner"] }]
        },
        loose: { kind: "table", fields: {}, indexes: "nope" }
    });
    assert.deepEqual(messages(bad.diagnostics), [
        "A schema holds only Nook table() entries. Check schema.notTable.",
        'notes.weird is not a Nook field. Declare it with string(), boolean(), number(), id(), or userId() from "nook/server".',
        'notes.owner is a userId() field with a refTable. A userId() holds the signed-in user id, so drop the reference, or use id("<table>") to point at a row.',
        "notes.stamp has a function default, which a deployed schema cannot carry. Pass a literal default, or set the value in the mutation that inserts the row.",
        "Expected notes.count default to be a finite number. NaN and Infinity cannot be stored. Check notes.count.",
        'An index on schema.notes is not usable. Each index needs a name and at least one field, and every field it lists must be declared on the table or be id, createdAt, or updatedAt, like index("by_owner", ["owner"]).',
        "Index name b is declared twice on notes. Rename one of them.",
        "Index notes.c lists the same field twice. List each field once, in the order you want to sort by.",
        'schema.loose.indexes must be an array, like indexes: [index("by_owner", ["owner"])].',
        "ID field notes.parent points at table missing, which this schema does not declare. Add that table to schema, or change the id() reference."
    ]);
    assert.ok(bad.diagnostics.every((d) => d.file === "server/index.ts"));
});

test("serializeAuth", () => {
    assert.deepEqual(serializeAuth({}), { auth: { requireSignIn: false }, diagnostics: [] });
    assert.deepEqual(serializeAuth({ auth: undefined }), { auth: { requireSignIn: false }, diagnostics: [] });
    assert.deepEqual(serializeAuth({ auth: { requireSignIn: true, onGuestUpgrade: () => undefined } }), { auth: { requireSignIn: true, onGuestUpgrade: { op: "source" } }, diagnostics: [] });
    const getter = {};
    Object.defineProperty(getter, "auth", { enumerable: true, get: () => ({ requireSignIn: true }) });
    assert.deepEqual(serializeAuth(getter), { auth: { requireSignIn: false }, diagnostics: [diagnostic("app.auth", "Auth configuration cannot use accessors.")] });
    assert.deepEqual(serializeAuth({ auth: [] }).diagnostics, [diagnostic("app.auth", "Auth configuration must be an object.")]);
    const nestedGetter = { requireSignIn: false };
    Object.defineProperty(nestedGetter, "onGuestUpgrade", { enumerable: true, get: () => () => undefined });
    const mixed = serializeAuth({ auth: { ...nestedGetter, extra: 1, requireSignIn: "yes" } });
    assert.deepEqual(mixed.diagnostics, [
        diagnostic("app.auth", "Unknown auth option: extra."),
        diagnostic("app.auth.requireSignIn", "requireSignIn must be a boolean.")
    ]);
    const withGetter = serializeAuth({ auth: nestedGetter });
    assert.deepEqual(withGetter.diagnostics, [diagnostic("app.auth.onGuestUpgrade", "Auth configuration cannot use accessors.")]);
    assert.deepEqual(serializeAuth({ auth: { onGuestUpgrade: "fn" } }).diagnostics, [diagnostic("app.auth.onGuestUpgrade", "onGuestUpgrade must be a function.")]);
});

test("serializeEndpoints", () => {
    const handler = () => null;
    const ok = serializeEndpoints({ hook: endpoint({ method: "post", path: "/hook" }, handler), feed: endpoint({ method: "GET", path: "/feed" }, handler) });
    assert.deepEqual(ok, { diagnostics: [], endpoints: { hook: { method: "POST", op: "source", path: "/hook", readOnly: false }, feed: { method: "GET", op: "source", path: "/feed", readOnly: true } } });
    const bad = serializeEndpoints({
        plain: { method: "GET", path: "/x" },
        relative: { handler, kind: "endpoint", method: "GET", path: "api" },
        reserved: { handler, kind: "endpoint", method: "GET", path: "/__nook/db" },
        badMethod: { handler, kind: "endpoint", method: "GE T", path: "/m" },
        badReadOnly: { handler, kind: "endpoint", method: "PUT", path: "/r", readOnly: "no" },
        first: { handler, kind: "endpoint", method: "POST", path: "/same" },
        second: { handler, kind: "endpoint", method: "POST", path: "/same" }
    });
    assert.deepEqual(bad.diagnostics, [
        diagnostic("server/index.ts", 'Endpoint plain is not an endpoint. Define it with endpoint({ method: "POST", path: "/plain" }, handler) imported from "nook/server".'),
        diagnostic("server.index.endpoints.relative", 'Endpoint path "api" is not usable. Write an absolute app path like /webhooks/stripe, with no query, fragment, or backslash.'),
        diagnostic("server.index.endpoints.reserved", 'Endpoint path "/__nook/db" is reserved by Nook. Use an app path such as /api/events instead.'),
        diagnostic("server.index.endpoints.badMethod", 'Endpoint method "GE T" is not an HTTP method. Use an uppercase name like GET or POST.'),
        diagnostic("server.index.endpoints.badReadOnly", "Endpoint readOnly must be true or false. Drop the option to default it to false."),
        diagnostic("server/index.ts", "Endpoints second and first both serve POST /same. Give one of them a different method or path.")
    ]);
    assert.deepEqual(Object.keys(bad.endpoints), ["relative", "reserved", "badMethod", "badReadOnly", "first"]);
});

test("validateEndpointRoute reserved and malformed paths", () => {
    const check = (method: unknown, path: unknown) => {
        const diagnostics: Diagnostic[] = [];
        validateEndpointRoute({ method, path }, "p", diagnostics);
        return messages(diagnostics);
    };
    for (const path of ["/", "/index.html", "/client.js", "/auth/callback", "/auth/x", "/__nook", "/__span", "/__span/1"]) {
        assert.deepEqual(check("GET", path), [`Endpoint path ${JSON.stringify(path)} is reserved by Nook. Use an app path such as /api/events instead.`], path);
    }
    for (const path of ["//x", "/a\\b", "/a?b", "/a#b", 7]) {
        assert.deepEqual(check("GET", path), [`Endpoint path ${describeValue(path)} is not usable. Write an absolute app path like /webhooks/stripe, with no query, fragment, or backslash.`], String(path));
    }
    assert.deepEqual(check("get", "/ok"), ['Endpoint method "get" is not an HTTP method. Use an uppercase name like GET or POST.']);
    assert.deepEqual(check("PROPFIND", "/authx"), []);
});

test("describeValue never throws", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(describeValue("a"), '"a"');
    assert.equal(describeValue(1n), "1n");
    assert.equal(describeValue(Symbol("s")), "symbol");
    assert.equal(describeValue(() => 1), "function");
    assert.equal(describeValue(Number.NaN), "NaN");
    assert.equal(describeValue(Number.NEGATIVE_INFINITY), "-Infinity");
    assert.equal(describeValue(undefined), "undefined");
    assert.equal(describeValue({ a: [1] }), '{"a":[1]}');
    assert.equal(describeValue(circular), "a value Nook cannot read");
    assert.equal(schemaNamePattern.test("Notes_1"), true);
    assert.equal(schemaNamePattern.test("1notes"), false);
});

test("JSON probing helpers", () => {
    assert.deepEqual(rec([1]), {});
    assert.deepEqual(rec(null), {});
    const value = { a: 1 };
    assert.equal(rec(value), value);
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject(Object.create(null)), false);
    assert.equal(isPlainObject(new Date()), false);
});

test("server env payloads: shape, keys, and byte limits", () => {
    assert.equal(validateServerEnvPayload(undefined), undefined);
    assert.throws(() => validateServerEnvPayload(null), { message: "serverEnv must be a JSON object." });
    assert.throws(() => validateServerEnvPayload({ mode: "merge", values: {} }), { message: "serverEnv.mode must be replace." });
    assert.throws(() => validateServerEnvPayload({ mode: "replace", values: [] }), { message: "serverEnv.values must be a JSON object." });
    const env = validateServerEnvPayload({ mode: "replace", values: { b: "2", A: "1", _x: "" } });
    assert.deepEqual(env, { A: "1", b: "2", _x: "" });
    assert.deepEqual(Object.keys(env ?? {}), Object.keys({ b: "2", A: "1", _x: "" }).sort((l, r) => l.localeCompare(r)));
    assert.deepEqual(validateServerEnvPayload({ mode: "replace", values: {} }), {});
    const values = (entries: Record<string, unknown>) => () => validateServerEnvValues(entries);
    assert.throws(values({ "1A": "x" }), { message: "serverEnv.values.1A is not a valid server env key." });
    assert.throws(values({ "A-B": "x" }), { message: "serverEnv.values.A-B is not a valid server env key." });
    assert.throws(values({ NOOK_TOKEN: "x" }), { message: "serverEnv.values.NOOK_TOKEN uses the reserved NOOK_ prefix." });
    assert.throws(values({ A: 1 }), { message: "serverEnv.values.A must be a string." });
    const longKey = `K${"x".repeat(128)}`;
    assert.throws(values({ [longKey]: "v" }), { message: `serverEnv.values.${longKey} exceeds 128 bytes.` });
    assert.doesNotThrow(values({ [longKey.slice(1)]: "v".repeat(16 * 1024) }));
    assert.throws(values({ A: "v".repeat(16 * 1024 + 1) }), { message: "serverEnv.values.A exceeds 16384 bytes." });
    assert.throws(values({ A: "é".repeat(8193) }), { message: "serverEnv.values.A exceeds 16384 bytes." });
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, "v"]));
    assert.throws(values(many), { message: "serverEnv.values may include at most 64 keys." });
    assert.doesNotThrow(values(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${i}`, "v"]))));
    const heavy = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`K${i}`, "v".repeat(16000)]));
    assert.throws(values(heavy), { message: "serverEnv.values exceeds 65536 bytes." });
    assert.throws(() => validateServerEnvValues("x", "env"), { message: "env must be a JSON object." });
    assert.deepEqual(artifact.SERVER_ENV_LIMITS, { maxKeyBytes: 128, maxKeys: 64, maxTotalBytes: 65536, maxValueBytes: 16384 });
});

test("byteLength and sha256", () => {
    assert.equal(byteLength("é"), 2);
    assert.equal(byteLength({ b: 1, a: [true] }), '{"a":[true],"b":1}'.length);
    assert.equal(byteLength(undefined), 0);
    assert.equal(sha256("x"), `sha256:${createHash("sha256").update("x").digest("hex")}`);
    assert.equal(sha256(Buffer.from("x")), sha256("x"));
});

test("entry point: formats, file names and limits", () => {
    assert.equal(artifact.ARTIFACT_FORMAT, "nook.artifact.v2");
    assert.equal(artifact.ARTIFACT_MEDIA_TYPE, "application/vnd.nook.artifact+json");
    assert.equal(artifact.NOOK_CONFIG_FILE, "nook.json");
    assert.equal(artifact.SERVER_ENV_FILE, ".env.nook.server");
    assert.equal(artifact.DEFAULT_APP_LIMITS.artifactBytes, 1024 * 1024);
    assert.equal(artifact.validateServerEnvPayload, validateServerEnvPayload);
});
