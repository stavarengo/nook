import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DiagnosticsError } from "../../dist/artifact/index.js";
import { reportCliError } from "../../dist/cli.js";
import { USAGE_OUTPUT, capture, makeTempDir, rebuildRoot, runNook } from "./helpers.ts";

describe("help and usage", () => {
    for (const args of [[], ["help"], ["--help"], ["-h"]]) {
        test(`nook ${args.join(" ") || "(no arguments)"} prints usage and exits 0`, async () => {
            const run = await runNook(args, { cwd: makeTempDir() });
            assert.equal(run.stdout, USAGE_OUTPUT);
            assert.equal(run.stderr, "");
            assert.equal(run.code, 0);
        });
    }

    test("--help or -h after any known command prints usage and runs nothing", async () => {
        const cwd = makeTempDir();
        for (const args of [["new", "my-app", "--help"], ["init", "-h"], ["auth", "as", "alice", "--help"]]) {
            const run = await runNook(args, { cwd });
            assert.equal(run.stdout, USAGE_OUTPUT);
            assert.equal(run.code, 0);
        }
        assert.equal(existsSync(join(cwd, "my-app")), false);
        assert.equal(existsSync(join(cwd, ".nook")), false);
    });

    test("--help after -- is an argument, not a help request", async () => {
        const run = await runNook(["token", "--", "--help"], { cwd: makeTempDir() });
        assert.equal(run.stdout, USAGE_OUTPUT);
        assert.equal(run.stderr, "Unknown token subcommand: --help. Expected create, list, or revoke.\n");
        assert.equal(run.code, 1);
    });

    test("dist/cli.js runs the CLI when it is the entry point", async () => {
        const run = await runNook(["--help"], { cwd: makeTempDir(), entry: join(rebuildRoot, "dist/cli.js") });
        assert.equal(run.stdout, USAGE_OUTPUT);
        assert.equal(run.code, 0);
    });
});

describe("unknown commands and options", () => {
    test("an unknown command prints usage, then the error, and exits 1", async () => {
        const run = await runNook(["frobnicate", "--json"], { cwd: makeTempDir() });
        assert.equal(run.stdout, USAGE_OUTPUT);
        assert.equal(run.stderr, "Unknown command: frobnicate. Run nook help to print every command.\n");
        assert.equal(run.code, 1);
    });

    test("app commands require the apps group even when a directory has the same name", async () => {
        const cwd = makeTempDir();
        for (const word of ["list", "archive", "restore", "terminate"]) {
            mkdirSync(join(cwd, word));
            const run = await runNook(["deploy", word], { cwd });
            assert.equal(run.code, 1);
            assert.equal(run.stdout, USAGE_OUTPUT);
            assert.equal(run.stderr, `Unknown command: deploy ${word}. Use nook apps ${word}, or pass ./${word} to deploy that directory.\n`);
        }
        for (const path of [["./list"], ["--", "list"]]) {
            const run = await runNook(["deploy", ...path], { cwd });
            assert.match(run.stderr, /^No Nook server is configured/);
        }
    });

    test("a bare word that names neither a command nor an app directory prints help", async () => {
        const run = await runNook(["deploy", "unknown"], { cwd: makeTempDir() });
        assert.equal(run.code, 1);
        assert.equal(run.stdout, USAGE_OUTPUT);
        assert.equal(run.stderr, "Unknown command: deploy unknown. To deploy a directory, pass its path. Run nook help to print every command.\n");
    });

    test("a known command name is matched exactly", async () => {
        const run = await runNook(["Deploy"], { cwd: makeTempDir() });
        assert.equal(run.stderr, "Unknown command: Deploy. Run nook help to print every command.\n");
        assert.equal(run.code, 1);
    });
});

