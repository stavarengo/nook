import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { hasFlag, positionals, readArg, readNumberArg, resolveAppDir, root, shellQuote } from "../../dist/cli/args.js";

describe("readArg", () => {
    test("reads a value given as a separate word or after =", () => {
        assert.equal(readArg(["--name", "ci"], "--name"), "ci");
        assert.equal(readArg(["--name=ci"], "--name"), "ci");
        assert.equal(readArg(["--delete-table=todos=3"], "--delete-table"), "todos=3");
    });

    test("returns the first occurrence, the fallback, or undefined", () => {
        assert.equal(readArg(["--name", "a", "--name", "b"], "--name"), "a");
        assert.equal(readArg([], "--template", "todo"), "todo");
        assert.equal(readArg(["--named", "x"], "--name"), undefined);
    });

    test("stops at --", () => {
        assert.equal(readArg(["--", "--name", "x"], "--name", "fallback"), "fallback");
    });

    test("a missing value, an empty value, or a value that looks like an option throws", () => {
        const message = "--name needs a value. Write it as --name <value> or --name=<value>.";
        assert.throws(() => readArg(["--name"], "--name"), { message });
        assert.throws(() => readArg(["--name", "-x"], "--name"), { message });
        assert.throws(() => readArg(["--name", "--json"], "--name", "fallback"), { message });
        assert.throws(() => readArg(["--name="], "--name"), { message });
    });
});

describe("positionals", () => {
    test("skips options and the values of options that take one", () => {
        assert.deepEqual(positionals(["new", "my-app", "--template", "todo", "--no-git"]), ["new", "my-app"]);
        assert.deepEqual(positionals(["--port", "3000", "dir"]), ["dir"]);
        assert.deepEqual(positionals(["--json", "dir"]), ["dir"]);
        assert.deepEqual(positionals(["--port=3000", "dir"]), ["dir"]);
    });

    test("does not swallow an option that follows a value-taking option", () => {
        assert.deepEqual(positionals(["--port", "--json", "dir"]), ["dir"]);
    });

    test("keeps single-dash words and everything after -- as positionals", () => {
        assert.deepEqual(positionals(["-x", "dir"]), ["-x", "dir"]);
        assert.deepEqual(positionals(["a", "--", "--b", "c"]), ["a", "--b", "c"]);
    });
});

describe("readNumberArg", () => {
    test("returns the fallback or the parsed whole number", () => {
        assert.equal(readNumberArg([], "--count", 20), 20);
        assert.equal(readNumberArg(["--count", "7"], "--count", 20), 7);
        assert.equal(readNumberArg(["--port", "0"], "--port", 3000, { allowZero: true }), 0);
    });

    test("rejects zero, fractions, blanks and non-numbers for counts", () => {
        for (const raw of ["0", "1.5", " ", "abc"]) {
            assert.throws(() => readNumberArg(["--count", raw], "--count", 20), {
                message: `--count got ${JSON.stringify(raw)}. Pass a positive whole number, for example --count 20.`
            });
        }
    });

    test("bounds --port to the TCP range and mentions 0 only when it is allowed", () => {
        assert.throws(() => readNumberArg(["--port", "0"], "--port", 3000), {
            message: '--port got "0". Pass a whole number from 1 through 65535, for example --port 3000.'
        });
        assert.throws(() => readNumberArg(["--port", "70000"], "--port", 3000, { allowZero: true }), {
            message: '--port got "70000". Pass a whole number from 0 through 65535, for example --port 3000. Use 0 to let the OS pick a free port.'
        });
        assert.equal(readNumberArg(["--base-port", "70000"], "--base-port", 4000), 70000);
    });
});

describe("hasFlag, resolveAppDir, shellQuote", () => {
    test("hasFlag matches the exact word before --", () => {
        assert.equal(hasFlag(["dir", "--json"], "--json"), true);
        assert.equal(hasFlag(["--", "--json"], "--json"), false);
        assert.equal(hasFlag(["--json=1"], "--json"), false);
    });

    test("resolveAppDir resolves against the directory the CLI started in", () => {
        assert.equal(root, process.cwd());
        assert.equal(resolveAppDir(), process.cwd());
        assert.equal(resolveAppDir(""), process.cwd());
        assert.equal(resolveAppDir("apps/todo"), resolve(process.cwd(), "apps/todo"));
        assert.equal(resolveAppDir("/srv/app"), "/srv/app");
    });

    test("shellQuote leaves safe words alone and single-quotes the rest", () => {
        assert.equal(shellQuote("https://api.example.test"), "https://api.example.test");
        assert.equal(shellQuote("my app"), "'my app'");
        assert.equal(shellQuote("it's"), "'it'\\''s'");
        assert.equal(shellQuote(""), "''");
        assert.equal(shellQuote("$(rm -rf ~)"), "'$(rm -rf ~)'");
    });
});
