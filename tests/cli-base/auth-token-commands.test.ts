// `auth` and `token` run in-process so a login saved by one command is seen by
// the next (a guarded child gets a fresh HOME and no NOOK_* variables). The
// control API is a local stand-in at API, which NOOK_API names; see
// standInControlApi in helpers.ts.
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { jsonResponse, type RecordedRequest } from "../helpers/fetch.ts";
import { openedUrls } from "../helpers/guard.ts";
import { USAGE_OUTPUT, capture, makeTempDir, runNook, standInControlApi } from "./helpers.ts";

// `root` is fixed when the CLI modules load, so move into the app first.
const appDir = makeTempDir("token-app-");
process.chdir(appDir);
const { runCli } = await import("../../dist/cli.js");
const { saveSignIn } = await import("../../dist/cli/credentials.js");

const API = "https://api.example.test";
process.env.NOOK_API = API;
const LOCAL_API = "http://api.localhost:8787";
const authFile = () => join(homedir(), ".nook/credentials.json");
const cli = (...args: string[]) => capture(() => runCli(args));
const calls = (requests: RecordedRequest[]) => requests.map((request) => `${request.method} ${request.url.pathname}`);
const signIn = (api = API, token = "tok_dev") => saveSignIn({ api, token, updatedAt: "2026-11-21T00:00:00.000Z" });

function cliSession(overrides: Record<string, unknown> = {}) {
    return {
        code: "WXYZ-1234",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        intervalSeconds: 0.25,
        pollSecret: "poll_secret",
        sessionId: "ses 1/a",
        verificationUrl: "https://api.example.test/cli/approve",
        ...overrides
    };
}
const EXCHANGE = "POST /v1/auth/cli-sessions/ses%201%2Fa/exchange";

beforeEach(() => {
    rmSync(join(homedir(), ".nook"), { force: true, recursive: true });
    rmSync(join(appDir, "nook.json"), { force: true });
});

