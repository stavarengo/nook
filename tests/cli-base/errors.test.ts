import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CommandFailure, reportCommandFailure, runCommandWithFailures } from "../../dist/cli/command-failure.js";
import { readResponseJson } from "../../dist/cli/control-api.js";
import { notAuthenticatedMessage, requestFailedMessage, signInCommand, terminalSafeText } from "../../dist/cli/errors.js";
import { capture } from "./helpers.ts";

const LOCAL = "http://localhost:8787";

describe("sign-in guidance", () => {
    test("--api is printed whenever the origin is known", () => {
        assert.equal(signInCommand(), "nook auth login");
        assert.equal(signInCommand(LOCAL), "nook auth login --api http://localhost:8787");
    });

    test("notAuthenticatedMessage names both ways to sign in", () => {
        assert.equal(notAuthenticatedMessage("https://api.example.test"),
            "Not authenticated for https://api.example.test. Run nook auth login --api https://api.example.test, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api https://api.example.test.");
        assert.equal(notAuthenticatedMessage(LOCAL, "nook token list"),
            "nook token list needs an owner's credential for http://localhost:8787. Run nook auth login --api http://localhost:8787, or set NOOK_TOKEN to a token from nook token create --personal --name ci --api http://localhost:8787.");
    });
});

describe("terminalSafeText", () => {
    test("turns newlines and tabs into spaces and escapes other C0 and C1 controls", () => {
        assert.equal(terminalSafeText("a\nb\tc"), "a b c");
        assert.equal(terminalSafeText("\u001b[2Jred\u007f\u009b"), "\\u001b[2Jred\\u007f\\u009b");
        assert.equal(terminalSafeText("\u0000"), "\\u0000");
    });

    test("caps text at 400 characters", () => {
        assert.equal(terminalSafeText("x".repeat(400)), "x".repeat(400));
        assert.equal(terminalSafeText("x".repeat(401)), `${"x".repeat(400)}...`);
    });
});

describe("requestFailedMessage", () => {
    const failed = (status: number, body?: string, api?: string, next?: string) =>
        requestFailedMessage({ api, body, next, status, what: "nook apps list" });

    test("without a server reason, the status code picks the next step", () => {
        assert.equal(failed(401), "nook apps list failed with HTTP 401. Run nook auth login.");
        assert.equal(failed(403), "nook apps list failed with HTTP 403. Sign in as an owner who may do this: run nook auth login.");
        assert.equal(failed(404), "nook apps list failed with HTTP 404. Check the id or URL in the command. List the apps you own with nook apps list.");
        assert.equal(failed(429), "nook apps list failed with HTTP 429. Check the request limit and its reset time before trying again.");
        for (const status of [408, 500, 503]) {
            assert.equal(failed(status), `nook apps list failed with HTTP ${status}. The operation may already have completed. Check its current state before you run the command again.`);
        }
        assert.equal(failed(400), "nook apps list failed with HTTP 400. Check the arguments with nook help, then run the command again.");
    });

    test("unstructured text is kept for context and still gets the status step", () => {
        assert.equal(failed(502, "Bad Gateway\n"), "nook apps list failed with HTTP 502: Bad Gateway The operation may already have completed. Check its current state before you run the command again.");
        assert.equal(failed(404, '{"message":"gone"}'), 'nook apps list failed with HTTP 404: {"message":"gone"} Check the id or URL in the command. List the apps you own with nook apps list.');
    });

    test("a structured server reason replaces the status step", () => {
        assert.equal(failed(404, '{"error":"  App app_1 does not exist. "}'), "nook apps list failed with HTTP 404: App app_1 does not exist.");
        assert.equal(failed(404, '{"error":"   "}'), "nook apps list failed with HTTP 404. Check the id or URL in the command. List the apps you own with nook apps list.");
    });

    test("rate-limit details from the server, its reset time and suggestion, follow the reason", () => {
        const body = JSON.stringify({
            bucket: "cli-sign-in",
            error: "Too many CLI sign-ins were started.",
            resetAt: "2026-12-01T00:00:00.000Z",
            suggestion: "Wait and try again."
        });
        assert.equal(failed(429, body),
            "nook apps list failed with HTTP 429: Too many CLI sign-ins were started. Resets at 2026-12-01T00:00:00.000Z. Wait and try again.");
        assert.equal(failed(429, JSON.stringify({ bucket: "cli-sign-in", error: "Too many CLI sign-ins were started.", suggestion: "  " })),
            "nook apps list failed with HTTP 429: Too many CLI sign-ins were started.");
    });

    test("rate-limit fields are ignored without a bucket", () => {
        const body = JSON.stringify({ bucket: " ", error: "Slow down.", resetAt: "soon", suggestion: "Wait." });
        assert.equal(failed(429, body), "nook apps list failed with HTTP 429: Slow down.");
        assert.equal(failed(429, JSON.stringify({ resetAt: "soon", error: "Slow down." })), "nook apps list failed with HTTP 429: Slow down.");
    });

    test("server-supplied text is made terminal-safe and capped", () => {
        const body = JSON.stringify({ bucket: "b", suggestion: "evil\u001b]0;x\u0007", error: "bad\u001b[2J\nthing" });
        assert.equal(failed(429, body), "nook apps list failed with HTTP 429: bad\\u001b[2J thing evil\\u001b]0;x\\u0007");
        const long = failed(500, JSON.stringify({ error: "e".repeat(500) }));
        assert.equal(long, `nook apps list failed with HTTP 500: ${"e".repeat(400)}...`);
        assert.equal(requestFailedMessage({ status: 500, what: "Deploy\u001b[31m" }).startsWith("Deploy\\u001b[31m failed with HTTP 500."), true);
    });

    test("a caller's next step is kept even after a structured reason", () => {
        assert.equal(failed(410, '{"error":"Session expired."}', undefined, "Run it again."), "nook apps list failed with HTTP 410: Session expired. Run it again.");
        assert.equal(failed(500, "", undefined, "Run it again."), "nook apps list failed with HTTP 500. Run it again.");
    });

    test("a known API origin adds --api to the advice and a reminder to keep using it", () => {
        assert.equal(failed(401, "", LOCAL),
            "nook apps list failed with HTTP 401. Run nook auth login --api http://localhost:8787. Use --api http://localhost:8787 for commands on this host.");
        assert.equal(failed(403, '{"error":"Nope."}', LOCAL), "nook apps list failed with HTTP 403: Nope. Use --api http://localhost:8787 for commands on this host.");
        assert.equal(failed(404, "", LOCAL),
            "nook apps list failed with HTTP 404. Check the id or URL in the command. List the apps you own with nook apps list --api http://localhost:8787. Use --api http://localhost:8787 for commands on this host.");
        assert.equal(failed(401, ""), "nook apps list failed with HTTP 401. Run nook auth login.");
    });
});

