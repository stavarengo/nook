// Building, validating and accepting deploy artifacts.
import assert from "node:assert/strict";
import manifest from "../../package.json" with { type: "json" };
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonRecord } from "../../dist/_core/index.js";
import { DiagnosticsError, createArtifact, validateDeployPayload } from "../../dist/artifact/artifact.js";
import { validateArtifact } from "../../dist/artifact/validate.js";
import { action, app, endpoint, mutation, query, string, table } from "../../dist/server.js";
import { tempRoot } from "../helpers/guard.ts";

const REBUILD = "Rebuild it with nook deploy.";
const sha = (data: string | Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function workspace(files: Record<string, string>, server = "export default {};\n", client = "console.log('client');\n") {
    const dir = mkdtempSync(join(tempRoot, "artifact-"));
    mkdirSync(join(dir, "out"));
    const clientOut = join(dir, "out", "client.js");
    const serverOut = join(dir, "out", "server.mjs");
    writeFileSync(clientOut, client);
    writeFileSync(serverOut, server);
    const sourceStore = { listFiles: async () => Object.keys(files), readFile: async (path: string) => files[path] ?? "" };
    return { clientOut, serverOut, sourceStore };
}

function notesApp(extra: Record<string, unknown> = {}): JsonRecord {
    return app({
        name: "Notes",
        schema: { notes: table({ body: string() }).index("by_body", ["body"]) },
        queries: { list: query(async () => []) },
        mutations: { add: mutation(async () => null) },
        actions: { ping: action(async () => "pong") },
        endpoints: { hook: endpoint({ method: "POST", path: "/hook" }, () => null) },
        auth: { requireSignIn: true, onGuestUpgrade: async () => undefined },
        ...extra
    }) as unknown as JsonRecord;
}

const SOURCES = {
    "server/index.ts": "export default app({});\n",
    "client/main.tsx": "render();\n",
    "nook.json": "{}",
    ".env.nook.server": "SECRET=1",
    "__nook/generated.ts": "eval('1')"
};

async function compilerError(promise: Promise<unknown>): Promise<DiagnosticsError> {
    try {
        await promise;
    }
    catch (error) {
        assert.ok(error instanceof DiagnosticsError, String(error));
        assert.equal(error.name, "DiagnosticsError");
        assert.equal(error.message, error.diagnostics.map((d) => d.message).join("\n"));
        return error;
    }
    assert.fail("expected a DiagnosticsError");
}

test("createArtifact builds a self-describing artifact", async () => {
    const server = "export default { queries: {} };\n";
    const client = "console.log('client');\n";
    const ws = workspace(SOURCES, server, client);
    const result = await createArtifact({ app: notesApp(), ...ws });
    const { artifact } = result;
    assert.match(artifact.database.schemaHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(artifact.source.snapshotHash, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(artifact, {
        database: { apiVersion: 1, indexCodecVersion: 1, schemaHash: artifact.database.schemaHash },
        name: "Notes",
        client: { bundleHash: sha(client), bytes: Buffer.byteLength(client), entry: "/client.js" },
        createdWith: { compiler: "0.1.0", nook: manifest.version },
        format: "nook.artifact.v2",
        limits: { maxRowsReturned: 1000, maxValueBytes: 65536, maxIndexKeyBytes: 2048, maxRowsRead: 5000, maxBytesRead: 4194304, maxDirectGets: 1000, maxScanCalls: 100, maxWrites: 1000 },
        server: {
            actions: { ping: { op: "source" } },
            auth: { requireSignIn: true, onGuestUpgrade: { op: "source" } },
            endpoints: { hook: { method: "POST", op: "source", path: "/hook", readOnly: false } },
            helpers: {},
            imports: ["nook/server"],
            mutations: { add: { op: "source" } },
            queries: { list: { op: "source" } },
            schema: { notes: { kind: "table", fields: { body: { defaultValue: undefined, kind: "string" } }, indexes: [{ fields: ["body"], name: "by_body" }] } },
            source: { bytes: Buffer.byteLength(server), bundle: Buffer.from(server).toString("base64"), bundleHash: sha(server), entry: "/server.mjs" }
        },
        source: {
            files: [
                { bytes: 10, hash: sha("render();\n"), path: "client/main.tsx" },
                { bytes: 24, hash: sha("export default app({});\n"), path: "server/index.ts" }
            ],
            snapshotHash: artifact.source.snapshotHash
        }
    });
    assert.equal(result.clientBundle, Buffer.from(client).toString("base64"));
    assert.equal(result.clientBundleHash, sha(client));
    assert.match(result.artifactHash, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(validateArtifact(artifact), []);
});

test("a built artifact round-trips through validateDeployPayload", async () => {
    const result = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const wire = clone({ artifact: result.artifact, clientBundle: result.clientBundle, serverEnv: { mode: "replace", values: { API_KEY: "k" } } });
    const accepted = validateDeployPayload(wire);
    assert.equal(accepted.artifactHash, result.artifactHash);
    assert.equal(accepted.clientBundleHash, result.clientBundleHash);
    assert.equal(accepted.clientBundleBase64, result.clientBundle);
    assert.deepEqual(accepted.clientBundle, Buffer.from(result.clientBundle, "base64"));
    assert.deepEqual(accepted.serverEnv, { API_KEY: "k" });
    assert.deepEqual(accepted.artifact, wire.artifact);
    assert.notEqual(accepted.artifact, wire.artifact);
    assert.equal(validateDeployPayload({ artifact: wire.artifact, clientBundle: wire.clientBundle }).serverEnv, undefined);
    const tooLarge = (error: unknown) => error instanceof DiagnosticsError && /past the 10 byte deploy limit/.test(error.message);
    assert.throws(() => validateDeployPayload(wire, { maxArtifactBytes: 10 }), tooLarge);
    await assert.rejects(createArtifact({ app: notesApp(), ...workspace(SOURCES), maxArtifactBytes: 10 }), tooLarge);
});

test("validateDeployPayload rejects mismatched or malformed payloads", async () => {
    const result = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const artifact = clone(result.artifact);
    assert.throws(() => validateDeployPayload([]), { message: 'Deploy payload must be a JSON object with artifact and clientBundle keys, like { "artifact": {...}, "clientBundle": "<base64>" }.' });
    const other = Buffer.from("other");
    assert.throws(() => validateDeployPayload({ artifact, clientBundle: other.toString("base64") }), {
        message: `The uploaded client bundle hashes to ${sha(other)}, but artifact.client.bundleHash says ${result.clientBundleHash}. Rebuild the artifact so the two come from the same build.`
    });
    const wrongBytes = clone(artifact);
    wrongBytes.client.bytes = 999;
    assert.throws(() => validateDeployPayload({ artifact: wrongBytes, clientBundle: result.clientBundle }), {
        message: `The uploaded client bundle is ${Buffer.from(result.clientBundle, "base64").byteLength} bytes, but artifact.client.bytes says 999. Rebuild the artifact so the two come from the same build.`
    });
    assert.throws(() => validateDeployPayload({ artifact, clientBundle: result.clientBundle, serverEnv: { mode: "merge" } }), { message: "serverEnv.mode must be replace." });
});

test("artifacts allow outbound fetch and unindexed database calls, and refuse the other forbidden APIs", async () => {
    const files = { "server/index.ts": "await fetch(url); ctx.db.notes.where(x);\n", "shared/util.ts": "export const ok = 1;\n" };
    const built = await createArtifact({ app: notesApp(), ...workspace(files) });
    assert.deepEqual(validateArtifact(built.artifact), []);
    const stillForbidden = await compilerError(createArtifact({ app: notesApp(), ...workspace({ "server/index.ts": "eval(code)" }) }));
    assert.deepEqual(stillForbidden.diagnostics, [{ file: "server/index.ts", message: "eval is not available in app server code. Write the logic out as normal code." }]);
});

test("serverInputs limits the scan to the files the server bundle used", async () => {
    const files = { "server/index.ts": "export {}\n", "server/unused.ts": "eval(code)\n" };
    await compilerError(createArtifact({ app: notesApp(), ...workspace(files) }));
    const built = await createArtifact({ app: notesApp(), serverInputs: ["server/index.ts"], ...workspace(files) });
    assert.equal(built.artifact.source.files.length, 2);
});

test("the server export must come from app(), and the server bundle must not be empty", async () => {
    const plain = await compilerError(createArtifact({ app: { name: "x" }, ...workspace(SOURCES) }));
    assert.deepEqual(plain.diagnostics, [{ file: "server/index.ts", message: 'The server default export must use app({...}) from "nook/server".' }]);
    const empty = await compilerError(createArtifact({ app: notesApp(), ...workspace(SOURCES, "") }));
    assert.deepEqual(empty.diagnostics, [{ file: "server/index.ts", message: "The bundled server module must not be empty." }]);
});

test("schema, endpoint and auth problems are reported together", async () => {
    const app = notesApp({ schema: { notes: { kind: "view" } }, endpoints: { hook: { kind: "endpoint", method: "POST", path: "/" , handler: () => null } } });
    Object.defineProperty(app, "auth", { enumerable: true, value: { requireSignIn: 1 } });
    const error = await compilerError(createArtifact({ app, ...workspace(SOURCES) }));
    assert.deepEqual(error.diagnostics, [
        { file: "server/index.ts", message: "A schema holds only Nook table() entries. Check schema.notes." },
        { file: "server.index.endpoints.hook", message: 'Endpoint path "/" is reserved by Nook. Use an app path such as /api/events instead.' },
        { file: "app.auth.requireSignIn", message: "requireSignIn must be a boolean." }
    ]);
});

test("favicons, tools and bundled client styles are carried into the artifact", async () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const tools = { list: { description: "List notes", kind: "query" } } as never;
    const built = await createArtifact({ app: notesApp(), clientStyles: "bundled", tools, ...workspace({ ...SOURCES, "favicon.svg": svg }) });
    assert.deepEqual(built.artifact.favicon, { bodyBase64: Buffer.from(svg).toString("base64"), bytes: Buffer.byteLength(svg), contentType: "image/svg+xml", hash: sha(svg), routePath: "/favicon.svg", sourcePath: "favicon.svg" });
    assert.equal(built.artifact.client.styles, "bundled");
    assert.deepEqual(built.artifact.server.tools, tools);
    assert.deepEqual(validateArtifact(built.artifact), []);
    const plain = await createArtifact({ app: notesApp({ name: undefined }), tools: {}, ...workspace(SOURCES) });
    assert.equal("tools" in plain.artifact.server, false);
    assert.equal("favicon" in plain.artifact, false);
    assert.equal(plain.artifact.name, "Nook App");
    const missing = await compilerError(createArtifact({ app: notesApp({ favicon: "icons/app.svg" }), ...workspace(SOURCES) }));
    assert.deepEqual(missing.diagnostics, [{ file: "app.favicon", message: "App favicon file not found: icons/app.svg" }]);
});

test("validateArtifact: format, client and size", async () => {
    const { artifact } = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const base = clone(artifact);
    const check = (mutate: (a: JsonRecord & typeof base) => void, options = {}) => {
        const copy = clone(base);
        mutate(copy as JsonRecord & typeof base);
        return validateArtifact(copy, options);
    };
    assert.deepEqual(validateArtifact(null), [{ file: "artifact", message: "Artifact must be a JSON object. Rebuild it with nook deploy." }]);
    assert.deepEqual(check((a) => { (a as JsonRecord).format = "v3"; }), [{ file: "artifact.format", message: 'Artifact format is "v3", but this Nook build only runs nook.artifact.v2. Rebuild with nook deploy.' }]);
    assert.deepEqual(check((a) => { a.extra = true; }), [{ file: "artifact", message: 'Unknown artifact field: "extra".' }]);
    assert.deepEqual(check((a) => { (a as JsonRecord).client = "x"; }), [{ file: "artifact.client", message: "Client definitions must be a JSON object." }]);
    assert.deepEqual(check((a) => { (a.client as JsonRecord).styles = "inline"; }), [{ file: "artifact.client.styles", message: 'Client styles must be "bundled" or left out.' }]);
    assert.deepEqual(check((a) => { (a.client as JsonRecord).toJSON = 1; }), [{ file: "artifact.client", message: "Client definitions cannot use custom JSON serialization." }]);
    const getterClient = clone(base) as JsonRecord;
    Object.defineProperty(getterClient, "client", { enumerable: true, get: () => base.client });
    assert.deepEqual(validateArtifact(getterClient), [{ file: "artifact.client", message: "Client definitions cannot use accessors." }]);
    const hiddenClient = clone(base) as JsonRecord;
    Object.defineProperty(hiddenClient, "client", { enumerable: false, value: base.client });
    assert.deepEqual(validateArtifact(hiddenClient), [{ file: "artifact.client", message: "Client definitions must be included in JSON serialization." }]);
    const big = clone(base);
    (big.server as JsonRecord).helpers = { pad: "x".repeat(1024 * 1024) };
    const size = Buffer.byteLength(JSON.stringify(big));
    assert.deepEqual(validateArtifact(big), [{ file: "artifact", message: `Artifact is ${size} bytes, past the 1048576 byte deploy limit. Remove unused files, large strings, or inline assets from the app and deploy again.` }]);
    assert.deepEqual(validateArtifact(big, { maxArtifactBytes: size }), []);
    const baseSize = Buffer.byteLength(JSON.stringify(base));
    assert.deepEqual(validateArtifact(base, { maxArtifactBytes: baseSize - 1 }), [{ file: "artifact", message: `Artifact is ${baseSize} bytes, past the ${baseSize - 1} byte deploy limit. Remove unused files, large strings, or inline assets from the app and deploy again.` }]);
});

test("validateArtifact: auth policy", async () => {
    const { artifact } = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const withAuth = (auth: unknown) => {
        const copy = clone(artifact) as JsonRecord;
        (copy.server as JsonRecord).auth = auth;
        return validateArtifact(copy);
    };
    assert.deepEqual(withAuth(undefined), [{ file: "artifact.server.auth", message: "Artifact v2 requires an explicit auth policy with boolean requireSignIn." }]);
    assert.deepEqual(withAuth([]), [{ file: "artifact.server.auth", message: "Auth configuration must be a JSON object." }]);
    assert.deepEqual(withAuth({}), [{ file: "artifact.server.auth.requireSignIn", message: "requireSignIn must be a boolean." }]);
    assert.deepEqual(withAuth({ requireSignIn: false, admins: [] }), [{ file: "artifact.server.auth", message: "Unknown auth option: admins." }]);
    assert.deepEqual(withAuth({ requireSignIn: false, onGuestUpgrade: "x" }), [{ file: "artifact.server.auth.onGuestUpgrade", message: "onGuestUpgrade must be source-backed." }]);
    assert.deepEqual(withAuth({ requireSignIn: false, onGuestUpgrade: { op: "js" } }), [{ file: "artifact.server.auth.onGuestUpgrade", message: "onGuestUpgrade must be source-backed." }]);
    assert.deepEqual(withAuth({ requireSignIn: false, onGuestUpgrade: { op: "source", code: "x" } }), [{ file: "artifact.server.auth.onGuestUpgrade", message: "Unknown onGuestUpgrade option: code." }]);
    const hidden = { requireSignIn: false };
    Object.defineProperty(hidden, "onGuestUpgrade", { enumerable: false, value: { op: "source" } });
    assert.deepEqual(withAuth(hidden), [{ file: "artifact.server.auth.onGuestUpgrade", message: "Auth configuration must be included in JSON serialization." }]);
});

test("validateArtifact: schema", async () => {
    const { artifact } = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const withSchema = (schema: unknown) => {
        const copy = clone(artifact) as JsonRecord;
        (copy.server as JsonRecord).schema = schema;
        return validateArtifact(copy).filter((d) => d.file.startsWith("artifact.server.schema"));
    };
    assert.deepEqual(withSchema(undefined), [{ file: "artifact.server.schema", message: "Artifact must include a server schema." }]);
    const path = "artifact.server.schema.notes";
    assert.deepEqual(withSchema({ "1bad": { kind: "table", fields: {} } }), [{ file: "artifact.server.schema.1bad", message: "Table names must start with a letter and contain only letters, numbers, and underscores." }]);
    assert.deepEqual(withSchema({ notes: { kind: "view" } }), [{ file: path, message: 'Table notes is not a table. Declare it with table({ ...fields }) from "nook/server".' }]);
    assert.deepEqual(withSchema({ notes: { kind: "table", fields: {
        createdAt: { kind: "string" },
        when: { kind: "date" },
        maybe: { kind: "string", optional: false },
        count: { kind: "number", defaultValue: "x" },
        owner: { kind: "userId", refTable: "users" },
        parent: { kind: "id", refTable: "missing" }
    } } }), [
        { file: `${path}.createdAt`, message: 'Field name "createdAt" is not usable. Start it with a letter, use only letters, numbers, and underscores, and avoid id, createdAt, and updatedAt, which Nook sets on every row.' },
        { file: `${path}.when`, message: 'Field kind is "date". Declare the field with string(), boolean(), number(), id(), or userId() from "nook/server".' },
        { file: `${path}.maybe`, message: "Field optional is false. Call .optional() on the field to make it optional, or leave the flag off to make it required." },
        { file: `${path}.count`, message: "Expected notes.count default to be a number." },
        { file: `${path}.owner`, message: 'This userId() field carries a refTable. A userId() holds the signed-in user id, so drop the reference, or use id("<table>") to point at a row.' },
        { file: `${path}.parent`, message: "ID fields must reference an existing table." }
    ]);
    assert.deepEqual(withSchema({ notes: { kind: "table", fields: { body: { kind: "string" } }, indexes: "x" } }), [{ file: `${path}.indexes`, message: 'Indexes on notes must be an array, like indexes: [index("by_owner", ["owner"])].' }]);
    assert.deepEqual(withSchema({ notes: { kind: "table", fields: { body: { kind: "string" } }, indexes: [
        { name: "by_creation", fields: ["body"] },
        { name: "by_body", fields: ["body", "nope"] },
        { name: "by_body", fields: ["body", "body"] }
    ] } }), [
        { file: `${path}.indexes.0`, message: 'Index 0 on notes is not usable. Give it a name that starts with a letter, is not by_creation, and list at least one field, like index("by_owner", ["owner"]).' },
        { file: `${path}.indexes.1`, message: 'Index by_body lists "nope", which notes does not declare, or lists it twice. Index only fields on the table, plus id, createdAt, or updatedAt.' },
        { file: `${path}.indexes.2`, message: "Index name by_body is declared twice on notes. Rename one of them." },
        { file: `${path}.indexes.2`, message: 'Index by_body lists "body", which notes does not declare, or lists it twice. Index only fields on the table, plus id, createdAt, or updatedAt.' }
    ]);
    // Any change to the schema breaks the database manifest's hash.
    const edited = clone(artifact) as JsonRecord;
    (((edited.server as JsonRecord).schema as JsonRecord).notes as JsonRecord).indexes = [];
    assert.deepEqual(validateArtifact(edited), [{ file: "artifact.database", message: "artifact.database does not match the schema in this artifact. It must carry apiVersion 1, indexCodecVersion 1, and the schema hash. Rebuild it with nook deploy." }]);
});

test("validateArtifact: database manifest, limits, handlers, endpoints and server bundle", async () => {
    const { artifact } = await createArtifact({ app: notesApp(), ...workspace(SOURCES) });
    const check = (mutate: (copy: JsonRecord, server: JsonRecord) => void) => {
        const copy = clone(artifact) as JsonRecord;
        mutate(copy, copy.server as JsonRecord);
        return validateArtifact(copy);
    };
    assert.deepEqual(check((a) => { delete a.database; }), [{ file: "artifact.database", message: `Artifact has no database manifest. ${REBUILD}` }]);
    assert.deepEqual(check((a) => { (a.database as JsonRecord).apiVersion = 2; }).map((d) => d.file), ["artifact.database"]);
    assert.deepEqual(check((a) => { (a.limits as JsonRecord).maxIndexKeyBytes = 4096; }), [{ file: "artifact.limits.maxIndexKeyBytes", message: "artifact.limits.maxIndexKeyBytes must be 2048. Rebuild the artifact with nook deploy instead of editing it by hand." }]);
    assert.deepEqual(check((_, s) => { s.queries = { list: { op: "js" } }; }), [{ file: "artifact.server.queries.list", message: 'Invalid query definition. Expected { op: "source" }.' }]);
    assert.deepEqual(check((_, s) => { s.mutations = []; }), [{ file: "artifact.server.mutations", message: "Handlers must be a record." }]);
    assert.deepEqual(check((_, s) => { s.actions = { ping: "source" }; }), [{ file: "artifact.server.actions.ping", message: 'Invalid action definition. Expected { op: "source" }.' }]);
    assert.deepEqual(check((_, s) => { Object.defineProperty(s.queries, "list", { enumerable: true, get: () => ({ op: "source" }) }); }), [{ file: "artifact.server.queries.list", message: "Handler definitions cannot use accessors." }]);
    assert.deepEqual(check((_, s) => { s.endpoints = { hook: { method: "POST", path: "/hook" } }; }), [{ file: "artifact.server.endpoints.hook", message: "Endpoint hook is not source-backed. Rebuild the artifact with nook deploy." }]);
    assert.deepEqual(check((_, s) => { s.endpoints = { hook: { method: "POST", op: "source", path: "/hook", readOnly: "no" } }; }), [{ file: "artifact.server.endpoints.hook.readOnly", message: "Endpoint readOnly must be a boolean." }]);
    assert.deepEqual(check((_, s) => { s.endpoints = { a: { method: "POST", op: "source", path: "/x" }, b: { method: "POST", op: "source", path: "/x" } }; }), [{ file: "artifact.server.endpoints.b", message: "Endpoints b and a both serve POST /x. Give one of them a different method or path." }]);
    assert.deepEqual(check((_, s) => { delete s.source; }), [{ file: "artifact.server.source", message: "artifact.server.source must carry the bundled server module as bundle, bundleHash, and a positive bytes count. Rebuild with nook deploy." }]);
    const tampered = Buffer.from("tampered");
    const source = (artifact.server as JsonRecord).source as JsonRecord;
    assert.deepEqual(check((_, s) => { (s.source as JsonRecord).bundle = tampered.toString("base64"); }), [
        { file: "artifact.server.source.bytes", message: `The server bundle is ${tampered.byteLength} bytes, but artifact.server.source.bytes says ${String(source.bytes)}. Rebuild with nook deploy.` },
        { file: "artifact.server.source.bundleHash", message: `The server bundle hashes to ${sha(tampered)}, but artifact.server.source.bundleHash says ${String(source.bundleHash)}. Rebuild with nook deploy.` }
    ]);
    const getterServer = clone(artifact) as JsonRecord;
    Object.defineProperty(getterServer, "server", { enumerable: true, get: () => artifact.server });
    assert.deepEqual(validateArtifact(getterServer), [{ file: "artifact.server", message: "Server definitions cannot use accessors." }]);
});

test("validateArtifact: favicon", async () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'/>";
    const { artifact } = await createArtifact({ app: notesApp(), ...workspace({ ...SOURCES, "favicon.svg": svg }) });
    const withFavicon = (favicon: unknown) => {
        const copy = clone(artifact) as JsonRecord;
        copy.favicon = favicon;
        return validateArtifact(copy);
    };
    const favicon = clone(artifact.favicon) as JsonRecord;
    assert.deepEqual(withFavicon("x"), [{ file: "artifact.favicon", message: "Artifact favicon must be a JSON object." }]);
    assert.deepEqual(withFavicon({ ...favicon, contentType: "image/png" }), [{ file: "artifact.favicon.contentType", message: "Artifact favicon content type must be image/svg+xml or image/x-icon." }]);
    assert.deepEqual(withFavicon({ ...favicon, routePath: "/favicon.ico" }), [{ file: "artifact.favicon.routePath", message: "Artifact favicon route path must match its content type." }]);
    assert.deepEqual(withFavicon({ ...favicon, sourcePath: "" }), [{ file: "artifact.favicon.sourcePath", message: "Artifact favicon source path must be a string." }]);
    assert.deepEqual(withFavicon({ ...favicon, bodyBase64: "!!" }), [{ file: "artifact.favicon.bodyBase64", message: "Artifact favicon body must be base64." }]);
    assert.deepEqual(withFavicon({ ...favicon, bytes: 1 }), [{ file: "artifact.favicon.bytes", message: "Artifact favicon byte count does not match artifact.favicon.bytes." }]);
    assert.deepEqual(withFavicon({ ...favicon, hash: "sha256:0" }), [{ file: "artifact.favicon.hash", message: "Artifact favicon hash does not match artifact.favicon.hash." }]);
});