describe("auth login", () => {
    test("opens the verification page, polls until approved, and saves the token", async () => {
        const replies = [{ status: "pending" }, { status: "approved" }, { status: "approved", token: "tok_dev", user: { id: "usr_1", login: "ada" } }];
        const controlApi = standInControlApi(API, {
            "POST /v1/auth/cli-sessions": () => jsonResponse(cliSession()),
            [EXCHANGE]: () => jsonResponse(replies.shift())
        });
        try {
            const out = await cli("auth", "login");
            assert.equal(out.error, undefined);
            assert.equal(out.stdout, "Opened https://api.example.test/cli/approve\nType this code on that page: WXYZ-1234\nWaiting for approval...\nAuthenticated as ada.\n");
            assert.equal(out.stderr, "");
            assert.equal(openedUrls.at(-1), "https://api.example.test/cli/approve");
            assert.deepEqual(calls(controlApi.requests), ["POST /v1/auth/cli-sessions", EXCHANGE, EXCHANGE, EXCHANGE]);
            assert.equal(controlApi.requests[0].headers.get("authorization"), null);
            for (const exchange of controlApi.requests.slice(1)) {
                assert.equal(exchange.body, '{"pollSecret":"poll_secret"}');
                assert.equal(exchange.headers.get("content-type"), "application/json");
            }
        }
        finally {
            controlApi.restore();
        }
        const saved = JSON.parse(readFileSync(authFile(), "utf8"));
        assert.deepEqual(Object.keys(saved.profiles), [API]);
        const { updatedAt, ...profile } = saved.profiles[API];
        assert.deepEqual(profile, { api: API, token: "tok_dev", user: { id: "usr_1", login: "ada" } });
        assert.ok(Math.abs(Date.parse(updatedAt) - Date.now()) < 60_000);
        assert.equal(statSync(authFile()).mode & 0o777, 0o600);
    });

    test("an approval without a user saves the token and prints no name", async () => {
        const controlApi = standInControlApi(LOCAL_API, {
            "POST /v1/auth/cli-sessions": () => jsonResponse(cliSession()),
            [EXCHANGE]: () => jsonResponse({ status: "approved", token: "tok_local" })
        });
        try {
            const out = await cli("auth", "login", "--api", `${LOCAL_API}/`);
            assert.equal(out.stdout.split("\n").at(-2), "Authenticated.");
        }
        finally {
            controlApi.restore();
        }
        assert.deepEqual(Object.keys(JSON.parse(readFileSync(authFile(), "utf8")).profiles[LOCAL_API]), ["api", "token", "updatedAt"]);
    });

    test("--json signs in like the plain command, with the prompts on stderr and only the result on stdout", async () => {
        const opened = openedUrls.length;
        const controlApi = standInControlApi(API, {
            "POST /v1/auth/cli-sessions": () => jsonResponse(cliSession()),
            [EXCHANGE]: () => jsonResponse({ status: "approved", token: "tok_dev", user: { id: "usr_1", login: "ada" } })
        });
        try {
            const out = await cli("auth", "login", "--json");
            assert.equal(out.error, undefined);
            assert.deepEqual(JSON.parse(out.stdout), { api: API, authenticated: true, user: { id: "usr_1", login: "ada" } });
            assert.equal(out.stderr, "Opened https://api.example.test/cli/approve\nType this code on that page: WXYZ-1234\nWaiting for approval...\n");
            assert.deepEqual(calls(controlApi.requests), ["POST /v1/auth/cli-sessions", EXCHANGE]);
        }
        finally {
            controlApi.restore();
        }
        assert.equal(openedUrls.length, opened + 1);
        assert.equal(JSON.parse(readFileSync(authFile(), "utf8")).profiles[API].token, "tok_dev");
    });


    test("a session that expires before approval says to sign in again", async () => {
        const controlApi = standInControlApi(LOCAL_API, {
            "POST /v1/auth/cli-sessions": () => jsonResponse(cliSession({ expiresAt: new Date(Date.now() - 1000).toISOString() }))
        });
        try {
            const out = await cli("auth", "login", "--api", LOCAL_API);
            assert.equal((out.error as Error).message, "The CLI sign-in expired before it was approved. Run nook auth login --api http://api.localhost:8787 and approve it in the browser.");
            assert.deepEqual(calls(controlApi.requests), ["POST /v1/auth/cli-sessions"]);
        }
        finally {
            controlApi.restore();
        }
        assert.throws(() => statSync(authFile()), { code: "ENOENT" });
    });

    for (const [status, body, message] of [
        [410, "", "Waiting for CLI sign-in approval failed with HTTP 410. The sign-in session is no longer valid. Run nook auth login --api https://api.example.test again. Use --api https://api.example.test for commands on this host."],
        [401, '{"error":"Unknown session."}', "Waiting for CLI sign-in approval failed with HTTP 401: Unknown session. The sign-in session is no longer valid. Run nook auth login --api https://api.example.test again. Use --api https://api.example.test for commands on this host."],
        [503, "", "Waiting for CLI sign-in approval failed with HTTP 503. The operation may already have completed. Check its current state before you run the command again. Use --api https://api.example.test for commands on this host."]
    ] as const) {
        test(`an exchange answered with HTTP ${status} stops the login`, async () => {
            const controlApi = standInControlApi(API, {
                "POST /v1/auth/cli-sessions": () => jsonResponse(cliSession()),
                [EXCHANGE]: () => new Response(body, { status })
            });
            try {
                const out = await cli("auth", "login");
                assert.equal((out.error as Error).message, message);
            }
            finally {
                controlApi.restore();
            }
        });
    }

    test("a failed session start names the operation", async () => {
        const controlApi = standInControlApi(API, { "POST /v1/auth/cli-sessions": () => new Response("", { status: 503 }) });
        try {
            const out = await cli("auth", "login");
            assert.equal((out.error as Error).message, "Starting a CLI sign-in session failed with HTTP 503. The operation may already have completed. Check its current state before you run the command again. Use --api https://api.example.test for commands on this host.");
        }
        finally {
            controlApi.restore();
        }
    });
});

