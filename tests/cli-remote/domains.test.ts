// `nook domains add|list|remove` against a control API stand-in.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { API, authorization, json, requestLines, runNook, setAppBinding, writeSignInFile } from "./harness.ts";

const DOMAINS = `${API}/v1/apps/app_1/domains`;

beforeEach(() => {
    setAppBinding("app_1");
    writeSignInFile({ [API]: "tok_dev" });
});

test("domains add normalizes the hostname, posts it with the owner token, and prints the result", async () => {
    const run = await runNook(["domains", "add", "App.Example.COM.", "--api", API], {
        [`POST ${DOMAINS}`]: json({ appId: "app_1", hostname: "app.example.com", url: "https://app.example.com" })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`POST ${DOMAINS}`]);
    const [post] = run.requests;
    assert.equal(authorization(post), "Bearer tok_dev");
    assert.equal(post.headers.get("content-type"), "application/json");
    assert.equal(post.body, "{\"hostname\":\"app.example.com\"}");
    assert.equal(run.stdout, "Registered domain.\nDomain: https://app.example.com\nApp id: app_1\n");

    const asJson = await runNook(["domains", "add", "todo.app.test", "--api", API, "--json"], {
        [`POST ${DOMAINS}`]: json({ appId: "app_1", hostname: "todo.app.test", url: "https://todo.app.test" })
    });
    assert.equal(asJson.exitCode, 0, asJson.stderr);
    assert.deepEqual(JSON.parse(asJson.stdout), { appId: "app_1", hostname: "todo.app.test", url: "https://todo.app.test" });
});

test("domains add failures print the server reason and its suggestion, or the body with --json", async () => {
    const taken = json({ error: "Domain taken.", suggestion: "Try app2.example.com." }, 409);
    const run = await runNook(["domains", "add", "app.example.com", "--api", API], { [`POST ${DOMAINS}`]: taken });
    assert.equal(run.exitCode, 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, `nook domains failed with HTTP 409: Domain taken. Use --api ${API} for commands on this host.\nTry app2.example.com.\n`);

    const asJson = await runNook(["domains", "add", "app.example.com", "--api", API, "--json"], { [`POST ${DOMAINS}`]: taken });
    assert.equal(asJson.exitCode, 1);
    assert.deepEqual(JSON.parse(asJson.stdout), { error: "Domain taken.", suggestion: "Try app2.example.com." });

    const plain = await runNook(["domains", "add", "app.example.com", "--api", API], { [`POST ${DOMAINS}`]: () => new Response("", { status: 401 }) });
    assert.equal(plain.stderr, `nook domains failed with HTTP 401. Run nook auth login --api ${API}. Use --api ${API} for commands on this host.\n`);
});

test("domains rejects hostnames that are not plain DNS names before sending anything", async () => {
    const cases: [string, string][] = [
        ["https://app.example.com", "Enter a domain like app.example.com, without a scheme, port, or path.\n"],
        ["app.example.com:8080", "Enter a domain like app.example.com, without a scheme, port, or path.\n"],
        ["*.example.com", "Wildcard domains are not supported. Run nook domains add once per hostname instead.\n"],
        ["bad_label.example.com", "The label \"bad_label\" in bad_label.example.com is not usable. Each dot-separated label must be 1 to 63 characters of letters, numbers, or hyphens, and cannot start or end with a hyphen.\n"]
    ];
    for (const [hostname, stderr] of cases) {
        const run = await runNook(["domains", "add", hostname, "--api", API]);
        assert.equal(run.exitCode, 1, hostname);
        assert.equal(run.stderr, stderr, hostname);
        assert.deepEqual(run.requests, []);
    }
});

test("domains list prints each hostname, and remove deletes one hostname", async () => {
    const list = await runNook(["domains", "list", "--api", API], {
        [`GET ${DOMAINS}`]: json({ domains: [{ hostname: "todo.app.test" }, { hostname: "app.example.com" }] })
    });
    assert.equal(list.exitCode, 0, list.stderr);
    assert.equal(list.stdout, "todo.app.test\napp.example.com\n");
    const empty = await runNook(["domains", "list", "--api", API], { [`GET ${DOMAINS}`]: json({ domains: [] }) });
    assert.equal(empty.stdout, "No domains registered.\n");

    const remove = await runNook(["domains", "remove", "app.example.com", "--api", API], { [`DELETE ${DOMAINS}/app.example.com`]: json({ hostname: "app.example.com" }) });
    assert.deepEqual(requestLines(remove.requests), [`DELETE ${DOMAINS}/app.example.com`]);
    assert.equal(authorization(remove.requests[0]), "Bearer tok_dev");
    assert.equal(remove.stdout, "Removed app.example.com.\n");
    const removeEmpty = await runNook(["domains", "remove", "app.example.com", "--api", API], { [`DELETE ${DOMAINS}/app.example.com`]: () => new Response("") });
    assert.equal(removeEmpty.stdout, "Removed app.example.com.\n");
});

test("domains refuses without a deployed app, or when the bound app has no signed-in owner", async () => {
    writeSignInFile({});
    const signedOut = await runNook(["domains", "list", "--api", API]);
    assert.equal(signedOut.stderr, `Managing domains on app app_1 needs an owner's credential for ${API}. Run nook auth login --api ${API}, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api ${API}.\n`);

    setAppBinding();
    const none = await runNook(["domains", "list", "--api", API]);
    assert.equal(none.stderr, "This directory has no deployed app: nook.json does not exist. Run nook deploy from this project first, then manage its domains.\n");

    const usage = await runNook(["domains", "add"]);
    assert.equal(usage.stderr, "Expected a hostname: nook domains add <hostname>.\n");
    const unknown = await runNook(["domains", "status"]);
    assert.equal(unknown.stderr, "Unknown domains subcommand: status. Expected add, list, or remove.\n");
    for (const run of [signedOut, none, usage, unknown]) {
        assert.equal(run.exitCode, 1);
        assert.deepEqual(run.requests, []);
    }
});
