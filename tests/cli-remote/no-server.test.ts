// With a clean HOME, no NOOK_* variables and no --api, every command that needs
// the Nook server stops before opening any connection and says how to name one.
// The work dir is a bound app, as in a fresh checkout, so `nook.json` alone
// must not be enough to reach a server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedTargets } from "../helpers/guard.ts";
import { APP_URL, fixtureApp, json, requestLines, runNook, setAppBinding, workDir, writeFiles } from "./harness.ts";

const KEY = `public/${"0".repeat(32)}`;
const NO_SERVER = "No Nook server is configured. Pass --api <url>, set NOOK_API=<url>, or sign in once with nook auth login --api <url> so later commands use that server.\n";

writeFiles(workDir, { ...fixtureApp, "notes.txt": "hello" });
setAppBinding("app_1");

const commands = [
    ["deploy"],
    ["apps", "list"],
    ["apps", "archive", "app_1"],
    ["apps", "restore", "app_1"],
    ["apps", "terminate", "app_1", "--yes"],
    ["auth", "login"],
    ["auth", "status"],
    ["auth", "logout"],
    ["token", "create", "--name", "ci"],
    ["token", "list"],
    ["token", "revoke", "tok_1"],
    ["domains", "add", "app.example.com"],
    ["domains", "list"],
    ["domains", "remove", "app.example.com"],
    ["inspect", "app_1"],
    ["db", "list", "app_1"],
    ["db", "dump", "app_1"],
    ["db", "export", "app_1"],
    ["logs", "app_1"],
    ["storage", "list", "app_1"],
    ["storage", "get", KEY, "app_1"],
    ["storage", "put", "notes.txt", "app_1"],
    ["check-proxy"],
    ["storage", "delete", KEY, "app_1"]
];

for (const argv of commands) {
    test(`nook ${argv.join(" ")} fails with the configuration error and connects nowhere`, async () => {
        const run = await runNook(argv);
        assert.ok(run.stderr.includes(NO_SERVER), run.stderr);
        assert.equal(run.exitCode, 1);
        assert.deepEqual(run.requests, []);
        assert.deepEqual(blockedTargets, []);
    });
}

test("an app URL target needs no server and skips the app lookup the binding would trigger", async () => {
    const run = await runNook(["logs", APP_URL], { [`GET ${APP_URL}/__nook/logs`]: json([]) });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${APP_URL}/__nook/logs`]);
    assert.equal(run.requests[0]?.headers.get("authorization"), null);
});
