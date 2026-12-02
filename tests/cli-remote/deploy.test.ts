import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { API, APP_URL, NOOK_VERSION, authorization, json, makeApp, requestLines, runNook, setAppBinding, writeSignInFile } from "./harness.ts";
import type { RecordedRequest } from "../helpers/fetch.ts";

function deployResponse(fields: Record<string, unknown>): Record<string, unknown> {
    return {
        updatedAt: "2026-02-01T00:00:00.000Z",
        url: APP_URL,
        ...fields
    };
}
function body(request: RecordedRequest): Record<string, unknown> & { artifact: Record<string, unknown> } {
    return JSON.parse(request.body);
}

beforeEach(() => {
    writeSignInFile({});
});

test("signed-out deploy stops before building with a sign-in error", async () => {
    // Missing server/index.ts would fail a build, proving auth is checked first.
    const empty = makeApp();
    const broken = makeApp({ "server/index.ts": "export const broken = ;\n" });
    const run = await runNook(["deploy", broken, "--api", API]);
    assert.equal(run.exitCode, 1);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stderr, `nook deploy needs an owner's credential for ${API}. Run nook auth login --api ${API}, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api ${API}.\n`);
    assert.ok(!existsSync(join(empty, "nook.json")));
});

test("signed-in deploy creates an app, sends server env as replace, and writes nook.json", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const app = makeApp({ ".env.nook.server": "# comment\nAPI_KEY=one\nexport OTHER=\"two\"\n" });
    const response = deployResponse({ appId: "app_owned" });
    const run = await runNook(["deploy", app, "--api", API], {
        [`POST ${API}/v1/apps`]: json(response)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`POST ${API}/v1/apps`]);
    const [create] = run.requests;
    assert.equal(authorization(create), "Bearer tok_dev");
    assert.equal(create.headers.get("content-type"), "application/json");
    const sent = body(create);
    assert.deepEqual(Object.keys(sent), ["artifact", "clientBundle", "clientVersion", "serverEnv"]);
    assert.equal(sent.clientVersion, NOOK_VERSION);
    assert.equal(sent.artifact.format, "nook.artifact.v2");
    assert.equal(typeof sent.clientBundle, "string");
    assert.deepEqual(sent.serverEnv, { mode: "replace", values: { API_KEY: "one", OTHER: "two" } });
    assert.equal(readFileSync(join(app, "nook.json"), "utf8"), "{\n  \"appId\": \"app_owned\"\n}\n");
    assert.equal(run.stdout, [
        "Created app.",
        "",
        `App:        ${APP_URL}`,
        "Updated:    2026-02-01T00:00:00.000Z",
        "Inspect:    nook inspect app_owned",
        "",
        "Server env: 2 synced",
        "  API_KEY",
        "  OTHER",
        ""
    ].join("\n"));
});

test("signed-in --json prints the deploy response and synced server env keys", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const response = deployResponse({ appId: "app_owned" });
    const plain = await runNook(["deploy", makeApp(), "--api", API, "--json"], {
        [`POST ${API}/v1/apps`]: json(response)
    });
    assert.equal(plain.exitCode, 0, plain.stderr);
    assert.deepEqual(JSON.parse(plain.stdout), response);
    assert.deepEqual(Object.keys(body(plain.requests[0])), ["artifact", "clientBundle", "clientVersion"]);

    const withEnv = await runNook(["deploy", makeApp({ ".env.nook.server": "B=2\nA=1\n" }), "--api", API, "--json"], {
        [`POST ${API}/v1/apps`]: json(response)
    });
    assert.equal(withEnv.exitCode, 0, withEnv.stderr);
    assert.deepEqual(JSON.parse(withEnv.stdout), { ...response, serverEnv: { keys: ["A", "B"], mode: "replace", synced: true } });
});

test("a bound app updates the app with PUT, keeping the server env when there is no env file, and forwarding --delete-table", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const app = makeApp();
    setAppBinding("app_bound", app);
    const response = deployResponse({ appId: "app_bound" });
    const run = await runNook(["deploy", app, "--api", API, "--delete-table", "archived=12", "--delete-table=old=3"], {
        [`PUT ${API}/v1/apps/app_bound`]: json(response)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`PUT ${API}/v1/apps/app_bound`]);
    const [update] = run.requests;
    assert.equal(authorization(update), "Bearer tok_dev");
    const sent = body(update);
    assert.deepEqual(Object.keys(sent), ["artifact", "clientBundle", "clientVersion", "deleteTables"]);
    assert.deepEqual(sent.deleteTables, [{ table: "archived", rowCount: 12 }, { table: "old", rowCount: 3 }]);
    assert.equal(run.stdout, [
        "Updated app.",
        "",
        `App:        ${APP_URL}`,
        "Updated:    2026-02-01T00:00:00.000Z",
        "Inspect:    nook inspect app_bound",
        ""
    ].join("\n"));

    const withEnv = makeApp({ ".env.nook.server": "KEY=value\n" });
    setAppBinding("app_bound", withEnv);
    const replaced = await runNook(["deploy", withEnv, "--api", API, "--json"], {
        [`PUT ${API}/v1/apps/app_bound`]: json(response)
    });
    assert.equal(replaced.exitCode, 0, replaced.stderr);
    assert.deepEqual(body(replaced.requests[0]).serverEnv, { mode: "replace", values: { KEY: "value" } });
});

test("a bound app refuses to deploy when signed out before building or sending any request", async () => {
    const app = makeApp({ "server/index.ts": "export const broken = ;\n" });
    setAppBinding("app_bound", app);
    const run = await runNook(["deploy", app, "--api", API]);
    assert.equal(run.exitCode, 1);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stderr, `Updating app app_bound needs an owner's credential for ${API}. Run nook auth login --api ${API}, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api ${API}.\n`);
});

test("--delete-table without a bound app is refused and nothing is created", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const run = await runNook(["deploy", makeApp(), "--api", API, "--delete-table", "archived=12"]);
    assert.equal(run.exitCode, 1);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stderr, "--delete-table needs an app that was deployed before. No app was created.\n");
});

test("deploy argument errors", async () => {
    const cases: [string[], string][] = [
        [["deploy", "--delete-table", "archived=0"], "--delete-table needs TABLE=COUNT, for example --delete-table archived=12.\n"],
        [["apps", "list", "--delete-table", "a=1"], "Unknown option --delete-table. Run nook help to list the options.\n"],
        [["deploy", "--force"], "Unknown deploy option: --force. nook deploy takes --json, --api <url>, and --delete-table TABLE=COUNT.\n"],
        [["deploy", "--api", "http://api.stand-in.invalid"], "--api got \"http://api.stand-in.invalid\", which is not a bare origin. Pass an HTTPS origin with no credentials, path, query, or fragment, like --api https://api.example.com. HTTP is allowed only for localhost.\n"]
    ];
    for (const [argv, stderr] of cases) {
        const run = await runNook(argv);
        assert.equal(run.exitCode, 1, argv.join(" "));
        assert.equal(run.stderr, stderr, argv.join(" "));
        assert.deepEqual(run.requests, []);
    }
});
