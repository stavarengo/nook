// The real `nook serve` and `nook admin` processes against a data directory on disk.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { authenticateBearer } from "../../dist/platform/credentials.js";
import { verifyPassword } from "../../dist/platform/passwords.js";
import { dataPaths } from "../../dist/platform/data-dir.js";
import { openPlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import {
    OWNER_PASSWORD,
    http,
    logLines,
    makeTempDir,
    passwordFile,
    runNook,
    serveEnv,
    startServe,
    stopServe,
    waitFor
} from "./helpers.ts";

const owner = (dir: string) => ({ NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD_FILE: passwordFile(dir) });

describe("nook serve on an empty data directory", () => {
    test("creates the layout, answers /healthz, and gives an unknown host 404", async () => {
        const dir = makeTempDir();
        const dataDir = join(dir, "data");
        const server = await startServe(serveEnv(dataDir, owner(dir)));
        try {
            for (const path of ["platform.sqlite", "nook.lock", "databases", "files", "artifacts", "snapshots"]) {
                assert.ok(existsSync(join(dataDir, path)), `${path} exists`);
            }
            assert.equal(statSync(dataDir).mode & 0o777, 0o700);
            assert.equal(statSync(join(dataDir, "platform.sqlite")).mode & 0o777, 0o600);

            const health = await http(server.port, "nook.example.test", "/healthz");
            assert.equal(health.status, 200);
            assert.deepEqual(JSON.parse(health.body), { status: "ok" });
            assert.equal(health.headers["x-content-type-options"], "nosniff");
            assert.equal(health.headers["x-frame-options"], "DENY");

            const unknown = await http(server.port, "elsewhere.example.test", "/");
            assert.equal(unknown.status, 404);
            assert.deepEqual(JSON.parse(unknown.body), { error: "Not found." });
            const unknownApp = await http(server.port, "missing-nook.example.test", "/");
            assert.equal(unknownApp.status, 404);
            const platformPath = await http(server.port, "nook.example.test", "/v1/no-such-route");
            assert.equal(platformPath.status, 404);
            assert.ok(logLines(server.stdout()).some((line) => line.msg === "created the first owner" && line.login === "robin"));
        }
        finally {
            await stopServe(server);
        }
    });

    test("removes the first-owner settings from its environment, and keeps the rest", async () => {
        const dir = makeTempDir();
        const dumpPath = join(dir, "env.json");
        const server = await startServe(serveEnv(join(dir, "data"), { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: OWNER_PASSWORD }), { envDumpPath: dumpPath });
        try {
            server.child.kill("SIGUSR2");
            const env = JSON.parse(await waitFor(() => existsSync(dumpPath) && readFileSync(dumpPath, "utf8"))) as Record<string, string>;
            assert.equal(env.NOOK_PUBLIC_URL, "https://nook.example.test");
            assert.equal("NOOK_OWNER_LOGIN" in env, false);
            assert.equal("NOOK_OWNER_PASSWORD" in env, false);
            assert.equal(JSON.stringify(env).includes(OWNER_PASSWORD), false);
        }
        finally {
            await stopServe(server);
        }
    });
});

describe("refusing bad configuration", () => {
    const cases: [string, (dir: string) => Record<string, string>, string][] = [
        ["no public URL", (dir) => { const env = serveEnv(join(dir, "data"), owner(dir)); delete env.NOOK_PUBLIC_URL; return env; }, "NOOK_PUBLIC_URL is required"],
        ["a public URL with a path", (dir) => serveEnv(join(dir, "data"), { ...owner(dir), NOOK_PUBLIC_URL: "https://nook.example.test/console" }), "NOOK_PUBLIC_URL must be a bare origin"],
        ["a template that is not https", (dir) => serveEnv(join(dir, "data"), { ...owner(dir), NOOK_APP_URL_TEMPLATE: "http://{app}-nook.example.test" }), "NOOK_APP_URL_TEMPLATE must use https"],
        ["a template that can produce the console origin", (dir) => serveEnv(join(dir, "data"), { ...owner(dir), NOOK_APP_URL_TEMPLATE: "https://{app}.example.test" }), "NOOK_APP_URL_TEMPLATE can produce the platform origin https://nook.example.test"],
        ["a port that is not a number", (dir) => serveEnv(join(dir, "data"), { ...owner(dir), NOOK_PORT: "http" }), "NOOK_PORT must be a whole number"],
        ["a short owner password", (dir) => serveEnv(join(dir, "data"), { NOOK_OWNER_LOGIN: "robin", NOOK_OWNER_PASSWORD: "short" }), "NOOK_OWNER_PASSWORD is shorter than 12 characters"]
    ];
    for (const [name, env, message] of cases) {
        test(`stops on ${name}, naming the variable, before creating the data directory`, async () => {
            const dir = makeTempDir();
            const run = await runNook(["serve"], env(dir));
            assert.equal(run.code, 1);
            assert.ok(run.stderr.startsWith(message), run.stderr);
            assert.equal(existsSync(join(dir, "data")), false);
        });
    }

    test("stops on a first start with no owner settings, naming NOOK_OWNER_LOGIN", async () => {
        const dir = makeTempDir();
        const run = await runNook(["serve"], serveEnv(join(dir, "data")));
        assert.equal(run.code, 1);
        assert.match(run.stderr, /^NOOK_OWNER_LOGIN is required on the first start/);
    });
});

describe("one server per data directory", () => {
    test("a second server on the same directory fails fast, and the first keeps serving", async () => {
        const dir = makeTempDir();
        const dataDir = join(dir, "data");
        const first = await startServe(serveEnv(dataDir, owner(dir)));
        try {
            const started = Date.now();
            const second = await runNook(["serve"], serveEnv(dataDir));
            assert.ok(Date.now() - started < 10_000);
            assert.equal(second.code, 1);
            assert.equal(second.stderr, `Another nook server is already using the data directory ${dataDir}. Stop it first, or set NOOK_DATA_DIR to a different directory.\n`);
            assert.equal((await http(first.port, "nook.example.test", "/healthz")).status, 200);
        }
        finally {
            await stopServe(first);
        }
    });

    test("a killed server leaves the directory unlocked", async () => {
        const dir = makeTempDir();
        const dataDir = join(dir, "data");
        const first = await startServe(serveEnv(dataDir, owner(dir)));
        const exit = await stopServe(first, "SIGKILL");
        assert.equal(exit.signal, "SIGKILL");
        const second = await startServe(serveEnv(dataDir));
        try {
            assert.equal((await http(second.port, "nook.example.test", "/healthz")).status, 200);
        }
        finally {
            await stopServe(second);
        }
    });
});

describe("a stop and a restart", () => {
    test("SIGTERM stops cleanly; after a restart the owner, a token and the signing key are the same", async () => {
        const dir = makeTempDir();
        const dataDir = join(dir, "data");
        const first = await startServe(serveEnv(dataDir, owner(dir)));
        const created = await runNook(["admin", "token", "create", "--login", "robin", "--name", "e2e", "--personal", "--data-dir", dataDir, "--json"]);
        assert.equal(created.code, 0, created.stderr);
        const { token, id } = JSON.parse(created.stdout) as { token: string; id: string };
        const stopped = await stopServe(first);
        assert.equal(stopped.code, 0);
        assert.deepEqual(logLines(first.stdout()).slice(-2).map((line) => line.msg), ["stopping", "stopped"]);

        const second = await startServe(serveEnv(dataDir));
        try {
            assert.equal(second.listening.signingKeyId, first.listening.signingKeyId);
            const database = openPlatformDatabase(dataPaths(dataDir));
            try {
                const principal = authenticateBearer(database, `Bearer ${token}`);
                assert.deepEqual({ ...principal, accountId: undefined }, { accountId: undefined, login: "robin", role: "owner", credentialId: id, kind: "personal", appId: null });
                const account = database.identity.findAccountByLogin("robin")!;
                assert.equal(await verifyPassword(OWNER_PASSWORD, database.identity.getPasswordHash(account.id)), true);
            }
            finally {
                database.close();
            }
        }
        finally {
            await stopServe(second);
        }
    });
});

describe("nook admin against a running server", () => {
    test("creates accounts, resets a password, and creates, lists and revokes tokens", async () => {
        const dir = makeTempDir();
        const dataDir = join(dir, "data");
        const server = await startServe(serveEnv(dataDir, owner(dir)));
        const admin = (...args: string[]) => runNook(["admin", ...args, "--data-dir", dataDir]);
        try {
            const member = await admin("account", "create", "--login", "Kim", "--role", "member", "--email", "kim@example.test", "--password-file", passwordFile(dir));
            assert.equal(member.code, 0, member.stderr);
            assert.match(member.stdout, /^Created member kim \(usr_[A-Za-z0-9_-]{22}\)\.\n$/);
            const duplicate = await admin("account", "create", "--login", "kim", "--role", "member", "--password-file", passwordFile(dir));
            assert.equal(duplicate.code, 1);
            assert.match(duplicate.stderr, /exists already/);
            const argumentPassword = await admin("account", "create", "--login", "lee", "--role", "owner");
            assert.match(argumentPassword.stderr, /--password-file <file> or --password-stdin/);

            const list = JSON.parse((await admin("account", "list", "--json")).stdout) as { accounts: { login: string; role: string }[] };
            assert.deepEqual(list.accounts.map(({ login, role }) => [login, role]), [["kim", "member"], ["robin", "owner"]]);

            const memberToken = await admin("token", "create", "--login", "kim", "--name", "nope", "--personal");
            assert.equal(memberToken.code, 1);
            assert.match(memberToken.stderr, /Only owners hold tokens/);

            const reset = await admin("account", "reset-password", "--login", "robin", "--password-file", passwordFile(dir, "a brand new passphrase"));
            assert.equal(reset.code, 0, reset.stderr);

            const before = (await admin("token", "list", "--json")).stdout;
            for (const scope of [[], ["notes"], ["--personal", "notes"], ["--app="], ["--apps", "notes"], ["--app", "missing"], ["--app", "notes", "--personal"], ["--app", "notes", "--app", "other"], ["--personal", "--personal"]]) {
                const refused = await admin("token", "create", "--login", "robin", "--name", "ci", ...scope);
                assert.equal(refused.code, 1, JSON.stringify(scope));
                assert.equal(refused.stdout, "");
            }
            assert.equal((await admin("token", "list", "--json")).stdout, before);

            const created = JSON.parse((await admin("token", "create", "--login", "robin", "--name", "ci", "--personal", "--expires-in-days", "30", "--json")).stdout) as { id: string; token: string; expiresAt: string };
            assert.match(created.token, /^nook_personal_[A-Za-z0-9_-]{43}$/);
            assert.ok(Date.parse(created.expiresAt) > Date.now() + 29 * 86_400_000);
            const tokens = JSON.parse((await admin("token", "list", "--json")).stdout) as { tokens: { id: string; status: string; login: string }[] };
            assert.deepEqual(tokens.tokens.map(({ id, status, login }) => ({ id, status, login })), [{ id: created.id, status: "active", login: "robin" }]);
            assert.equal(JSON.stringify(tokens).includes(created.token), false);
            assert.equal((await admin("token", "revoke", created.id)).code, 0);
            const again = await admin("token", "revoke", created.id);
            assert.equal(again.code, 1);

            const database = openPlatformDatabase(dataPaths(dataDir));
            try {
                assert.equal(authenticateBearer(database, `Bearer ${created.token}`), null);
                const robin = database.identity.findAccountByLogin("robin")!;
                assert.equal(await verifyPassword("a brand new passphrase", database.identity.getPasswordHash(robin.id)), true);
            }
            finally {
                database.close();
            }
            assert.equal((await http(server.port, "nook.example.test", "/healthz")).status, 200);
        }
        finally {
            await stopServe(server);
        }
    });

    test("refuses a missing data directory instead of creating one", async () => {
        const dir = makeTempDir();
        const run = await runNook(["admin", "account", "list", "--data-dir", join(dir, "typo")]);
        assert.equal(run.code, 1);
        assert.match(run.stderr, /^No data directory at /);
        assert.equal(existsSync(join(dir, "typo")), false);
    });
});
