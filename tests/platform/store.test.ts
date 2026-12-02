import assert from "node:assert/strict";
import { createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { ensureOwner } from "../../dist/platform/bootstrap.js";
import { ConfigError } from "../../dist/platform/config.js";
import { authenticateBearer, hashSecret, issueCredential, mayManageApp, newCredentialToken } from "../../dist/platform/credentials.js";
import { DataDirLockedError, lockDataDir, prepareDataDir, type DataPaths } from "../../dist/platform/data-dir.js";
import { PLATFORM_APPLICATION_ID, PLATFORM_MIGRATIONS } from "../../dist/platform/migrations.js";
import { hashPassword, verifyPassword } from "../../dist/platform/passwords.js";
import { RateLimiter, rateLimitedResponse } from "../../dist/platform/rate-limit.js";
import { loadPlatformSecrets } from "../../dist/platform/secrets.js";
import { openPlatformDatabase, type PlatformDatabase } from "../../dist/platform/sqlite-stores.js";
import type { Migration } from "../../dist/platform/sqlite.js";
import { makeTempDir } from "./helpers.ts";

function freshPaths(): DataPaths {
    return prepareDataDir(join(makeTempDir(), "data"));
}

function withDatabase<T>(paths: DataPaths, body: (database: PlatformDatabase) => T, migrations?: readonly Migration[]): T {
    const database = openPlatformDatabase(paths, migrations);
    try {
        return body(database);
    }
    finally {
        database.close();
    }
}

function pragma(path: string, name: string): number {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        return (db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name];
    }
    finally {
        db.close();
    }
}

describe("platform.sqlite format and migrations", () => {
    test("a new file gets the newest format version and the nook application id, with no snapshot", () => {
        const paths = freshPaths();
        withDatabase(paths, () => undefined);
        assert.equal(pragma(paths.platformDatabase, "user_version"), PLATFORM_MIGRATIONS.length);
        assert.equal(pragma(paths.platformDatabase, "application_id"), PLATFORM_APPLICATION_ID);
        assert.deepEqual(readdirSync(paths.snapshots), []);
    });

    test("a migration added later runs once, after a snapshot of the file as it was", () => {
        const paths = freshPaths();
        withDatabase(paths, ({ identity }) => identity.createAccount({ login: "robin", role: "owner" }));
        let runs = 0;
        const added: Migration = {
            version: PLATFORM_MIGRATIONS.length + 1,
            name: "test-notes",
            up(db) {
                runs += 1;
                db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT; INSERT INTO notes (body) VALUES ('migrated');");
            }
        };
        const migrations = [...PLATFORM_MIGRATIONS, added];
        // With nothing masked, the snapshot of the file that holds the keys is private only if nook makes it so.
        const umask = process.umask(0);
        try {
            withDatabase(paths, () => undefined, migrations);
        }
        finally {
            process.umask(umask);
        }
        withDatabase(paths, () => undefined, migrations);
        assert.equal(runs, 1);
        assert.equal(pragma(paths.platformDatabase, "user_version"), added.version);

        const snapshots = readdirSync(paths.snapshots);
        assert.equal(snapshots.length, 1);
        assert.match(snapshots[0], new RegExp(`^platform\\.v${PLATFORM_MIGRATIONS.length}\\.\\d{8}-\\d{2}h\\d{2}m\\d{2}s\\.sqlite$`));
        const snapshot = join(paths.snapshots, snapshots[0]);
        assert.equal(statSync(snapshot).mode & 0o777, 0o600);
        assert.equal(pragma(snapshot, "user_version"), PLATFORM_MIGRATIONS.length);
        const copy = new DatabaseSync(snapshot, { readOnly: true });
        try {
            assert.deepEqual(copy.prepare("SELECT login FROM accounts").all().map((row) => row.login), ["robin"]);
            assert.equal(copy.prepare("SELECT name FROM sqlite_master WHERE name = 'notes'").get(), undefined);
        }
        finally {
            copy.close();
        }
        const migrated = new DatabaseSync(paths.platformDatabase, { readOnly: true });
        try {
            assert.deepEqual(migrated.prepare("SELECT body FROM notes").all().map((row) => row.body), ["migrated"]);
        }
        finally {
            migrated.close();
        }
    });

    test("a migration that fails leaves the file at its old version", () => {
        const paths = freshPaths();
        withDatabase(paths, () => undefined);
        const broken: Migration = { version: PLATFORM_MIGRATIONS.length + 1, name: "broken", up(db) { db.exec("CREATE TABLE half (id INTEGER); SELECT * FROM missing_table;"); } };
        assert.throws(() => openPlatformDatabase(paths, [...PLATFORM_MIGRATIONS, broken]), /no such table/);
        assert.equal(pragma(paths.platformDatabase, "user_version"), PLATFORM_MIGRATIONS.length);
        withDatabase(paths, () => undefined);
    });

    test("a file written by a newer nook is refused, not touched", () => {
        const paths = freshPaths();
        withDatabase(paths, () => undefined);
        const db = new DatabaseSync(paths.platformDatabase);
        db.exec(`PRAGMA user_version = ${PLATFORM_MIGRATIONS.length + 5}`);
        db.close();
        assert.throws(() => openPlatformDatabase(paths), /has format version \d+, but this nook supports up to version \d+\. It was written by a newer nook/);
        assert.equal(pragma(paths.platformDatabase, "user_version"), PLATFORM_MIGRATIONS.length + 5);
    });

    test("a SQLite file of another kind is refused", () => {
        const paths = freshPaths();
        const db = new DatabaseSync(paths.platformDatabase);
        db.exec("CREATE TABLE stranger (id INTEGER)");
        db.close();
        assert.throws(() => openPlatformDatabase(paths), /has tables but no nook format version/);
        const other = freshPaths();
        const foreign = new DatabaseSync(other.platformDatabase);
        foreign.exec("PRAGMA application_id = 42");
        foreign.close();
        assert.throws(() => openPlatformDatabase(other), /not a nook database of this kind/);
    });

    test("migrations must be numbered from 1 with no gaps", () => {
        const gap: Migration = { version: PLATFORM_MIGRATIONS.length + 2, name: "gap", up() {} };
        assert.throws(() => openPlatformDatabase(freshPaths(), [...PLATFORM_MIGRATIONS, gap]), /expected \d+/);
    });
});

