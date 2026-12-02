import { randomBytes } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { APP_SLUG_PATTERN } from "./config.js";
import type { DataPaths } from "./data-dir.js";
import { PLATFORM_APPLICATION_ID, PLATFORM_MIGRATIONS } from "./migrations.js";
import { checkpointAndClose, openMigratedDatabase, transaction, type Migration, type SqlRow } from "./sqlite.js";
import type {
    Account,
    AppPatch,
    AppRecord,
    AppStatus,
    AuthorizationCode,
    BrowserSession,
    CliSignIn,
    CliSignInExchange,
    Credential,
    CredentialKind,
    IdentityStore,
    NewAccount,
    NewCredential,
    PlatformStore,
    Role,
    SignInSession
} from "./stores.js";

export type PlatformDatabase = { platform: SqlitePlatformStore; identity: SqliteIdentityStore; close(): void };

/** Opens platform.sqlite, migrated to the newest format. The server and the admin subcommands share it. */
export function openPlatformDatabase(paths: DataPaths, migrations: readonly Migration[] = PLATFORM_MIGRATIONS): PlatformDatabase {
    const db = openMigratedDatabase(paths.platformDatabase, { applicationId: PLATFORM_APPLICATION_ID, migrations, snapshotDir: paths.snapshots });
    return { platform: new SqlitePlatformStore(db), identity: new SqliteIdentityStore(db), close: () => checkpointAndClose(db) };
}

export function newId(prefix: string, bytes = 12): string {
    return `${prefix}_${randomBytes(bytes).toString("base64url")}`;
}

function text(value: SQLOutputValue | undefined): string {
    if (typeof value !== "string") {
        throw new Error(`Expected a text column, got ${typeof value}.`);
    }
    return value;
}

function textOrNull(value: SQLOutputValue | undefined): string | null {
    return value === null || value === undefined ? null : text(value);
}

function int(value: SQLOutputValue | undefined): number {
    if (typeof value !== "number") {
        throw new Error(`Expected an integer column, got ${typeof value}.`);
    }
    return value;
}

function intOrNull(value: SQLOutputValue | undefined): number | null {
    return value === null || value === undefined ? null : int(value);
}

export function normalizeLogin(login: string): string {
    return login.trim().toLowerCase();
}

const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62})$/;

export function assertValidLogin(login: string): void {
    if (!LOGIN_PATTERN.test(login)) {
        throw new Error(`Invalid login ${JSON.stringify(login)}. Use 1 to 63 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.`);
    }
}

function toAccount(row: SqlRow): Account {
    return {
        id: text(row.id),
        login: text(row.login),
        email: textOrNull(row.email),
        emailVerified: row.email_verified === 1,
        displayName: textOrNull(row.display_name),
        role: text(row.role) as Role,
        createdAt: int(row.created_at),
        updatedAt: int(row.updated_at)
    };
}

function toBrowserSession(row: SqlRow): BrowserSession {
    return { id: text(row.id), accountId: text(row.account_id), createdAt: int(row.created_at), expiresAt: int(row.expires_at), revokedAt: intOrNull(row.revoked_at) };
}

function toSignInSession(row: SqlRow): SignInSession {
    return {
        id: text(row.id),
        accountId: text(row.account_id),
        clientId: text(row.client_id),
        pii: row.pii === 1,
        createdAt: int(row.created_at),
        refreshedAt: int(row.refreshed_at),
        expiresAt: int(row.expires_at),
        revokedAt: intOrNull(row.revoked_at)
    };
}

const ACCOUNT_COLUMNS = "id, login, email, email_verified, display_name, role, created_at, updated_at";

export class SqliteIdentityStore implements IdentityStore {
    constructor(private readonly db: DatabaseSync) {}

    createAccount(account: NewAccount): Account {
        const login = normalizeLogin(account.login);
        assertValidLogin(login);
        const now = Date.now();
        const id = newId("usr", 16);
        this.db.prepare(`INSERT INTO accounts (id, login, email, email_verified, display_name, role, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, login, account.email?.trim().toLowerCase() || null, account.emailVerified ? 1 : 0, account.displayName ?? null, account.role, account.passwordHash ?? null, now, now
        );
        return this.getAccount(id)!;
    }

    getAccount(id: string): Account | null {
        const row = this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`).get(id) as SqlRow | undefined;
        return row ? toAccount(row) : null;
    }

