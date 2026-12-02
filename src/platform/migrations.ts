import type { Migration } from "./sqlite.js";

/** "NOOK" in ASCII, stored as `PRAGMA application_id` in platform.sqlite. */
export const PLATFORM_APPLICATION_ID = 0x4e4f4f4b;

// Append only. A released migration is never edited; a change to the schema is a new entry.
// Times are milliseconds since the epoch, UTC.
export const PLATFORM_MIGRATIONS: readonly Migration[] = [
    {
        version: 1,
        name: "initial",
        up(db) {
            db.exec(`
                CREATE TABLE secrets (
                    name TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                ) STRICT;
                CREATE TABLE signing_keys (
                    kid TEXT PRIMARY KEY,
                    private_jwk TEXT NOT NULL,
                    public_jwk TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    retired_at INTEGER
                ) STRICT;

                CREATE TABLE accounts (
                    id TEXT PRIMARY KEY,
                    login TEXT NOT NULL UNIQUE,
                    email TEXT UNIQUE,
                    email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
                    display_name TEXT,
                    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
                    password_hash TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                ) STRICT;
                CREATE INDEX accounts_role ON accounts (role);
                CREATE TABLE browser_sessions (
                    id TEXT PRIMARY KEY,
                    token_hash TEXT NOT NULL UNIQUE,
                    account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    revoked_at INTEGER
                ) STRICT;
                CREATE INDEX browser_sessions_account ON browser_sessions (account_id);
                CREATE TABLE authorization_codes (
                    code_hash TEXT PRIMARY KEY,
                    account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
                    client_id TEXT NOT NULL,
                    redirect_uri TEXT NOT NULL,
                    code_challenge TEXT NOT NULL,
                    pii INTEGER NOT NULL CHECK (pii IN (0, 1)),
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    consumed_at INTEGER
                ) STRICT;
                CREATE TABLE sign_in_sessions (
                    id TEXT PRIMARY KEY,
                    account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
                    client_id TEXT NOT NULL,
                    pii INTEGER NOT NULL CHECK (pii IN (0, 1)),
                    refresh_hash TEXT NOT NULL UNIQUE,
                    previous_refresh_hash TEXT UNIQUE,
                    created_at INTEGER NOT NULL,
                    refreshed_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    revoked_at INTEGER
                ) STRICT;
                CREATE INDEX sign_in_sessions_account ON sign_in_sessions (account_id);

                CREATE TABLE apps (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE RESTRICT,
                    slug TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('active', 'archived', 'terminated')),
                    intended_version TEXT,
                    active_version TEXT,
                    server_env TEXT NOT NULL DEFAULT '{}',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                ) STRICT;
                CREATE INDEX apps_owner ON apps (owner_id);
                CREATE TABLE credentials (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
                    kind TEXT NOT NULL CHECK (kind IN ('session', 'personal', 'app')),
                    name TEXT NOT NULL,
                    app_id TEXT REFERENCES apps (id) ON DELETE CASCADE,
                    secret_hash TEXT NOT NULL UNIQUE,
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER,
                    last_used_at INTEGER,
                    revoked_at INTEGER,
                    CHECK ((kind = 'app') = (app_id IS NOT NULL))
                ) STRICT;
                CREATE INDEX credentials_owner ON credentials (owner_id);
                CREATE TABLE cli_sign_ins (
                    id TEXT PRIMARY KEY,
                    user_code TEXT NOT NULL UNIQUE,
                    poll_secret_hash TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'consumed')),
                    account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE,
                    credential_id TEXT REFERENCES credentials (id) ON DELETE SET NULL,
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    approved_at INTEGER,
                    consumed_at INTEGER
                ) STRICT;
            `);
        }
    },
    {
        version: 2,
        name: "app aliases",
        up(db) {
            db.exec(`
                CREATE TABLE app_aliases (
                    slug TEXT PRIMARY KEY,
                    app_id TEXT NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL
                ) STRICT;
                CREATE INDEX app_aliases_app ON app_aliases (app_id);
            `);
        }
    },
    {
        version: 3,
        name: "intended server environment",
        up(db) {
            // The environment a deploy sends, kept beside its intended version until that version is marked active.
            db.exec("ALTER TABLE apps ADD COLUMN intended_server_env TEXT");
        }
    },
    {
        version: 4,
        name: "deploy time",
        up(db) {
            // When a deploy last made a version active.
            db.exec("ALTER TABLE apps ADD COLUMN deployed_at INTEGER");
        }
    }
];
