// `nook inspect`, `logs`, `db list|dump`: which credential goes to which
// origin, the URLs read, and printed output. The control API and deployed app
// are stand-ins.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo } from "node:net";
import { beforeEach, test } from "node:test";
import { API, APP_URL, authorization, json, requestLines, runNook, setAppBinding, writeSignInFile } from "./harness.ts";

const lookup = (fields: Record<string, unknown> = {}) => json({ appId: "app_1", url: APP_URL, ...fields });
const manifest = { appId: "app_1", runtimeVersion: "0.1.0" };

beforeEach(() => {
    setAppBinding();
    writeSignInFile({ [API]: "tok_dev" });
});

test("inspect <app-id> looks the app up and reads the manifest with the owner token", async () => {
    const full = {
        artifactHash: "sha256:abc",
        database: {
            apiVersion: 2,
            failedIndexes: [{ error: "too long", name: "by_title", state: "failed", table: "todos" }],
            indexes: [{ name: "by_owner", rowCount: 3, state: "ready", table: "todos" }],
            metrics: [{ bytesRead: 120, fullScan: false, index: "by_owner", rowsRead: 3, rowsReturned: 3 }, { fullScan: true, rowsReturned: 1 }],
            schemaHash: "sh_1"
        },
        appId: "app_1",
        domains: [{ hostname: "todo.app.test", kind: "nook_subdomain", primary: true, status: "active" }],
        endpoints: [{ method: "GET", name: "hook", path: "/hook", readOnly: true }],
        favicon: { hash: "sha256:fav", routePath: "/favicon.svg" },
        mutationDetails: [{ guards: [{ equalsAuth: "userId", field: "owner", operation: "insert", table: "todos" }], mode: "source", name: "add" }],
        mutations: [],
        queries: ["list"],
        runtimeVersion: "0.1.0",
        tools: { list: { args: { owner: { kind: "id", table: "users" }, limit: { kind: "number", optional: true } }, description: "List todos", kind: "query" } },
        updatedAt: "2026-02-01T00:00:00.000Z",
        url: APP_URL
    };
    const run = await runNook(["inspect", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${APP_URL}/__nook/manifest`]: json(full)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${API}/v1/apps/app_1`, `GET ${APP_URL}/__nook/manifest`]);
    assert.equal(authorization(run.requests[0]), "Bearer tok_dev");
    assert.equal(authorization(run.requests[1]), "Bearer tok_dev");
    assert.equal(run.stdout, [
        "App id:   app_1",
        `URL:      ${APP_URL}`,
        "Updated:  2026-02-01T00:00:00.000Z",
        "Runtime:  0.1.0",
        "Domains:  todo.app.test",
        "Artifact: sha256:abc",
        "Favicon:  /favicon.svg / sha256:fav",
        "Database: API v2 / sh_1",
        "  index todos.by_owner: ready (3 rows)",
        "  index todos.by_title: failed (too long)",
        "  read by_owner: returned=3 read=3 bytes=120",
        "  read direct: returned=1 read=0 bytes=0 full-scan",
        "Queries:  list",
        "Mutations: (none)",
        "Endpoints: GET /hook -> hook",
        "WebMCP tools:",
        "  list (query; owner: id(users), limit?: number): List todos",
        "Mutation runtime:",
        "  add: source (todos.insert:owner=auth.userId)",
        ""
    ].join("\n"));
});

test("signed-out inspect sends no credential and prints the sign-in hint", async () => {
    writeSignInFile({});
    const run = await runNook(["inspect", "app_other", "--api", API], {
        [`GET ${API}/v1/apps/app_other`]: lookup({ appId: "app_other", url: "https://other-app.stand-in.invalid" }),
        "GET https://other-app.stand-in.invalid/__nook/manifest": json({ error: "Unauthorized." }, 401)
    });
    assert.equal(run.exitCode, 1);
    assert.equal(authorization(run.requests[0]), null);
    assert.equal(authorization(run.requests[1]), null);
    assert.equal(run.stderr, `Reading /__nook/manifest from https://other-app.stand-in.invalid failed with HTTP 401: Unauthorized. Inspection needs an owner's credential. Run nook auth login --api ${API}, or set NOOK_TOKEN. Use --api ${API} for commands on this host.\n`);
});