describe("deploy option validation", () => {
    const unknownOption = (option: string) =>
        `Unknown deploy option: ${option}. nook deploy takes --json, --api <url>, and --delete-table TABLE=COUNT.\n`;

    for (const [args, option] of [
        [["deploy", "--bogus"], "--bogus"],
        [["deploy", "-x"], "-x"],
        [["deploy", "./my-dir", "--force"], "--force"],
        [["deploy", "--public-inspect"], "--public-inspect"],
        [["deploy", "--ttl", "5"], "--ttl"],
        [["deploy", "--ttl=5"], "--ttl=5"],
        [["deploy", "--api", "https://api.example.com", "--frob"], "--frob"],
        [["deploy", "--delete-table", "todos=3", "--json=true"], "--json=true"],
        [["deploy", "--api=https://api.example.com", "--json", "--delete-table=a=1", "--confirm"], "--confirm"]
    ] as const) {
        test(`${args.join(" ")} is rejected with the list of deploy options`, async () => {
            const run = await runNook([...args], { cwd: makeTempDir() });
            assert.equal(run.stdout, USAGE_OUTPUT);
            assert.equal(run.stderr, unknownOption(option));
            assert.equal(run.code, 1);
        });
    }

    for (const [args, name] of [
        [["deploy", "--api"], "--api"],
        [["deploy", "--api", "--json"], "--api"],
        [["deploy", "--api="], "--api"],
        [["deploy", "--delete-table"], "--delete-table"],
        [["deploy", "--json", "--delete-table="], "--delete-table"]
    ] as const) {
        test(`${args.join(" ")} reports the missing value without usage`, async () => {
            const run = await runNook([...args], { cwd: makeTempDir() });
            assert.equal(run.stdout, "");
            assert.equal(run.stderr, `${name} needs a value. Write it as ${name} <value> or ${name}=<value>.\n`);
            assert.equal(run.code, 1);
        });
    }

    test("deploy option validation stops at --", async () => {
        const run = await runNook(["deploy", "--", "--bogus"], { cwd: makeTempDir() });
        assert.equal(run.code, 1);
        assert.equal(run.stdout, "");
        assert.equal(run.stderr, "No Nook server is configured. Pass --api <url>, set NOOK_API=<url>, or sign in once with nook auth login --api <url> so later commands use that server.\n");
    });
});

describe("reportCliError", () => {
    test("prints only the message of an Error and sets exit code 1", async () => {
        const out = await capture(() => reportCliError(new Error("Deploy failed. Run it again.")));
        assert.equal(out.stderr, "Deploy failed. Run it again.\n");
        assert.equal(out.stdout, "");
        assert.equal(out.exitCode, 1);
    });

    test("NOOK_DEBUG brings the stack trace back", async () => {
        process.env.NOOK_DEBUG = "1";
        try {
            const out = await capture(() => reportCliError(new Error("boom")));
            assert.match(out.stderr, /^Error: boom\n {4}at /);
            assert.equal(out.exitCode, 1);
        }
        finally {
            delete process.env.NOOK_DEBUG;
        }
    });

    test("an Error without a message and a thrown non-Error are printed whole", async () => {
        const empty = await capture(() => reportCliError(new Error("")));
        assert.match(empty.stderr, /^Error\n {4}at /);
        const text = await capture(() => reportCliError("plain failure"));
        assert.equal(text.stderr, "plain failure\n");
        assert.equal(text.exitCode, 1);
    });

    test("a build failure lists each diagnostic with its file", async () => {
        const one = await capture(() => reportCliError(new DiagnosticsError([{ file: "server/index.ts", message: "fetch is not allowed." }])));
        assert.equal(one.stderr, "Build failed. Fix this problem, then run the command again:\n- server/index.ts: fetch is not allowed.\n");
        assert.equal(one.exitCode, 1);
        const two = await capture(() => reportCliError(new DiagnosticsError([
            { file: "server/index.ts", message: "a" },
            { file: "client/index.tsx", message: "b" }
        ])));
        assert.equal(two.stderr, "Build failed. Fix each problem, then run the command again:\n- server/index.ts: a\n- client/index.tsx: b\n");
    });
});