    findAccountByLogin(login: string): Account | null {
        const row = this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE login = ?`).get(normalizeLogin(login)) as SqlRow | undefined;
        return row ? toAccount(row) : null;
    }

    listAccounts(): Account[] {
        return (this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY login`).all() as SqlRow[]).map(toAccount);
    }

    hasOwner(): boolean {
        return this.db.prepare("SELECT 1 FROM accounts WHERE role = 'owner' LIMIT 1").get() !== undefined;
    }

    updateAccount(id: string, patch: { email?: string | null; emailVerified?: boolean; displayName?: string | null; role?: Role }): Account | null {
        const current = this.getAccount(id);
        if (!current) {
            return null;
        }
        const email = patch.email === undefined ? current.email : patch.email?.trim().toLowerCase() || null;
        this.db.prepare("UPDATE accounts SET email = ?, email_verified = ?, display_name = ?, role = ?, updated_at = ? WHERE id = ?").run(
            email,
            (patch.emailVerified ?? (email === current.email && current.emailVerified)) ? 1 : 0,
            patch.displayName === undefined ? current.displayName : patch.displayName,
            patch.role ?? current.role,
            Date.now(),
            id
        );
        return this.getAccount(id);
    }

    deleteAccount(id: string): boolean {
        return Number(this.db.prepare("DELETE FROM accounts WHERE id = ?").run(id).changes) === 1;
    }

    getPasswordHash(accountId: string): string | null {
        const row = this.db.prepare("SELECT password_hash FROM accounts WHERE id = ?").get(accountId) as SqlRow | undefined;
        return row ? textOrNull(row.password_hash) : null;
    }

    setPasswordHash(accountId: string, passwordHash: string | null): void {
        this.db.prepare("UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?").run(passwordHash, Date.now(), accountId);
    }

    revokeAccountSessions(accountId: string, now: number): void {
        transaction(this.db, () => {
            this.db.prepare("UPDATE browser_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, accountId);
            this.db.prepare("UPDATE sign_in_sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, accountId);
            this.db.prepare("UPDATE authorization_codes SET consumed_at = ? WHERE account_id = ? AND consumed_at IS NULL").run(now, accountId);
        });
    }

    createBrowserSession(session: { tokenHash: string; accountId: string; expiresAt: number }): BrowserSession {
        const id = newId("bws");
        const now = Date.now();
        this.db.prepare("INSERT INTO browser_sessions (id, token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(id, session.tokenHash, session.accountId, now, session.expiresAt);
        return { id, accountId: session.accountId, createdAt: now, expiresAt: session.expiresAt, revokedAt: null };
    }

    findBrowserSession(tokenHash: string, now: number): { session: BrowserSession; account: Account } | null {
        const row = this.db.prepare("SELECT * FROM browser_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?").get(tokenHash, now) as SqlRow | undefined;
        if (!row) {
            return null;
        }
        const session = toBrowserSession(row);
        const account = this.getAccount(session.accountId);
        return account ? { session, account } : null;
    }

    revokeBrowserSession(id: string, now: number): void {
        this.db.prepare("UPDATE browser_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
    }

    createAuthorizationCode(code: Omit<AuthorizationCode, "createdAt"> & { codeHash: string }): void {
        this.db.prepare("INSERT INTO authorization_codes (code_hash, account_id, client_id, redirect_uri, code_challenge, pii, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
            code.codeHash, code.accountId, code.clientId, code.redirectUri, code.codeChallenge, code.pii ? 1 : 0, Date.now(), code.expiresAt
        );
    }

    consumeAuthorizationCode(codeHash: string, now: number): AuthorizationCode | null {
        const row = this.db.prepare("UPDATE authorization_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > ? RETURNING *").get(now, codeHash, now) as SqlRow | undefined;
        if (!row) {
            return null;
        }
        return {
            accountId: text(row.account_id),
            clientId: text(row.client_id),
            redirectUri: text(row.redirect_uri),
            codeChallenge: text(row.code_challenge),
            pii: row.pii === 1,
            createdAt: int(row.created_at),
            expiresAt: int(row.expires_at)
        };
    }

    createSignInSession(session: { accountId: string; clientId: string; pii: boolean; refreshHash: string; expiresAt: number }): SignInSession {
        const id = newId("ses", 16);
        const now = Date.now();
        this.db.prepare("INSERT INTO sign_in_sessions (id, account_id, client_id, pii, refresh_hash, created_at, refreshed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
            id, session.accountId, session.clientId, session.pii ? 1 : 0, session.refreshHash, now, now, session.expiresAt
        );
        return this.getSignInSession(id)!;
    }

    getSignInSession(id: string): SignInSession | null {
        const row = this.db.prepare("SELECT * FROM sign_in_sessions WHERE id = ?").get(id) as SqlRow | undefined;
        return row ? toSignInSession(row) : null;
    }

    findSignInSessionByRefreshHash(refreshHash: string): { session: SignInSession; match: "current" | "previous" } | null {
        const row = this.db.prepare("SELECT * FROM sign_in_sessions WHERE refresh_hash = ? OR previous_refresh_hash = ?").get(refreshHash, refreshHash) as SqlRow | undefined;
        if (!row) {
            return null;
        }
        return { session: toSignInSession(row), match: row.refresh_hash === refreshHash ? "current" : "previous" };
    }

    rotateRefreshToken(id: string, currentHash: string, nextHash: string, now: number): boolean {
        return Number(this.db.prepare("UPDATE sign_in_sessions SET previous_refresh_hash = refresh_hash, refresh_hash = ?, refreshed_at = ? WHERE id = ? AND refresh_hash = ? AND revoked_at IS NULL").run(nextHash, now, id, currentHash).changes) === 1;
    }

    revokeSignInSession(id: string, now: number): void {
        this.db.prepare("UPDATE sign_in_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
    }

    deleteExpired(now: number): number {
        return transaction(this.db, () => ["browser_sessions", "authorization_codes", "sign_in_sessions"]
            .reduce((deleted, table) => deleted + Number(this.db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).run(now).changes), 0));
    }
}

const APP_COLUMNS = "id, owner_id, slug, name, status, intended_version, active_version, created_at, updated_at, deployed_at";

function toApp(row: SqlRow): AppRecord {
    const id = text(row.id);
    if (!/^app_[A-Za-z0-9_-]{16}$/.test(id)) {
        throw new Error(`Invalid app id in platform.sqlite: ${JSON.stringify(id)}.`);
    }
    return {
        id,
        ownerId: text(row.owner_id),
        slug: text(row.slug),
        name: text(row.name),
        status: text(row.status) as AppStatus,
        intendedVersion: textOrNull(row.intended_version),
        activeVersion: textOrNull(row.active_version),
        createdAt: int(row.created_at),
        updatedAt: int(row.updated_at),
        deployedAt: row.deployed_at === null ? null : int(row.deployed_at)
    };
}

const CREDENTIAL_COLUMNS = "id, owner_id, kind, name, app_id, created_at, expires_at, last_used_at, revoked_at";

function toCredential(row: SqlRow): Credential {
    return {
        id: text(row.id),
        ownerId: text(row.owner_id),
        kind: text(row.kind) as CredentialKind,
        name: text(row.name),
        appId: textOrNull(row.app_id),
        createdAt: int(row.created_at),
        expiresAt: intOrNull(row.expires_at),
        lastUsedAt: intOrNull(row.last_used_at),
        revokedAt: intOrNull(row.revoked_at)
    };
}

function toCliSignIn(row: SqlRow): CliSignIn {
    return {
        id: text(row.id),
        userCode: text(row.user_code),
        status: text(row.status) as CliSignIn["status"],
        accountId: textOrNull(row.account_id),
        credentialId: textOrNull(row.credential_id),
        createdAt: int(row.created_at),
        expiresAt: int(row.expires_at)
    };
}

export class SqlitePlatformStore implements PlatformStore {
    constructor(private readonly db: DatabaseSync) {}

    getSecret(name: string): string | null {
        const row = this.db.prepare("SELECT value FROM secrets WHERE name = ?").get(name) as SqlRow | undefined;
        return row ? text(row.value) : null;
    }

    putSecretIfAbsent(name: string, value: string): string {
        this.db.prepare("INSERT OR IGNORE INTO secrets (name, value, created_at) VALUES (?, ?, ?)").run(name, value, Date.now());
        return this.getSecret(name)!;
    }

    listSigningKeys(): { kid: string; privateJwk: string; publicJwk: string; createdAt: number; retiredAt: number | null }[] {
        return (this.db.prepare("SELECT * FROM signing_keys ORDER BY created_at, kid").all() as SqlRow[]).map((row) => ({
            kid: text(row.kid),
            privateJwk: text(row.private_jwk),
            publicJwk: text(row.public_jwk),
            createdAt: int(row.created_at),
            retiredAt: intOrNull(row.retired_at)
        }));
    }

    insertSigningKey(key: { kid: string; privateJwk: string; publicJwk: string }): void {
        this.db.prepare("INSERT INTO signing_keys (kid, private_jwk, public_jwk, created_at) VALUES (?, ?, ?, ?)").run(key.kid, key.privateJwk, key.publicJwk, Date.now());
    }

    createApp(app: { ownerId: string; slug: string; name: string; intendedVersion?: string }): AppRecord {
        if (!APP_SLUG_PATTERN.test(app.slug)) {
            throw new Error(`Invalid app slug ${JSON.stringify(app.slug)}.`);
        }
        const id = newId("app");
        const now = Date.now();
        this.db.prepare("INSERT INTO apps (id, owner_id, slug, name, status, intended_version, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)").run(id, app.ownerId, app.slug, app.name, app.intendedVersion ?? null, now, now);
        return this.getApp(id)!;
    }

    deleteApp(id: string): boolean {
        return this.db.prepare("DELETE FROM apps WHERE id = ?").run(id).changes > 0;
    }

    getApp(id: string): AppRecord | null {
        const row = this.db.prepare(`SELECT ${APP_COLUMNS} FROM apps WHERE id = ?`).get(id) as SqlRow | undefined;
        return row ? toApp(row) : null;
    }

    getAppBySlug(slug: string): AppRecord | null {
        const row = this.db.prepare(`SELECT ${APP_COLUMNS} FROM apps WHERE slug = ? OR id = (SELECT app_id FROM app_aliases WHERE slug = ?)`).get(slug, slug) as SqlRow | undefined;
        return row ? toApp(row) : null;
    }

    listApps(ownerId?: string): AppRecord[] {
        const rows = ownerId === undefined
            ? this.db.prepare(`SELECT ${APP_COLUMNS} FROM apps ORDER BY created_at, id`).all()
            : this.db.prepare(`SELECT ${APP_COLUMNS} FROM apps WHERE owner_id = ? ORDER BY created_at, id`).all(ownerId);
        return (rows as SqlRow[]).map(toApp);
    }

    updateApp(id: string, patch: AppPatch): AppRecord | null {
        const current = this.getApp(id);
        if (!current) {
            return null;
        }
        const envs = this.db.prepare("SELECT server_env, intended_server_env FROM apps WHERE id = ?").get(id) as SqlRow;
        const now = Date.now();
        // Only a deploy sets the active version, so that is the moment it was deployed.
        const deployedAt = typeof patch.activeVersion === "string" ? now : current.deployedAt;
        this.db.prepare("UPDATE apps SET name = ?, status = ?, intended_version = ?, active_version = ?, server_env = ?, intended_server_env = ?, updated_at = ?, deployed_at = ? WHERE id = ?").run(
            patch.name ?? current.name,
            patch.status ?? current.status,
            patch.intendedVersion === undefined ? current.intendedVersion : patch.intendedVersion,
            patch.activeVersion === undefined ? current.activeVersion : patch.activeVersion,
            patch.serverEnv === undefined ? text(envs.server_env) : JSON.stringify(patch.serverEnv),
            patch.intendedServerEnv === undefined ? textOrNull(envs.intended_server_env) : patch.intendedServerEnv === null ? null : JSON.stringify(patch.intendedServerEnv),
            now,
            deployedAt,
            id
        );
        return this.getApp(id);
    }

    getAppServerEnv(id: string): Record<string, string> {
        const row = this.db.prepare("SELECT server_env FROM apps WHERE id = ?").get(id) as SqlRow | undefined;
        return row ? JSON.parse(text(row.server_env)) as Record<string, string> : {};
    }

    getAppIntendedServerEnv(id: string): Record<string, string> | null {
        const row = this.db.prepare("SELECT intended_server_env FROM apps WHERE id = ?").get(id) as SqlRow | undefined;
        const value = row ? textOrNull(row.intended_server_env) : null;
        return value === null ? null : JSON.parse(value) as Record<string, string>;
    }

    setAppServerEnv(id: string, values: Record<string, string>): void {
        this.db.prepare("UPDATE apps SET server_env = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(values), Date.now(), id);
    }

    listAppAliases(appId: string): string[] {
        return (this.db.prepare("SELECT slug FROM app_aliases WHERE app_id = ? ORDER BY created_at, slug").all(appId) as SqlRow[]).map((row) => text(row.slug));
    }

    addAppAlias(appId: string, slug: string): boolean {
        if (!APP_SLUG_PATTERN.test(slug)) {
            throw new Error(`Invalid app slug ${JSON.stringify(slug)}.`);
        }
        return transaction(this.db, () => {
            if (this.db.prepare("SELECT 1 FROM apps WHERE slug = ? UNION ALL SELECT 1 FROM app_aliases WHERE slug = ?").get(slug, slug)) {
                return false;
            }
            this.db.prepare("INSERT INTO app_aliases (slug, app_id, created_at) VALUES (?, ?, ?)").run(slug, appId, Date.now());
            return true;
        });
    }

    removeAppAlias(appId: string, slug: string): boolean {
        return Number(this.db.prepare("DELETE FROM app_aliases WHERE app_id = ? AND slug = ?").run(appId, slug).changes) > 0;
    }

    insertCredential(credential: NewCredential): Credential {
        const id = newId("cred");
        this.db.prepare("INSERT INTO credentials (id, owner_id, kind, name, app_id, secret_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
            id, credential.ownerId, credential.kind, credential.name, credential.appId, credential.secretHash, Date.now(), credential.expiresAt
        );
        return toCredential(this.db.prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM credentials WHERE id = ?`).get(id) as SqlRow);
    }

    findActiveCredential(secretHash: string, now: number): Credential | null {
        const row = this.db.prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM credentials WHERE secret_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).get(secretHash, now) as SqlRow | undefined;
        return row ? toCredential(row) : null;
    }

    markCredentialUsed(id: string, now: number): void {
        this.db.prepare("UPDATE credentials SET last_used_at = ? WHERE id = ?").run(now, id);
    }

    listCredentials(ownerId?: string): Credential[] {
        const rows = ownerId === undefined
            ? this.db.prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM credentials ORDER BY created_at, id`).all()
            : this.db.prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM credentials WHERE owner_id = ? ORDER BY created_at, id`).all(ownerId);
        return (rows as SqlRow[]).map(toCredential);
    }

    revokeCredential(id: string, now: number, ownerId?: string): boolean {
        const result = ownerId === undefined
            ? this.db.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id)
            : this.db.prepare("UPDATE credentials SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL").run(now, id, ownerId);
        return Number(result.changes) === 1;
    }

    revokeAppCredentials(appId: string, now: number): void {
        this.db.prepare("UPDATE credentials SET revoked_at = ? WHERE app_id = ? AND revoked_at IS NULL").run(now, appId);
    }

    createCliSignIn(signIn: { userCode: string; pollSecretHash: string; expiresAt: number }): CliSignIn {
        const id = newId("cli");
        this.db.prepare("INSERT INTO cli_sign_ins (id, user_code, poll_secret_hash, status, created_at, expires_at) VALUES (?, ?, ?, 'pending', ?, ?)").run(
            id, signIn.userCode, signIn.pollSecretHash, Date.now(), signIn.expiresAt
        );
        return this.getCliSignIn(id)!;
    }

    getCliSignIn(id: string): CliSignIn | null {
        const row = this.db.prepare("SELECT * FROM cli_sign_ins WHERE id = ?").get(id) as SqlRow | undefined;
        return row ? toCliSignIn(row) : null;
    }

    findCliSignInByUserCode(userCode: string): CliSignIn | null {
        const row = this.db.prepare("SELECT * FROM cli_sign_ins WHERE user_code = ?").get(userCode) as SqlRow | undefined;
        return row ? toCliSignIn(row) : null;
    }

    approveCliSignIn(id: string, accountId: string, now: number): boolean {
        return Number(this.db.prepare("UPDATE cli_sign_ins SET status = 'approved', account_id = ?, approved_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?").run(accountId, now, id, now).changes) === 1;
    }

    exchangeCliSignIn(id: string, pollSecretHash: string, now: number, credential: Omit<NewCredential, "ownerId">): CliSignInExchange {
        return transaction(this.db, (): CliSignInExchange => {
            const row = this.db.prepare("SELECT * FROM cli_sign_ins WHERE id = ? AND poll_secret_hash = ?").get(id, pollSecretHash) as SqlRow | undefined;
            if (!row || row.status === "consumed" || int(row.expires_at) <= now) {
                return { status: "gone" };
            }
            if (row.status === "pending") {
                return { status: "pending" };
            }
            const accountId = text(row.account_id);
            const issued = this.insertCredential({ ...credential, ownerId: accountId });
            this.db.prepare("UPDATE cli_sign_ins SET status = 'consumed', credential_id = ?, consumed_at = ? WHERE id = ?").run(issued.id, now, id);
            return { status: "approved", accountId, credential: issued };
        });
    }

    endCliAccess(accountId: string, now: number): void {
        transaction(this.db, () => {
            this.db.prepare("UPDATE credentials SET revoked_at = ? WHERE owner_id = ? AND kind = 'session' AND revoked_at IS NULL").run(now, accountId);
            this.db.prepare("UPDATE cli_sign_ins SET expires_at = ? WHERE expires_at > ? AND (status = 'pending' OR (status = 'approved' AND account_id = ?))").run(now, now, accountId);
        });
    }

    deleteExpiredCliSignIns(now: number): number {
        return Number(this.db.prepare("DELETE FROM cli_sign_ins WHERE expires_at <= ?").run(now).changes);
    }

    ping(): void {
        this.db.prepare("SELECT 1").get();
    }
}