test("a credential that may not inspect the app gets the owner hint, which names NOOK_TOKEN when the CLI sent it", async () => {
    setAppBinding("app_1");
    const run = await runNook(["inspect", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${APP_URL}/__nook/manifest`]: json({ error: "Forbidden." }, 403)
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.stderr, `Reading /__nook/manifest from ${APP_URL} failed with HTTP 403: Forbidden. Sign in as an owner who may do this: run nook auth login --api ${API}. Use --api ${API} for commands on this host.\n`);

    Object.assign(process.env, { NOOK_TOKEN: "tok_env", NOOK_TOKEN_API: API });
    let withToken;
    try {
        withToken = await runNook(["inspect", "app_1", "--api", API], {
            [`GET ${API}/v1/apps/app_1`]: lookup(),
            [`GET ${APP_URL}/__nook/manifest`]: json({ error: "Unauthorized." }, 401)
        });
    }
    finally {
        delete process.env.NOOK_TOKEN;
        delete process.env.NOOK_TOKEN_API;
    }
    assert.equal(authorization(withToken.requests[1]), "Bearer tok_env");
    assert.equal(withToken.stderr, `Reading /__nook/manifest from ${APP_URL} failed with HTTP 401: Unauthorized. The CLI sent NOOK_TOKEN, which it uses instead of any sign-in. Set NOOK_TOKEN to a working token from nook token create, or unset it to use nook auth login --api ${API}. Use --api ${API} for commands on this host.\n`);
});

test("logs <app-id> reads logs with the owner token", async () => {
    const run = await runNook(["logs", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${APP_URL}/__nook/logs`]: json([{ at: "2026-02-01T00:00:00.000Z", data: null, level: "info", message: "hi" }])
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${API}/v1/apps/app_1`, `GET ${APP_URL}/__nook/logs`]);
    assert.equal(authorization(run.requests[1]), "Bearer tok_dev");
    assert.equal(run.stdout, `${JSON.stringify([{ at: "2026-02-01T00:00:00.000Z", data: null, level: "info", message: "hi" }], null, 2)}\n`);
});

test("a URL target gets the owner token only when the lookup confirms it is the bound app", async () => {
    setAppBinding("app_1");
    const confirmed = await runNook(["db", "list", `${APP_URL}/`, "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${APP_URL}/__nook/db/tables`]: json({ counts: { todos: 2 }, database: null, tables: ["todos"] })
    });
    assert.equal(confirmed.exitCode, 0, confirmed.stderr);
    assert.deepEqual(requestLines(confirmed.requests), [`GET ${API}/v1/apps/app_1`, `GET ${APP_URL}/__nook/db/tables`]);
    assert.equal(authorization(confirmed.requests[1]), "Bearer tok_dev");
    assert.deepEqual(JSON.parse(confirmed.stdout), { counts: { todos: 2 }, database: null, tables: ["todos"] });

    const elsewhere = "https://elsewhere.stand-in.invalid";
    const unconfirmed = await runNook(["db", "dump", elsewhere, "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${elsewhere}/__nook/db`]: json({ database: null, tables: {}, truncated: false })
    });
    assert.equal(unconfirmed.exitCode, 0, unconfirmed.stderr);
    assert.deepEqual(requestLines(unconfirmed.requests), [`GET ${API}/v1/apps/app_1`, `GET ${elsewhere}/__nook/db`]);
    assert.equal(authorization(unconfirmed.requests[1]), null);

    // Signing in would not help here: the CLI holds a credential but does not send it to an unconfirmed URL.
    const refused = await runNook(["db", "dump", elsewhere, "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${elsewhere}/__nook/db`]: json({ error: "Unauthorized." }, 401)
    });
    assert.equal(refused.stderr, `Reading /__nook/db from ${elsewhere} failed with HTTP 401: Unauthorized. The CLI sends its credential only with an app id, or with the URL of the app named in this directory's nook.json. Pass the app id instead of the URL. Use --api ${API} for commands on this host.\n`);
});

test("inspect refuses --query instead of reading the query name as an app id", async () => {
    for (const args of [["--query", "list"], ["--query=list"], ["app_1", "--api", API, "--query", "list"]]) {
        const run = await runNook(["inspect", ...args]);
        assert.equal(run.exitCode, 1);
        assert.equal(run.stderr, "nook inspect has no --query option: no server reports how a query runs. nook inspect lists the app's queries.\n");
        assert.deepEqual(run.requests, []);
    }
});

