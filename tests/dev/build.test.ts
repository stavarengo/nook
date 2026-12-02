import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureFiles, loadInWorkspace, workspace, writeApp } from "./helpers.ts";

const { buildApp, isBareSpecifier, packageDir, readAppServerEnv } = await loadInWorkspace(() => import("../../dist/cli/build.js"));
const { DiagnosticsError } = await import("../../dist/artifact/index.js");
const { MemorySourceStore } = await import("../../dist/source-store.js");

const rebuildRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const minimalServer = `import { app } from "nook/server";
export default app({ name: "Minimal" });
`;
const minimalClient = "export function App() { return <p>hi</p>; }\n";

function minimal(extra: Record<string, string> = {}): Record<string, string> {
    return { "client/index.tsx": minimalClient, "server/index.ts": minimalServer, ...extra };
}

async function buildError(files: Record<string, string>, mode: "development" | "production" = "development"): Promise<unknown> {
    try {
        await buildApp({ appDir: writeApp(files), appId: "errors", mode });
    }
    catch (error) {
        return error;
    }
    assert.fail("expected the build to fail");
}

async function buildMessage(files: Record<string, string>): Promise<string> {
    const error = await buildError(files);
    assert.ok(error instanceof Error);
    return error.message;
}

test("packageDir is the package root, so nook/* resolves to this package", () => {
    assert.equal(packageDir, rebuildRoot);
});

test("isBareSpecifier tells package names from paths", () => {
    assert.equal(isBareSpecifier("preact"), true);
    assert.equal(isBareSpecifier("nook/server"), true);
    assert.equal(isBareSpecifier("./lib"), false);
    assert.equal(isBareSpecifier("../lib"), false);
    assert.equal(isBareSpecifier("/server/lib"), false);
    assert.equal(isBareSpecifier("C:/lib"), false);
});

test("a development build writes the server and client bundles and reports the app", async () => {
    const dir = writeApp(fixtureFiles());
    const build = await buildApp({ appDir: dir, appId: "outputs", mode: "development" });
    const buildDir = join(workspace, ".nook/build/outputs");
    assert.equal(build.buildDir, buildDir);
    assert.equal(build.serverOut, join(buildDir, "server.mjs"));
    assert.equal(build.clientOut, join(buildDir, "client.js"));
    assert.equal(build.clientStyles, "bundled");
    assert.deepEqual(build.serverInputs, ["server/index.ts", "server/lib.ts"]);
    assert.deepEqual(build.env, {});
    assert.equal(build.favicon, null);
    assert.deepEqual(build.tools, {});
    assert.deepEqual(build.warnings, []);
    assert.equal(build.app.name, "Dev Fixture");
    assert.deepEqual(Object.keys(build.app.queries ?? {}).sort(), ["fail", "greeting", "list", "whoami"]);

    const server = readFileSync(build.serverOut, "utf8");
    assert.match(server, /toUpperCase/, "the relative server import is bundled");
    assert.match(server, /sourceMappingURL=data:application\/json;base64,/);

    const client = readFileSync(build.clientOut, "utf8");
    const [firstLine] = client.split("\n");
    assert.ok(firstLine?.startsWith(`{const style=document.createElement("style");style.textContent=`));
    assert.ok(firstLine?.endsWith("document.head.appendChild(style);}"));
    assert.match(firstLine ?? "", /\.p-2/);
    assert.match(firstLine ?? "", /\.text-red-500/);
    assert.match(client, /Hello/);
    assert.match(client, /getElementById\("app"\)/);
    const mapComment = client.match(/\n\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\n$/);
    assert.ok(mapComment, "development client builds carry an inline index source map");
    const map = JSON.parse(Buffer.from(mapComment[1] ?? "", "base64").toString("utf8"));
    assert.equal(map.version, 3);
    assert.deepEqual(map.sections[0].offset, { line: 1, column: 0 });
    assert.ok(map.sections[0].map.sources.some((source: string) => source.includes("client/index.tsx")));
});

test("a production build minifies the client and drops its source map", async () => {
    const build = await buildApp({ appDir: writeApp(fixtureFiles()), appId: "production" });
    const client = readFileSync(build.clientOut, "utf8");
    assert.doesNotMatch(client, /sourceMappingURL/);
    assert.equal(client.split("\n/*!")[0].trimEnd().split("\n").length, 2, "style line plus one minified bundle line before the licence notices");
    assert.ok(existsSync(build.serverOut));
});

test("a build from a source store leaves the caller's store untouched", async () => {
    const store = new MemorySourceStore(new Map(Object.entries(minimal())));
    const build = await buildApp({ appDir: workspace, sourceStore: store, appId: "store", mode: "development" });
    assert.equal(build.app.name, "Minimal");
    assert.equal(store.hasFile("__nook/client-entry.tsx"), false);
    assert.equal(build.sourceStore.hasFile("__nook/client-entry.tsx"), true);
    assert.notEqual(build.sourceStore, store);
});