describe("auth status and logout", () => {
    test("status asks the API who the saved token belongs to", async () => {
        await signIn();
        const controlApi = standInControlApi(API, { "GET /v1/me": () => jsonResponse({ plan: "free", user: { login: "ada" } }) });
        try {
            assert.equal((await cli("auth", "status")).stdout, "Authenticated for https://api.example.test as ada.\n");
            assert.equal((await cli("auth", "status", "--json")).stdout, `${JSON.stringify({ api: API, authenticated: true, plan: "free", user: { login: "ada" } }, null, 2)}\n`);
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_dev");
        }
        finally {
            controlApi.restore();
        }
    });

    test("status without a login name, and a rejected token", async () => {
        await signIn(LOCAL_API);
        const replies = [jsonResponse({ user: {} }), new Response("", { status: 401 })];
        const controlApi = standInControlApi(LOCAL_API, { "GET /v1/me": () => replies.shift() ?? new Response("", { status: 500 }) });
        try {
            assert.equal((await cli("auth", "status", "--api", LOCAL_API)).stdout, "Authenticated for http://api.localhost:8787.\n");
            const rejected = await cli("auth", "status", "--api", LOCAL_API);
            assert.equal((rejected.error as Error).message, "nook auth status failed with HTTP 401. Run nook auth login --api http://api.localhost:8787. Use --api http://api.localhost:8787 for commands on this host.");
        }
        finally {
            controlApi.restore();
        }
    });

    test("status when signed out sends nothing and exits 0", async () => {
        const controlApi = standInControlApi(API, {});
        try {
            const text = await cli("auth", "status");
            assert.deepEqual(text, { stdout: "Not authenticated for https://api.example.test. Run nook auth login --api https://api.example.test, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api https://api.example.test.\n", stderr: "", exitCode: undefined });
            assert.equal((await cli("auth", "status", "--json")).stdout, '{\n  "api": "https://api.example.test",\n  "authenticated": false\n}\n');
            assert.deepEqual(controlApi.requests, []);
        }
        finally {
            controlApi.restore();
        }
    });

    test("logout revokes the saved token on its server and removes only that profile", async () => {
        await signIn();
        await signIn(LOCAL_API, "tok_local");
        const controlApi = standInControlApi(API, { "DELETE /v1/auth/session": () => jsonResponse({ id: "cred_1", revoked: true }) });
        try {
            assert.deepEqual(await cli("auth", "logout"), { stdout: "Removed the saved sign-in for https://api.example.test.\n", stderr: "", exitCode: undefined });
            assert.equal((await cli("auth", "logout")).stdout, "No saved sign-in for https://api.example.test.\n");
            assert.equal((await cli("auth", "status")).stdout.startsWith("Not authenticated for https://api.example.test."), true);
            assert.deepEqual(calls(controlApi.requests), ["DELETE /v1/auth/session"]);
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_dev");
        }
        finally {
            controlApi.restore();
        }
        assert.deepEqual(Object.keys(JSON.parse(readFileSync(authFile(), "utf8")).profiles), [LOCAL_API]);
    });

    test("logout never sends NOOK_TOKEN, and still removes the profile when the server cannot revoke it", async () => {
        await signIn();
        process.env.NOOK_TOKEN = "tok_env";
        const controlApi = standInControlApi(API, { "DELETE /v1/auth/session": () => new Response("", { status: 503 }) });
        try {
            const out = await cli("auth", "logout");
            assert.equal(out.stdout, "Removed the saved sign-in for https://api.example.test.\n");
            assert.equal(out.stderr, "Could not revoke the saved token on https://api.example.test (HTTP 503). It is removed from this machine; revoke it with nook token revoke once the server is reachable.\n");
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_dev");
            await cli("auth", "logout");
            assert.deepEqual(calls(controlApi.requests), ["DELETE /v1/auth/session"]);
        }
        finally {
            controlApi.restore();
            delete process.env.NOOK_TOKEN;
        }
    });

    test("NOOK_TOKEN counts as signed in for the origin NOOK_API names", async () => {
        process.env.NOOK_TOKEN = "tok_env";
        const controlApi = standInControlApi(API, { "GET /v1/me": () => jsonResponse({ user: { login: "ci-bot" } }) });
        try {
            assert.equal((await cli("auth", "status")).stdout, "Authenticated for https://api.example.test as ci-bot.\n");
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_env");
        }
        finally {
            controlApi.restore();
            delete process.env.NOOK_TOKEN;
        }
    });
});