describe("readResponseJson", () => {
    test("parses a successful body", async () => {
        assert.deepEqual(await readResponseJson(new Response('{"ok":true}')), { ok: true });
    });

    test("turns a failed response into the request-failed message", async () => {
        await assert.rejects(readResponseJson(new Response('{"error":"No such app."}', { status: 404 }), undefined, { what: "App lookup" }),
            { message: "App lookup failed with HTTP 404: No such app." });
        await assert.rejects(readResponseJson(new Response("", { status: 401 })),
            { message: "Nook API request failed with HTTP 401. Run nook auth login." });
        await assert.rejects(readResponseJson(new Response("", { status: 401 }), undefined, { api: LOCAL, next: "Sign in first." }),
            { message: "Nook API request failed with HTTP 401. Sign in first. Use --api http://localhost:8787 for commands on this host." });
    });

    test("a successful body that is not JSON throws a SyntaxError", async () => {
        await assert.rejects(readResponseJson(new Response("<html>")), SyntaxError);
    });

    test("maxBytes caps the body", async () => {
        await assert.rejects(readResponseJson(new Response("x".repeat(20)), 10), { message: "Response exceeds 10 bytes." });
    });
});

describe("CommandFailure", () => {
    test("carries a message and an optional hint", () => {
        const failure = new CommandFailure("Storage list failed.", "Run nook dev first.");
        assert.equal(failure instanceof Error, true);
        assert.equal(failure.name, "CommandFailure");
        assert.equal(failure.message, "Storage list failed.");
        assert.equal(failure.hint, "Run nook dev first.");
        assert.equal(new CommandFailure("x").hint, undefined);
    });

    test("prints two stderr lines in text mode and one JSON object on stdout with --json", async () => {
        const text = await capture(() => reportCommandFailure([], new CommandFailure("It failed.", "Do this next.")));
        assert.deepEqual(text, { stdout: "", stderr: "It failed.\nDo this next.\n", exitCode: 1 });
        const json = await capture(() => reportCommandFailure(["--json"], new CommandFailure("It failed.", "Do this next.")));
        assert.deepEqual(json, { stdout: '{\n  "error": "It failed.",\n  "hint": "Do this next."\n}\n', stderr: "", exitCode: 1 });
        const bare = await capture(() => reportCommandFailure(["--json"], new CommandFailure("It failed.")));
        assert.equal(bare.stdout, '{\n  "error": "It failed."\n}\n');
        const afterDash = await capture(() => reportCommandFailure(["--", "--json"], new CommandFailure("It failed.")));
        assert.equal(afterDash.stderr, "It failed.\n");
    });

    test("runCommandWithFailures reports a CommandFailure and rethrows anything else", async () => {
        const reported = await capture(() => runCommandWithFailures([], async () => { throw new CommandFailure("Nope."); }));
        assert.equal(reported.error, undefined);
        assert.equal(reported.stderr, "Nope.\n");
        assert.equal(reported.exitCode, 1);
        const other = new TypeError("bug");
        const rethrown = await capture(() => runCommandWithFailures([], async () => { throw other; }));
        assert.equal(rethrown.error, other);
        assert.equal(rethrown.exitCode, undefined);
        const fine = await capture(() => runCommandWithFailures([], async () => { console.log("done"); }));
        assert.deepEqual(fine, { stdout: "done\n", stderr: "", exitCode: undefined });
    });
});
