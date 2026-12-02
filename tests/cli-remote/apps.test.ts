import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { API, APP_URL, authorization, json, requestLines, runNook, writeSignInFile } from "./harness.ts";

beforeEach(() => {
    writeSignInFile({});
});

test("apps list prints one row per app with the owner token", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const run = await runNook(["apps", "list", "--api", API], {
        [`GET ${API}/v1/me/apps`]: json({ apps: [{ appId: "app_1", name: "Todo", status: "active", url: APP_URL }, { appId: "app_2", name: "Old", status: "archived", url: "https://old.stand-in.invalid" }] })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(authorization(run.requests[0]), "Bearer tok_dev");
    assert.equal(run.stdout, `active      app_1  Todo  ${APP_URL}\narchived    app_2  Old  https://old.stand-in.invalid\n`);

    const empty = await runNook(["apps", "list", "--api", API], { [`GET ${API}/v1/me/apps`]: json({ apps: [] }) });
    assert.equal(empty.stdout, "No apps.\n");
});

test("apps list needs an owner's credential", async () => {
    const run = await runNook(["apps", "list", "--api", API]);
    assert.equal(run.exitCode, 1);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stderr, `Not authenticated for ${API}. Run nook auth login --api ${API}, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api ${API}.\n`);
});

const retainedAfterTermination = "Its data, files, log, server environment, hostnames and stored versions are kept until the server's operator deletes them with nook admin purge app_1.";

test("apps terminate without --yes asks for confirmation and sends nothing", async () => {
    writeSignInFile({ [API]: "tok_dev", "https://other.example.test": "tok_other" });
    const run = await runNook(["apps", "terminate", "app_1", "--api", API]);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(run.requests, []);
    assert.equal(run.stdout, [
        "Terminate app app_1? This stops the deployed app from serving traffic and prevents further updates.",
        retainedAfterTermination,
        `Re-run with --yes to confirm: nook apps terminate app_1 --yes --api ${API}`,
        ""
    ].join("\n"));

    // Without --api, two saved sign-ins are ambiguous, and a single one picks the server the hint names.
    const ambiguous = await runNook(["apps", "terminate", "app_1"]);
    assert.equal(ambiguous.exitCode, 1);
    assert.equal(ambiguous.stderr, `You are signed in to several Nook servers (${API}, https://other.example.test), so this command does not know which one to use. Pass --api <url> or set NOOK_API=<url>.\n`);
    writeSignInFile({ [API]: "tok_dev" });
    const onSaved = await runNook(["apps", "terminate", "app_1"]);
    assert.deepEqual(onSaved.requests, []);
    assert.ok(onSaved.stdout.endsWith(`Re-run with --yes to confirm: nook apps terminate app_1 --yes --api ${API}\n`), onSaved.stdout);

    const asJson = await runNook(["apps", "terminate", "app_1", "--api", API, "--json"]);
    assert.deepEqual(JSON.parse(asJson.stdout), {
        appId: "app_1",
        requiresConfirmation: true,
        retained: ["data", "files", "log", "server environment", "hostnames", "stored versions"],
        stops: ["serving traffic", "updates"]
    });
});

test("apps terminate checks sign-in before asking for confirmation", async () => {
    const run = await runNook(["apps", "terminate", "app_1", "--api", API]);
    assert.equal(run.exitCode, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^Not authenticated for /);
});

test("apps terminate --yes, archive and restore POST to the owner routes", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const routes = {
        [`POST ${API}/v1/me/apps/app_1/terminate`]: json({ appId: "app_1", status: "terminated" }),
        [`POST ${API}/v1/me/apps/app_1/archive`]: json({ appId: "app_1", status: "archived" }),
        [`POST ${API}/v1/me/apps/app_1/restore`]: json({ appId: "app_1", status: "active" })
    };
    const terminate = await runNook(["apps", "terminate", "app_1", "--yes", "--api", API], routes);
    assert.equal(terminate.exitCode, 0, terminate.stderr);
    assert.deepEqual(requestLines(terminate.requests), [`POST ${API}/v1/me/apps/app_1/terminate`]);
    assert.equal(authorization(terminate.requests[0]), "Bearer tok_dev");
    assert.equal(terminate.stdout, `Terminated app app_1. The app no longer serves traffic and cannot be updated.\n${retainedAfterTermination}\n`);

    const terminateJson = await runNook(["apps", "terminate", "app_1", "--yes", "--json", "--api", API], routes);
    assert.deepEqual(JSON.parse(terminateJson.stdout), { appId: "app_1", status: "terminated" });

    const archive = await runNook(["apps", "archive", "app_1", "--api", API], routes);
    assert.deepEqual(requestLines(archive.requests), [`POST ${API}/v1/me/apps/app_1/archive`]);
    assert.equal(archive.stdout, [
        "Archived app app_1. The app no longer serves traffic.",
        "Its data, files, log, server environment, hostnames and stored versions are kept.",
        `Restore it with: nook apps restore app_1 --api ${API}`,
        ""
    ].join("\n"));

    const restore = await runNook(["apps", "restore", "app_1", "--api", API], routes);
    assert.deepEqual(requestLines(restore.requests), [`POST ${API}/v1/me/apps/app_1/restore`]);
    assert.equal(restore.stdout, "Restored app app_1. The app can serve traffic again.\n");
});

test("an owner route failure prints the server reason and the --api hint", async () => {
    writeSignInFile({ [API]: "tok_dev" });
    const run = await runNook(["apps", "archive", "app_1", "--api", API], {
        [`POST ${API}/v1/me/apps/app_1/archive`]: json({ error: "Not your app." }, 403)
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.stderr, `Archiving app app_1 failed with HTTP 403: Not your app. Use --api ${API} for commands on this host.\n`);

    const missingId = await runNook(["apps", "restore", "--api", API]);
    assert.equal(missingId.exitCode, 1);
    assert.equal(missingId.stderr, "Expected an app id: nook apps restore <app-id>.\n");
    assert.match(missingId.stdout, /^nook\n\nUsage:\n/);
});