describe("token create, list and revoke", () => {
    test("each needs a signed-in owner and sends nothing otherwise", async () => {
        const controlApi = standInControlApi(API, {});
        try {
            for (const subcommand of ["create", "list"]) {
                const out = await cli("token", subcommand, "--personal", "--name", "ci");
                assert.equal((out.error as Error).message, `nook token ${subcommand} needs an owner's credential for https://api.example.test. Run nook auth login --api https://api.example.test, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api https://api.example.test.`);
            }
            const revoke = await cli("token", "revoke", "tok_1", "--api", LOCAL_API);
            assert.equal((revoke.error as Error).message, "nook token revoke needs an owner's credential for http://api.localhost:8787. Run nook auth login --api http://api.localhost:8787, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api http://api.localhost:8787.");
            assert.deepEqual(controlApi.requests, []);
        }
        finally {
            controlApi.restore();
        }
    });

    test("list prints a table, or the API's JSON with --json, and sends the bearer token", async () => {
        await signIn();
        const tokens = { tokens: [
            { id: "tok_1", name: "ci", kind: "personal", appId: null, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, lastUsedAt: "2026-02-01T10:00:00.123Z", current: false },
            { id: "tok_2", name: "laptop", kind: "session", appId: null, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-04-01T00:00:00.000Z", lastUsedAt: null, current: true },
            { id: "tok_3", name: "deploy notes", kind: "app", appId: "app_42", createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, lastUsedAt: null, current: false }
        ] };
        const controlApi = standInControlApi(API, { "GET /v1/me/tokens": () => jsonResponse(tokens) });
        try {
            assert.equal((await cli("token", "list")).stdout, [
                "id     kind      name               app     last used             expires",
                "tok_1  personal  ci                 -       2026-02-01T10:00:00Z  -",
                "tok_2  session   laptop (this CLI)  -       -                     2026-04-01T00:00:00Z",
                "tok_3  app       deploy notes       app_42  -                     -",
                ""
            ].join("\n"));
            assert.equal((await cli("token", "list", "--json")).stdout, `${JSON.stringify(tokens, null, 2)}\n`);
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_dev");
            assert.equal(controlApi.requests[0].headers.get("content-type"), "application/json");
        }
        finally {
            controlApi.restore();
        }
    });

    test("create --personal makes an account-wide token and shows it once, alone on the last line", async () => {
        await signIn();
        const created = { id: "tok_2", name: "ci", kind: "personal", appId: null, expiresAt: null, token: "lbt_secret" };
        const controlApi = standInControlApi(API, { "POST /v1/me/tokens": () => jsonResponse(created) });
        try {
            assert.equal((await cli("token", "create", "--personal", "--name", "ci")).stdout, 'Created token tok_2 "ci", for your whole account. It is shown only now:\nlbt_secret\n');
            assert.equal((await cli("token", "create", "--personal", "--name", "ci", "--json")).stdout, `${JSON.stringify(created, null, 2)}\n`);
            assert.equal(controlApi.requests[0].body, '{"appId":null,"name":"ci"}');
        }
        finally {
            controlApi.restore();
        }
    });

    test("create without --personal is scoped to the app in nook.json", async () => {
        await signIn();
        const controlApi = standInControlApi(API, { "POST /v1/me/tokens": () => jsonResponse({ id: "tok_3", name: "ci-deploy", kind: "app", appId: "app_42", expiresAt: null, token: "lbt_app" }) });
        try {
            const unbound = await cli("token", "create", "--name", "ci-deploy");
            assert.equal((unbound.error as Error).message, "No nook.json in this directory, so there is no app to limit the token to. Run nook deploy first, or pass --personal for an account-wide token.");
            assert.deepEqual(calls(controlApi.requests), []);
            writeFileSync(join(appDir, "nook.json"), '{"appId":"app_42"}');
            const scoped = await cli("token", "create", "--name", "ci-deploy");
            assert.equal(controlApi.requests[0].body, '{"appId":"app_42","name":"ci-deploy"}');
            assert.equal(scoped.stdout, 'Created token tok_3 "ci-deploy", limited to app app_42. It is shown only now:\nlbt_app\n');
        }
        finally {
            controlApi.restore();
        }
    });

    test("create refuses unused and repeated arguments before sending a request", async () => {
        await signIn();
        const controlApi = standInControlApi(API, {});
        try {
            for (const extra of [["notes"], ["--app", "notes"], ["--personal=false"], ["--personal"], ["--name=another"], ["--api", API, "--api", API], ["--", "notes"]]) {
                const out = await cli("token", "create", "--personal", "--name", "ci", ...extra);
                assert.ok(out.error, JSON.stringify(extra));
            }
            assert.deepEqual(controlApi.requests, []);
        }
        finally {
            controlApi.restore();
        }
    });

    test("create without --name is refused before any request", async () => {
        await signIn();
        const controlApi = standInControlApi(API, {});
        try {
            const out = await cli("token", "create", "--personal");
            assert.equal((out.error as Error).message, "Expected a token name. Add --name ci-deploy to the same token create command and keep its other options.");
            assert.deepEqual(controlApi.requests, []);
        }
        finally {
            controlApi.restore();
        }
    });

    test("revoke deletes the token by its encoded id", async () => {
        await signIn();
        const controlApi = standInControlApi(API, {
            "DELETE /v1/me/tokens/tok_1": () => jsonResponse({ revoked: true }),
            "DELETE /v1/me/tokens/tok%2F2": () => jsonResponse({ revoked: true })
        });
        try {
            assert.equal((await cli("token", "revoke", "--api", API, "tok_1")).stdout, "Revoked tok_1.\n");
            assert.equal((await cli("token", "revoke", "tok/2", "--json")).stdout, '{\n  "revoked": true\n}\n');
            assert.deepEqual(calls(controlApi.requests), ["DELETE /v1/me/tokens/tok_1", "DELETE /v1/me/tokens/tok%2F2"]);
        }
        finally {
            controlApi.restore();
        }
    });

    test("revoking an unknown id points at token list with --api", async () => {
        await signIn();
        const replies = [new Response("", { status: 404 }), jsonResponse({ error: "Token not found." }, { status: 404 })];
        const controlApi = standInControlApi(API, { "DELETE /v1/me/tokens/tok_x": () => replies.shift() ?? new Response("", { status: 500 }) });
        try {
            assert.equal(((await cli("token", "revoke", "tok_x")).error as Error).message, "Revoking token tok_x failed with HTTP 404. Check the id with nook token list --api https://api.example.test. Use --api https://api.example.test for commands on this host.");
            assert.equal(((await cli("token", "revoke", "tok_x")).error as Error).message, "Revoking token tok_x failed with HTTP 404: Token not found. Check the id with nook token list --api https://api.example.test. Use --api https://api.example.test for commands on this host.");
        }
        finally {
            controlApi.restore();
        }
    });

    test("a rejected token on a custom origin keeps --api in the advice", async () => {
        await signIn(LOCAL_API);
        const controlApi = standInControlApi(LOCAL_API, { "GET /v1/me/tokens": () => new Response("", { status: 401 }) });
        try {
            const out = await cli("token", "list", `--api=${LOCAL_API}`);
            assert.equal((out.error as Error).message, "nook token list failed with HTTP 401. Run nook auth login --api http://api.localhost:8787. Use --api http://api.localhost:8787 for commands on this host.");
        }
        finally {
            controlApi.restore();
        }
    });

    test("NOOK_TOKEN is never sent to an origin it was not issued for", async () => {
        process.env.NOOK_TOKEN = "tok_env";
        const controlApi = standInControlApi(LOCAL_API, { "GET /v1/me/tokens": () => jsonResponse({ tokens: [] }) });
        try {
            const out = await cli("token", "list", "--api", LOCAL_API);
            assert.equal((out.error as Error).message, "Refusing to send NOOK_TOKEN to http://api.localhost:8787, which is not the origin the token was issued for. Set NOOK_TOKEN_API=http://api.localhost:8787 to authorize this origin, or unset NOOK_TOKEN.");
            assert.deepEqual(calls(controlApi.requests), []);
            process.env.NOOK_TOKEN_API = LOCAL_API;
            assert.equal((await cli("token", "list", "--api", LOCAL_API)).stdout, "No tokens.\n");
            assert.equal(controlApi.requests[0].headers.get("authorization"), "Bearer tok_env");
        }
        finally {
            controlApi.restore();
            delete process.env.NOOK_TOKEN;
            delete process.env.NOOK_TOKEN_API;
        }
    });

    for (const [args, message] of [
        [[], "Expected a token subcommand: create, list, or revoke."],
        [["frob"], "Unknown token subcommand: frob. Expected create, list, or revoke."],
        [["revoke", "--json"], "Expected a token id: nook token revoke <token-id>. List ids with nook token list."]
    ] as const) {
        test(`token ${args.join(" ") || "(none)"} prints usage and the expected form`, async () => {
            const out = await cli("token", ...args);
            assert.equal(out.stdout, USAGE_OUTPUT);
            assert.equal((out.error as Error).message, message);
        });
    }
});

describe("through bin/nook.js", () => {
    test("signed-out status prints to stdout and exits 0, and token list with no server configured fails on stderr", async () => {
        const cwd = makeTempDir();
        const status = await runNook(["auth", "status", "--api", "http://127.0.0.1:9"], { cwd });
        assert.deepEqual(status, {
            code: 0, signal: null, stderr: "",
            stdout: "Not authenticated for http://127.0.0.1:9. Run nook auth login --api http://127.0.0.1:9, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api http://127.0.0.1:9.\n"
        });
        const list = await runNook(["token", "list"], { cwd });
        assert.deepEqual(list, {
            code: 1, signal: null, stdout: "",
            stderr: "No Nook server is configured. Pass --api <url>, set NOOK_API=<url>, or sign in once with nook auth login --api <url> so later commands use that server.\n"
        });
    });

    test("an --api that is not a bare HTTPS origin is refused before anything is sent", async () => {
        const run = await runNook(["auth", "login", "--api", "http://api.example.com"], { cwd: makeTempDir() });
        assert.equal(run.stderr, '--api got "http://api.example.com", which is not a bare origin. Pass an HTTPS origin with no credentials, path, query, or fragment, like --api https://api.example.com. HTTP is allowed only for localhost.\n');
        assert.equal(run.code, 1);
    });
});
