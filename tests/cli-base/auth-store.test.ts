import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { USAGE_OUTPUT, makeTempDir, runNook } from "./helpers.ts";

// `root` is fixed when the CLI modules load, so move into the app first.
const appDir = makeTempDir("auth-store-");
process.chdir(appDir);
const { readAuth } = await import("../../dist/cli/auth-store.js");

const authFile = join(appDir, ".nook/auth.json");
const SIGNED_OUT = { displayName: "Signed out", isAuthenticated: false, isGuest: false, isSignedIn: false, provider: null, userId: null };
const guest = (name: string, displayName: string) =>
    ({ displayName, isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: `guest:${name}` });
const writeAuthFile = (contents: string) => {
    mkdirSync(join(appDir, ".nook"), { recursive: true });
    writeFileSync(authFile, contents);
};

beforeEach(() => {
    rmSync(join(appDir, ".nook"), { force: true, recursive: true });
});

describe("auth as and auth reset", () => {
    test("auth as <name> stores a local guest identity that readAuth returns", async () => {
        const run = await runNook(["auth", "as", "alice"], { cwd: appDir });
        assert.deepEqual(run, { code: 0, signal: null, stderr: "", stdout: "Local development identity set to guest:alice. This is not a protected guest session.\n" });
        assert.equal(readFileSync(authFile, "utf8"), `${JSON.stringify(guest("alice", "Alice"), null, 2)}\n`);
        assert.deepEqual(await readAuth(), guest("alice", "Alice"));
    });

    test("the name is normalised into the guest id", async () => {
        const run = await runNook(["auth", "as", "Ada Lovelace"], { cwd: appDir });
        assert.equal(run.stdout, "Local development identity set to guest:ada-lovelace. This is not a protected guest session.\n");
        assert.deepEqual(await readAuth(), guest("ada-lovelace", "Ada Lovelace"));
    });

    test("auth reset stores the signed-out identity", async () => {
        await runNook(["auth", "as", "alice"], { cwd: appDir });
        const run = await runNook(["auth", "reset"], { cwd: appDir });
        assert.equal(run.stdout, "Local development identity cleared. Each browser uses its own guest session.\n");
        assert.equal(readFileSync(authFile, "utf8"), `${JSON.stringify(SIGNED_OUT, null, 2)}\n`);
        assert.deepEqual(await readAuth(), SIGNED_OUT);
    });

    for (const [args, message] of [
        [["as"], "Expected a name: nook auth as alice. The name becomes the local guest user id."],
        [[], "Unknown auth subcommand: (none). Expected login, status, logout, as <name>, or reset."],
        [["whoami"], "Unknown auth subcommand: whoami. Expected login, status, logout, as <name>, or reset."]
    ] as const) {
        test(`auth ${args.join(" ") || "(none)"} prints usage and the expected form`, async () => {
            const run = await runNook(["auth", ...args], { cwd: appDir });
            assert.deepEqual(run, { code: 1, signal: null, stdout: USAGE_OUTPUT, stderr: `${message}\n` });
        });
    }
});

describe("readAuth", () => {
    test("is signed out without a file or with unreadable JSON", async () => {
        assert.deepEqual(await readAuth(), SIGNED_OUT);
        writeAuthFile("{");
        assert.deepEqual(await readAuth(), SIGNED_OUT);
    });

    test("accepts only a complete local guest record", async () => {
        const valid = guest("alice", "Alice");
        for (const tampered of [
            { ...valid, isAuthenticated: true },
            { ...valid, isSignedIn: true },
            { ...valid, provider: "local" },
            { ...valid, userId: "usr_alice" },
            { ...valid, displayName: 7 }
        ]) {
            writeAuthFile(JSON.stringify(tampered));
            assert.deepEqual(await readAuth(), SIGNED_OUT, JSON.stringify(tampered));
        }
    });

    test("rebuilds the identity from the stored guest id", async () => {
        writeAuthFile(JSON.stringify({ ...guest("alice", "Alice"), displayName: "Mallory", userId: "guest:Bad Name!" }));
        assert.deepEqual(await readAuth(), guest("bad-name", "Bad Name"));
    });
});