test("inspect --usage prints today's counters, and only the limits the server reports", async () => {
    setAppBinding("app_1");
    const today = new Date().toISOString().slice(0, 10);
    const usage = {
        limits: { stateBytes: 2048, stateRows: 500 },
        state: { stateBytes: 120, stateRows: 3 },
        usage: [
            { bucket: "requests", count: 4, windowStart: `${today}T00:00:00.000Z` },
            { bucket: "requests", count: 9, windowStart: "2020-01-01T00:00:00.000Z" },
            { bucket: "mutations", count: 2, windowStart: `${today}T00:00:00.000Z` }
        ]
    };
    const run = await runNook(["inspect", "app_1", "--api", API, "--usage"], {
        [`GET ${API}/v1/apps/app_1`]: lookup(),
        [`GET ${APP_URL}/__nook/usage`]: json(usage)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(authorization(run.requests[1]), "Bearer tok_dev");
    assert.equal(run.stdout, [
        "Stored rows:  3 of 500",
        "Stored bytes: 120 of 2048",
        `Requests:     4 on ${today} (UTC), since the app last started`,
        `Mutations:    2 on ${today} (UTC), since the app last started`,
        ""
    ].join("\n"));
});

test("with no target the commands read the local dev server on --port without credentials", async () => {
    const local = "http://localhost:4123";
    const run = await runNook(["inspect", "--port", "4123", "--json"], {
        [`GET ${local}/__nook/manifest`]: json(manifest)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${local}/__nook/manifest`]);
    assert.equal(authorization(run.requests[0]), null);

    // logs and db print the dev server's body as it came.
    const logs = await runNook(["logs", "--port", "4123"], { [`GET ${local}/__nook/logs`]: () => new Response("[]") });
    assert.equal(logs.stdout, "[]\n");

    const down = await runNook(["db", "list", "--port", "4123"], {
        [`GET ${local}/__nook/db/tables`]: () => { throw new TypeError("fetch failed"); }
    });
    assert.equal(down.exitCode, 1);
    assert.equal(down.stderr, "No Nook dev server answered on http://localhost:4123. Start one with nook dev --port 4123, or pass an app id to read a deployed app instead.\n");

    const failing = await runNook(["db", "dump", "--port", "4123"], { [`GET ${local}/__nook/db`]: () => new Response("nope", { status: 500 }) });
    assert.equal(failing.stderr, "The dev server on port 4123 answered 500 for /__nook/db. Confirm the dev server is running the app you expect, then run the command again.\n");
});

test("lookup failures name the app", async () => {
    const notFound = await runNook(["inspect", "app_x", "--api", API], {
        [`GET ${API}/v1/apps/app_x`]: json({ error: "Not found." }, 404)
    });
    assert.equal(notFound.exitCode, 1);
    assert.equal(notFound.stderr, `Looking up app app_x failed with HTTP 404: Not found. Use --api ${API} for commands on this host.\n`);

    const noUrl = await runNook(["inspect", "app_x", "--api", API], {
        [`GET ${API}/v1/apps/app_x`]: json({ appId: "app_x" })
    });
    assert.equal(noUrl.stderr, "The server's record of app app_x has no appId or url, so there is nothing to inspect. Redeploy with nook deploy, or pass the app URL directly.\n");

    const unknown = await runNook(["db", "nope"]);
    assert.equal(unknown.stderr, "Unknown db subcommand: nope. Expected list, dump, or export.\n");
});

test("a server on this machine serves app routes through a Host header when the app hostname does not resolve", async () => {
    // Loopback stand-in of a server on this machine: it records the replayed request.
    const seen: { headers: IncomingHttpHeaders; url: string | undefined }[] = [];
    const server = createServer((request, response) => {
        seen.push({ headers: request.headers, url: request.url });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(manifest));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const localApi = `http://localhost:${(server.address() as AddressInfo).port}`;
    try {
        writeSignInFile({ [localApi]: "tok_local" });
        setAppBinding("app_1");
        const run = await runNook(["inspect", "app_1", "--api", localApi, "--json"], {
            [`GET ${localApi}/v1/apps/app_1`]: lookup({ url: "http://dep-1.app.localhost:9" }),
            "GET http://dep-1.app.localhost:9/__nook/manifest": () => { throw new TypeError("fetch failed"); }
        });
        assert.equal(run.exitCode, 0, run.stderr);
        assert.deepEqual(JSON.parse(run.stdout), manifest);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].url, "/__nook/manifest");
        assert.equal(seen[0].headers.host, "dep-1.app.localhost:9");
        assert.equal(seen[0].headers.authorization, "Bearer tok_local");
    }
    finally {
        server.close();
    }
});