describe("the data directory lock", () => {
    test("holds off a second holder until released", () => {
        const paths = freshPaths();
        const lock = lockDataDir(paths);
        assert.throws(() => lockDataDir(paths), DataDirLockedError);
        lock.release();
        lockDataDir(paths).release();
    });
});

describe("secrets", () => {
    test("are generated once and read back unchanged after reopening", () => {
        const paths = freshPaths();
        const first = withDatabase(paths, ({ platform }) => loadPlatformSecrets(platform));
        const second = withDatabase(paths, ({ platform }) => loadPlatformSecrets(platform));
        assert.equal(second.signingKey.kid, first.signingKey.kid);
        assert.deepEqual(second.signingKey.publicJwk, first.signingKey.publicJwk);
        assert.deepEqual(second.publishedKeys, [first.signingKey.publicJwk]);
        assert.equal(second.pairwiseSecret, first.pairwiseSecret);
        assert.equal(second.cursorSecret, first.cursorSecret);
        assert.notEqual(first.pairwiseSecret, first.cursorSecret);
        assert.match(first.pairwiseSecret, /^[A-Za-z0-9_-]{43}$/);
        const signature = sign("sha256", Buffer.from("payload"), { key: first.signingKey.privateKey, dsaEncoding: "ieee-p1363" });
        assert.equal(signature.length, 64);
        const published = createPublicKey({ key: second.signingKey.publicJwk, format: "jwk" });
        assert.equal(verify("sha256", Buffer.from("payload"), { key: published, dsaEncoding: "ieee-p1363" }, signature), true);
    });

    test("the published key has exactly the fields the verifier in src/auth.ts accepts", () => {
        const { signingKey } = withDatabase(freshPaths(), ({ platform }) => loadPlatformSecrets(platform));
        assert.deepEqual(Object.keys(signingKey.publicJwk).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"]);
        assert.equal(signingKey.publicJwk.alg, "ES256");
        assert.match(signingKey.publicJwk.x, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(JSON.stringify(signingKey.publicJwk).includes("\"d\""), false);
    });
});

describe("passwords", () => {
    test("verify only the password they were made from", async () => {
        const stored = await hashPassword("a long enough secret");
        assert.match(stored, /^scrypt\$32768\$8\$3\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
        assert.equal(await verifyPassword("a long enough secret", stored), true);
        assert.equal(await verifyPassword("a long enough secreT", stored), false);
        assert.equal(await verifyPassword("a long enough secret", null), false);
        assert.equal(await verifyPassword("a long enough secret", "scrypt$1$1$1$x$y"), false);
        assert.notEqual(await hashPassword("a long enough secret"), stored);
    });
});

describe("credentials", () => {
    function setUp(paths: DataPaths) {
        return withDatabase(paths, ({ platform, identity }) => {
            const owner = identity.createAccount({ login: "robin", role: "owner" });
            const other = identity.createAccount({ login: "kim", role: "owner" });
            const notes = platform.createApp({ ownerId: owner.id, slug: "notes", name: "Notes" });
            const todo = platform.createApp({ ownerId: owner.id, slug: "todo", name: "Todo" });
            const theirs = platform.createApp({ ownerId: other.id, slug: "theirs", name: "Theirs" });
            return { owner, other, notes, todo, theirs };
        });
    }

    test("a bearer token names its owner, role and scope, also after reopening", () => {
        const paths = freshPaths();
        const { owner, notes } = setUp(paths);
        const issued = withDatabase(paths, ({ platform }) => ({
            personal: issueCredential(platform, { ownerId: owner.id, kind: "personal", name: "laptop" }),
            app: issueCredential(platform, { ownerId: owner.id, kind: "app", name: "ci", appId: notes.id })
        }));
        assert.match(issued.personal.token, /^nook_personal_[A-Za-z0-9_-]{43}$/);
        withDatabase(paths, (database) => {
            assert.deepEqual(authenticateBearer(database, `Bearer ${issued.personal.token}`), { accountId: owner.id, login: "robin", role: "owner", credentialId: issued.personal.credential.id, kind: "personal", appId: null });
            assert.deepEqual(authenticateBearer(database, `bearer  ${issued.app.token}`), { accountId: owner.id, login: "robin", role: "owner", credentialId: issued.app.credential.id, kind: "app", appId: notes.id });
            assert.notEqual(database.platform.listCredentials(owner.id)[0].lastUsedAt, null);
            const stored = JSON.stringify(database.platform.listCredentials());
            assert.equal(stored.includes(issued.personal.token), false);
        });
    });

    test("a missing, malformed, unknown, revoked or expired token is nobody", () => {
        const paths = freshPaths();
        const { owner } = setUp(paths);
        withDatabase(paths, (database) => {
            const { credential, token } = issueCredential(database.platform, { ownerId: owner.id, kind: "personal", name: "x" });
            const expiring = issueCredential(database.platform, { ownerId: owner.id, kind: "personal", name: "y", expiresAt: Date.now() + 1000 });
            for (const header of [undefined, null, "", token, `Basic ${token}`, "Bearer nook_personal_short", `Bearer ${newCredentialToken("personal")}`]) {
                assert.equal(authenticateBearer(database, header), null, String(header));
            }
            assert.equal(authenticateBearer(database, `Bearer ${expiring.token}`, Date.now() + 2000), null);
            assert.equal(database.platform.revokeCredential(credential.id, Date.now(), "someone-else"), false);
            assert.equal(database.platform.revokeCredential(credential.id, Date.now(), owner.id), true);
            assert.equal(authenticateBearer(database, `Bearer ${token}`), null);
        });
    });

    test("mayManageApp requires an owner, the app's owner, and the app of an app-scoped token", () => {
        const paths = freshPaths();
        const { owner, notes, todo, theirs } = setUp(paths);
        const principal = { accountId: owner.id, login: "robin", role: "owner" as const, credentialId: "cred_x", kind: "personal" as const, appId: null };
        assert.equal(mayManageApp(principal, notes), true);
        assert.equal(mayManageApp(principal, theirs), false);
        assert.equal(mayManageApp({ ...principal, kind: "app", appId: notes.id }, notes), true);
        assert.equal(mayManageApp({ ...principal, kind: "app", appId: notes.id }, todo), false);
        assert.equal(mayManageApp({ ...principal, role: "member" }, notes), false);
        assert.equal(mayManageApp(null, notes), false);
    });

    test("an app-scoped credential needs an app, and a deleted owner takes its credentials along", () => {
        const paths = freshPaths();
        withDatabase(paths, ({ platform, identity }) => {
            const owner = identity.createAccount({ login: "robin", role: "owner" });
            assert.throws(() => issueCredential(platform, { ownerId: owner.id, kind: "app", name: "x" }), /CHECK constraint/);
            issueCredential(platform, { ownerId: owner.id, kind: "personal", name: "x" });
            assert.equal(identity.deleteAccount(owner.id), true);
            assert.deepEqual(platform.listCredentials(), []);
        });
    });
});

describe("the CLI sign-in exchange", () => {
    test("pending until approved, then hands out one credential, then gone", () => {
        withDatabase(freshPaths(), (database) => {
            const owner = database.identity.createAccount({ login: "robin", role: "owner" });
            const pollSecret = "poll-secret";
            const signIn = database.platform.createCliSignIn({ userCode: "ABCD-EFGH", pollSecretHash: hashSecret(pollSecret), expiresAt: Date.now() + 60_000 });
            const token = newCredentialToken("session");
            const credential = { kind: "session" as const, name: "CLI sign-in", appId: null, secretHash: hashSecret(token), expiresAt: null };
            assert.deepEqual(database.platform.exchangeCliSignIn(signIn.id, hashSecret(pollSecret), Date.now(), credential), { status: "pending" });
            assert.equal(database.platform.findCliSignInByUserCode("ABCD-EFGH")?.id, signIn.id);
            assert.equal(database.platform.approveCliSignIn(signIn.id, owner.id, Date.now()), true);
            assert.equal(database.platform.approveCliSignIn(signIn.id, owner.id, Date.now()), false);
            assert.deepEqual(database.platform.exchangeCliSignIn(signIn.id, hashSecret("wrong"), Date.now(), credential), { status: "gone" });
            const approved = database.platform.exchangeCliSignIn(signIn.id, hashSecret(pollSecret), Date.now(), credential);
            assert.equal(approved.status, "approved");
            assert.equal(authenticateBearer(database, `Bearer ${token}`)?.kind, "session");
            assert.deepEqual(database.platform.exchangeCliSignIn(signIn.id, hashSecret(pollSecret), Date.now(), credential), { status: "gone" });
            assert.equal(database.platform.getCliSignIn(signIn.id)?.status, "consumed");
            assert.equal(database.platform.listCredentials().length, 1);
        });
    });

    test("an expired sign-in can be neither approved nor exchanged", () => {
        withDatabase(freshPaths(), (database) => {
            const owner = database.identity.createAccount({ login: "robin", role: "owner" });
            const signIn = database.platform.createCliSignIn({ userCode: "WXYZ", pollSecretHash: hashSecret("s"), expiresAt: Date.now() - 1 });
            assert.equal(database.platform.approveCliSignIn(signIn.id, owner.id, Date.now()), false);
            assert.deepEqual(database.platform.exchangeCliSignIn(signIn.id, hashSecret("s"), Date.now(), { kind: "session", name: "x", appId: null, secretHash: "h", expiresAt: null }), { status: "gone" });
        });
    });
});

describe("the identity store", () => {
    test("accounts: logins are case-insensitive and unique, and the owner check sees roles", () => {
        withDatabase(freshPaths(), ({ identity }) => {
            assert.equal(identity.hasOwner(), false);
            const kim = identity.createAccount({ login: "Kim", role: "member", email: "Kim@Example.Test" });
            assert.equal(kim.login, "kim");
            assert.equal(kim.email, "kim@example.test");
            assert.equal(identity.hasOwner(), false);
            assert.throws(() => identity.createAccount({ login: "KIM", role: "owner" }), /UNIQUE/);
            assert.throws(() => identity.createAccount({ login: "-bad", role: "owner" }), /Invalid login/);
            assert.equal(identity.updateAccount(kim.id, { role: "owner" })?.role, "owner");
            assert.equal(identity.hasOwner(), true);
            assert.equal(identity.findAccountByLogin("KIM")?.id, kim.id);
        });
    });

    test("an authorization code is consumed at most once and only before it expires", () => {
        withDatabase(freshPaths(), ({ identity }) => {
            const account = identity.createAccount({ login: "robin", role: "owner" });
            const code = { accountId: account.id, clientId: "origin:https://notes-nook.example.test", redirectUri: "https://notes-nook.example.test/auth/callback", codeChallenge: "challenge", pii: true };
            identity.createAuthorizationCode({ ...code, codeHash: "live", expiresAt: Date.now() + 60_000 });
            identity.createAuthorizationCode({ ...code, codeHash: "stale", expiresAt: Date.now() - 1 });
            const consumed = identity.consumeAuthorizationCode("live", Date.now());
            assert.deepEqual({ ...consumed, createdAt: 0, expiresAt: 0 }, { ...code, createdAt: 0, expiresAt: 0 });
            assert.equal(identity.consumeAuthorizationCode("live", Date.now()), null);
            assert.equal(identity.consumeAuthorizationCode("stale", Date.now()), null);
        });
    });

    test("a refresh token rotates once per value, a rotated one is recognised as reused, and revocation is a flag", () => {
        withDatabase(freshPaths(), ({ identity }) => {
            const account = identity.createAccount({ login: "robin", role: "owner" });
            const session = identity.createSignInSession({ accountId: account.id, clientId: "origin:https://notes-nook.example.test", pii: false, refreshHash: "r1", expiresAt: Date.now() + 60_000 });
            assert.equal(identity.rotateRefreshToken(session.id, "r1", "r2", Date.now()), true);
            assert.equal(identity.rotateRefreshToken(session.id, "r1", "r3", Date.now()), false);
            assert.equal(identity.findSignInSessionByRefreshHash("r2")?.match, "current");
            assert.equal(identity.findSignInSessionByRefreshHash("r1")?.match, "previous");
            assert.equal(identity.findSignInSessionByRefreshHash("r3"), null);
            identity.revokeSignInSession(session.id, 1234);
            assert.equal(identity.getSignInSession(session.id)?.revokedAt, 1234);
            assert.equal(identity.rotateRefreshToken(session.id, "r2", "r4", Date.now()), false);
        });
    });

    test("browser sessions end on expiry, on revocation, and on a password reset", () => {
        withDatabase(freshPaths(), ({ identity }) => {
            const account = identity.createAccount({ login: "robin", role: "owner" });
            const now = Date.now();
            const live = identity.createBrowserSession({ tokenHash: "a", accountId: account.id, expiresAt: now + 60_000 });
            identity.createBrowserSession({ tokenHash: "b", accountId: account.id, expiresAt: now + 60_000 });
            identity.createBrowserSession({ tokenHash: "old", accountId: account.id, expiresAt: now - 1 });
            assert.equal(identity.findBrowserSession("a", now)?.account.login, "robin");
            assert.equal(identity.findBrowserSession("old", now), null);
            identity.revokeBrowserSession(live.id, now);
            assert.equal(identity.findBrowserSession("a", now), null);
            const signIn = identity.createSignInSession({ accountId: account.id, clientId: "origin:https://notes-nook.example.test", pii: false, refreshHash: "r", expiresAt: now + 60_000 });
            identity.revokeAccountSessions(account.id, now);
            assert.equal(identity.findBrowserSession("b", now), null);
            assert.equal(identity.getSignInSession(signIn.id)?.revokedAt, now);
        });
    });

    test("expired browser sessions, authorization codes, sign-in sessions and CLI sign-ins are deleted; live ones stay", () => {
        const paths = freshPaths();
        const now = Date.now();
        withDatabase(paths, ({ identity, platform }) => {
            const account = identity.createAccount({ login: "robin", role: "owner" });
            const clientId = "origin:https://notes-nook.example.test";
            for (const [name, expiresAt] of [["live", now + 60_000], ["old", now - 1]] as const) {
                identity.createBrowserSession({ tokenHash: `browser-${name}`, accountId: account.id, expiresAt });
                identity.createAuthorizationCode({ codeHash: `code-${name}`, accountId: account.id, clientId, redirectUri: "https://notes-nook.example.test/auth/callback", codeChallenge: "challenge", pii: false, expiresAt });
                identity.createSignInSession({ accountId: account.id, clientId, pii: false, refreshHash: `refresh-${name}`, expiresAt });
                platform.createCliSignIn({ userCode: `CODE-${name.toUpperCase()}`, pollSecretHash: name, expiresAt });
            }
            assert.equal(identity.deleteExpired(now) + platform.deleteExpiredCliSignIns(now), 4);
        });
        const db = new DatabaseSync(paths.platformDatabase, { readOnly: true });
        try {
            for (const table of ["browser_sessions", "authorization_codes", "sign_in_sessions", "cli_sign_ins"]) {
                assert.deepEqual(db.prepare(`SELECT expires_at > ? AS live FROM ${table}`).all(now).map((row) => row.live), [1], table);
            }
        }
        finally {
            db.close();
        }
    });
});

describe("the platform store", () => {
    test("apps carry an owner, a unique slug, versions, and a server environment kept out of the record", () => {
        withDatabase(freshPaths(), ({ platform, identity }) => {
            const owner = identity.createAccount({ login: "robin", role: "owner" });
            const app = platform.createApp({ ownerId: owner.id, slug: "notes", name: "Notes" });
            assert.match(app.id, /^app_[A-Za-z0-9_-]{16}$/);
            assert.equal(app.status, "active");
            assert.throws(() => platform.createApp({ ownerId: owner.id, slug: "notes", name: "Again" }), /UNIQUE/);
            assert.throws(() => platform.createApp({ ownerId: owner.id, slug: "Not A Slug", name: "Bad" }), /Invalid app slug/);
            assert.throws(() => platform.createApp({ ownerId: "usr_nobody", slug: "orphan", name: "Orphan" }), /FOREIGN KEY/);
            platform.setAppServerEnv(app.id, { API_KEY: "secret-value" });
            const updated = platform.updateApp(app.id, { intendedVersion: "sha256:abc", status: "archived" });
            assert.deepEqual([updated?.intendedVersion, updated?.activeVersion, updated?.status], ["sha256:abc", null, "archived"]);
            assert.deepEqual(platform.getAppServerEnv(app.id), { API_KEY: "secret-value" });
            assert.equal(JSON.stringify([platform.getApp(app.id), platform.listApps(owner.id)]).includes("secret-value"), false);
            assert.equal(platform.getAppBySlug("notes")?.id, app.id);
            assert.throws(() => identity.deleteAccount(owner.id), /FOREIGN KEY/);
        });
    });

    test("the registry refuses a malformed app id on disk", () => {
        const paths = freshPaths();
        const app = withDatabase(paths, ({ platform, identity }) => platform.createApp({ ownerId: identity.createAccount({ login: "robin", role: "owner" }).id, slug: "notes", name: "Notes" }));
        const db = new DatabaseSync(paths.platformDatabase);
        try {
            db.prepare("UPDATE apps SET id = ? WHERE id = ?").run("bad_1234567890123456", app.id);
        }
        finally {
            db.close();
        }
        withDatabase(paths, ({ platform }) => {
            assert.throws(() => platform.listApps(app.ownerId), /Invalid app id in platform.sqlite/);
        });
    });

    test("an app records when a deploy last made a version active, and nothing else moves that time", () => {
        withDatabase(freshPaths(), ({ platform, identity }) => {
            const owner = identity.createAccount({ login: "robin", role: "owner" });
            const app = platform.createApp({ ownerId: owner.id, slug: "notes", name: "Notes", intendedVersion: "sha256:one" });
            assert.equal(app.deployedAt, null);
            const before = Date.now();
            const deployed = platform.updateApp(app.id, { activeVersion: "sha256:one", intendedVersion: null })!;
            assert.ok(deployed.deployedAt !== null && deployed.deployedAt >= before && deployed.deployedAt <= Date.now());
            for (const patch of [{ status: "archived" as const }, { status: "active" as const }, { intendedVersion: "sha256:two" }, { intendedVersion: null }]) {
                assert.equal(platform.updateApp(app.id, patch)!.deployedAt, deployed.deployedAt, JSON.stringify(patch));
            }
            assert.equal(platform.listApps(owner.id)[0].deployedAt, deployed.deployedAt);
        });
    });
});

describe("ensureOwner", () => {
    test("creates the first owner from the bootstrap, ignores it once one exists, and refuses to start without either", async () => {
        const paths = freshPaths();
        const database = openPlatformDatabase(paths);
        try {
            await assert.rejects(ensureOwner(database.identity, null), (error: unknown) => error instanceof ConfigError && error.variable === "NOOK_OWNER_LOGIN");
            const created = await ensureOwner(database.identity, { login: "robin", password: "a long enough secret" });
            assert.equal(created?.role, "owner");
            assert.equal(await verifyPassword("a long enough secret", database.identity.getPasswordHash(created!.id)), true);
            assert.equal(await ensureOwner(database.identity, { login: "other", password: "a long enough secret" }), null);
            assert.equal(await ensureOwner(database.identity, null), null);
            assert.equal(database.identity.listAccounts().length, 1);
        }
        finally {
            database.close();
        }
    });
});

describe("the rate limiter", () => {
    test("allows the limit per key and window, then answers in the shape the CLI renders", async () => {
        let now = 1_000_000;
        const limiter = new RateLimiter({ limit: 2, windowMs: 1000, now: () => now });
        assert.equal(limiter.take("robin").allowed, true);
        assert.equal(limiter.take("robin").allowed, true);
        const blocked = limiter.take("robin");
        assert.deepEqual(blocked, { allowed: false, remaining: 0, resetAt: 1_001_000 });
        assert.equal(limiter.take("kim").allowed, true);
        now += 1000;
        assert.equal(limiter.take("robin").allowed, true);
        limiter.reset("kim");
        assert.equal(limiter.take("kim").remaining, 1);
        const bounded = new RateLimiter({ limit: 1, windowMs: 1000, maxKeys: 3, now: () => now });
        now = 0;
        bounded.take("a");
        now = 600;
        bounded.take("b");
        bounded.take("c");
        now = 1100;
        // "a" expired, so it goes first and "b" keeps its count.
        bounded.take("d");
        assert.equal(bounded.take("b").allowed, false);
        // Full of live windows: the oldest, "b", is dropped to make room, and with it its count.
        bounded.take("e");
        assert.equal(bounded.take("b").allowed, true);
        assert.equal(bounded.take("e").allowed, false);
        const response = rateLimitedResponse({ allowed: false, remaining: 0, resetAt: Date.now() + 30_000 }, "sign-in");
        assert.equal(response.status, 429);
        assert.equal(response.headers.get("retry-after"), "30");
        const body = await response.json() as Record<string, string>;
        assert.equal(body.bucket, "sign-in");
        assert.equal(typeof body.error, "string");
        assert.ok(Date.parse(body.resetAt) > Date.now());
    });
});