test("handler tool options reach the build and the client bundle", async () => {
    const server = `import { app, query, string } from "nook/server";
export default app({
  name: "Tools",
  queries: {
    search: query(async (_ctx, args) => args.term, { tool: { description: "Search notes.", args: { term: string() } } })
  }
});
`;
    const build = await buildApp({ appDir: writeApp(minimal({ "server/index.ts": server })), appId: "tools", mode: "development" });
    assert.deepEqual(build.tools, { search: { args: { term: { kind: "string" } }, description: "Search notes.", kind: "query" } });
    const client = readFileSync(build.clientOut, "utf8");
    assert.ok(client.startsWith(`globalThis.__NOOK_TOOLS__=${JSON.stringify(build.tools)};{const style=`));
});

test("a favicon.svg at the app root is resolved with its hash", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>`;
    const build = await buildApp({ appDir: writeApp(minimal({ "favicon.svg": svg })), appId: "favicon", mode: "development" });
    assert.deepEqual(build.favicon, {
        bodyBase64: Buffer.from(svg).toString("base64"),
        bytes: Buffer.byteLength(svg),
        contentType: "image/svg+xml",
        hash: `sha256:${createHash("sha256").update(svg).digest("hex")}`,
        routePath: "/favicon.svg",
        sourcePath: "favicon.svg"
    });
});

test("missing entries fail with clear guidance", async () => {
    assert.equal(await buildMessage({ "client/index.tsx": minimalClient }), `Missing the app server entry. Create server/index.ts that default-exports app({ name, schema, queries, mutations }) from "nook/server". To start from the starter app in an empty directory, run nook init.`);
    assert.equal(await buildMessage({ "server/index.ts": minimalServer }), "Missing the app client entry. Create client/index.tsx that exports a component named App.");
});

test("server/index.js is accepted as the server entry", async () => {
    const build = await buildApp({ appDir: writeApp({ "client/index.tsx": minimalClient, "server/index.js": minimalServer }), appId: "js-entry", mode: "development" });
    assert.deepEqual(build.serverInputs, ["server/index.js"]);
});

test("an import that matches no app file fails with the resolver message", async () => {
    const message = await buildMessage(minimal({ "server/index.ts": `import "./missing";\n${minimalServer}` }));
    assert.ok(message.includes("Unable to resolve the import server/missing. Nothing in this app matches it, with or without a .ts, .tsx, .js, .jsx, .json, or /index extension. Create the file, or fix the path to point at one that exists."), message);
});

test("a relative import resolves through the extension and index candidates", async () => {
    const server = `import { app } from "nook/server";
import { label } from "../shared/names";
import data from "./data.json";
export default app({ name: label + data.suffix });
`;
    const build = await buildApp({
        appDir: writeApp(minimal({ "server/index.ts": server, "shared/names/index.ts": `export const label = "Shared";\n`, "server/data.json": `{"suffix":" Name"}` })),
        appId: "resolve",
        mode: "development"
    });
    assert.equal(build.app.name, "Shared Name");
    assert.deepEqual(build.serverInputs, ["server/data.json", "server/index.ts", "shared/names/index.ts"]);
});

test("npm packages and Node built-ins are rejected per target", async () => {
    const serverNpm = await buildMessage(minimal({ "server/index.ts": `import "left-pad";\n${minimalServer}` }));
    assert.ok(serverNpm.includes("left-pad is an npm package, and a Nook app cannot install one. Import a relative file from this app instead, or use nook/server."), serverNpm);
    const clientNpm = await buildMessage(minimal({ "client/index.tsx": `import "left-pad";\n${minimalClient}` }));
    assert.ok(clientNpm.includes("left-pad is an npm package, and a Nook app cannot install one. Import a relative file from this app instead, or use nook/client, preact, preact/hooks, preact/jsx-dev-runtime, preact/jsx-runtime."), clientNpm);
    const serverBuiltin = await buildMessage(minimal({ "server/index.ts": `import "node:fs";\n${minimalServer}` }));
    assert.ok(serverBuiltin.includes("node:fs is a Node built-in, and Nook server modules do not run on Node. Remove the import and use the Nook server API from nook/server instead."), serverBuiltin);
    const clientBuiltin = await buildMessage(minimal({ "client/index.tsx": `import "fs";\n${minimalClient}` }));
    assert.ok(clientBuiltin.includes("fs is a Node built-in, and Nook client modules do not run on Node. Remove the import and use the Nook client API from nook/client instead."), clientBuiltin);
});

test("a server entry without an app default export is rejected", async () => {
    const message = await buildMessage(minimal({ "server/index.ts": "export default { name: \"plain\" };\n" }));
    assert.equal(message, `server/index.ts does not default-export an app. Change its default export to app({ name, schema, queries, mutations }) imported from "nook/server".`);
});

test("development builds reject banned server code before it runs or reaches disk", async () => {
    const server = `import { app } from "nook/server";
(globalThis as Record<string, unknown>).__devScanRan = true;
export default app({ name: "Banned" });
`;
    const error = await buildError(minimal({ "server/index.ts": server }));
    assert.ok(error instanceof DiagnosticsError);
    assert.deepEqual(error.diagnostics, [{
        file: "server/index.ts",
        message: "globalThis is not available in app server code. Keep state in the database through ctx.db instead of on a global."
    }]);
    assert.equal((globalThis as Record<string, unknown>).__devScanRan, undefined, "the rejected bundle was never imported");
    assert.equal(existsSync(join(workspace, ".nook/build/errors/server.mjs")), false, "the rejected bundle was never written");

    const evalError = await buildError(minimal({ "server/index.ts": `import { app, query } from "nook/server";\nexport default app({ name: "E", queries: { run: query(async () => eval("1")) } });\n` }));
    assert.ok(evalError instanceof DiagnosticsError);
    assert.equal(evalError.message, "eval is not available in app server code. Write the logic out as normal code.");
});

test("production builds, which nook build and nook deploy run, also reject banned server code before it runs or reaches disk", async () => {
    const server = `import { app } from "nook/server";
(globalThis as Record<string, unknown>).__prodScanRan = true;
export default app({ name: "Banned" });
`;
    const error = await buildError(minimal({ "server/index.ts": server }), "production");
    assert.ok(error instanceof DiagnosticsError);
    assert.equal(error.message, "globalThis is not available in app server code. Keep state in the database through ctx.db instead of on a global.");
    assert.equal((globalThis as Record<string, unknown>).__prodScanRan, undefined, "the rejected bundle was never imported");
    assert.equal(existsSync(join(workspace, ".nook/build/errors/server.mjs")), false, "the rejected bundle was never written");
});

test("production builds report no warnings, and allow what a deploy allows", async () => {
    const server = `import { app, query } from "nook/server";\nexport default app({ name: "Prod", queries: { run: query(async () => (await fetch("https://example.test")).status) } });\n`;
    const build = await buildApp({ appDir: writeApp(minimal({ "server/index.ts": server })), appId: "prod-scan" });
    assert.equal(build.app.name, "Prod");
    assert.deepEqual(build.warnings, []);
});

test("unindexed database calls are warnings in development builds, and outbound fetch, which deploys allow, is not one", async () => {
    const server = `import { app, query } from "nook/server";
export default app({
  name: "Warnings",
  queries: {
    remote: query(async () => (await fetch("http://127.0.0.1:9/")).status),
    unindexed: query(async (ctx) => ctx.db.notes.where())
  }
});
`;
    const build = await buildApp({ appDir: writeApp(minimal({ "server/index.ts": server })), appId: "warnings", mode: "development" });
    assert.deepEqual(build.warnings, [
        { file: "server/index.ts", message: "where() reads the whole table and throws when it runs. Declare an index and use withIndex()." }
    ]);
});

test(".env.nook.server is parsed into the build env", async () => {
    const env = [
        "# local secrets",
        "",
        `GREETING="hello world"`,
        "export TOKEN='abc'",
        "  PLAIN=value with spaces  ",
        "EMPTY=",
        `ONE_QUOTE="`
    ].join("\r\n");
    const build = await buildApp({ appDir: writeApp(minimal({ ".env.nook.server": env })), appId: "env", mode: "development" });
    assert.deepEqual(build.env, { EMPTY: "", GREETING: "hello world", ONE_QUOTE: `"`, PLAIN: "value with spaces", TOKEN: "abc" });
});

test("readAppServerEnv reports bad lines and reserved names", async () => {
    assert.deepEqual(await readAppServerEnv(new MemorySourceStore()), {});
    const badLine = new MemorySourceStore(new Map([[".env.nook.server", "OK=1\nnot an assignment\n"]]));
    await assert.rejects(readAppServerEnv(badLine), { message: ".env.nook.server line 2 is not a variable assignment. Write one KEY=value pair per line, or start the line with # to comment it out." });
    const reserved = new MemorySourceStore(new Map([[".env.nook.server", "NOOK_SECRET=x\n"]]));
    await assert.rejects(readAppServerEnv(reserved), { message: ".env.nook.server.NOOK_SECRET uses the reserved NOOK_ prefix." });
});
