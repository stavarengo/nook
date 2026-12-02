// The two storage ports of the platform. `nook serve` backs both with platform.sqlite; another implementation of these interfaces would supply its own.
// Every time is milliseconds since the epoch. Every secret arrives already hashed: no store ever sees a raw token.

export type Role = "owner" | "member";

export type Account = {
    id: string;
    login: string;
    email: string | null;
    emailVerified: boolean;
    displayName: string | null;
    role: Role;
    createdAt: number;
    updatedAt: number;
};

export type NewAccount = {
    login: string;
    email?: string | null;
    emailVerified?: boolean;
    displayName?: string | null;
    role: Role;
    passwordHash?: string | null;
};

export type BrowserSession = { id: string; accountId: string; createdAt: number; expiresAt: number; revokedAt: number | null };

export type AuthorizationCode = {
    accountId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    pii: boolean;
    createdAt: number;
    expiresAt: number;
};

export type SignInSession = {
    id: string;
    accountId: string;
    clientId: string;
    pii: boolean;
    createdAt: number;
    refreshedAt: number;
    expiresAt: number;
    revokedAt: number | null;
};

/** People who sign in: to apps, to the console, and to approve a CLI sign-in. */
export interface IdentityStore {
    createAccount(account: NewAccount): Account;
    getAccount(id: string): Account | null;
    findAccountByLogin(login: string): Account | null;
    listAccounts(): Account[];
    hasOwner(): boolean;
    updateAccount(id: string, patch: { email?: string | null; emailVerified?: boolean; displayName?: string | null; role?: Role }): Account | null;
    /** Fails while the account still owns apps. */
    deleteAccount(id: string): boolean;
    getPasswordHash(accountId: string): string | null;
    setPasswordHash(accountId: string, passwordHash: string | null): void;
    /** Revokes every browser and sign-in session of the account and uses up its unexchanged authorization codes, as after a password reset. */
    revokeAccountSessions(accountId: string, now: number): void;

    /** The platform's own cookie session (console, sign-in pages). */
    createBrowserSession(session: { tokenHash: string; accountId: string; expiresAt: number }): BrowserSession;
    /** A live session and its account, or null when unknown, expired or revoked. */
    findBrowserSession(tokenHash: string, now: number): { session: BrowserSession; account: Account } | null;
    revokeBrowserSession(id: string, now: number): void;

    createAuthorizationCode(code: Omit<AuthorizationCode, "createdAt"> & { codeHash: string }): void;
    /** Marks the code used and returns it, at most once, and only before it expires. */
    consumeAuthorizationCode(codeHash: string, now: number): AuthorizationCode | null;

    createSignInSession(session: { accountId: string; clientId: string; pii: boolean; refreshHash: string; expiresAt: number }): SignInSession;
    getSignInSession(id: string): SignInSession | null;
    /** Finds the session a refresh token belongs to. `previous` means the token was already rotated away, a sign of reuse. */
    findSignInSessionByRefreshHash(refreshHash: string): { session: SignInSession; match: "current" | "previous" } | null;
    /** Replaces the refresh token only if `currentHash` is still the current one. */
    rotateRefreshToken(id: string, currentHash: string, nextHash: string, now: number): boolean;
    revokeSignInSession(id: string, now: number): void;
    /** Deletes browser sessions, authorization codes and sign-in sessions that expired by `now`, and says how many. */
    deleteExpired(now: number): number;
}

export type AppStatus = "active" | "archived" | "terminated";

export type AppRecord = {
    id: string;
    ownerId: string;
    slug: string;
    name: string;
    status: AppStatus;
    /** Content hash of the artifact a deploy recorded before activating it. */
    intendedVersion: string | null;
    /** Content hash of the artifact being served. */
    activeVersion: string | null;
    createdAt: number;
    /** Any change: a deploy, an archive or a restore. */
    updatedAt: number;
    /** When a deploy last made a version active. Null when no deploy time has been recorded. */
    deployedAt: number | null;
};

export type AppPatch = {
    name?: string;
    status?: AppStatus;
    intendedVersion?: string | null;
    activeVersion?: string | null;
    serverEnv?: Record<string, string>;
    intendedServerEnv?: Record<string, string> | null;
};

export type CredentialKind = "session" | "personal" | "app";

export type Credential = {
    id: string;
    ownerId: string;
    kind: CredentialKind;
    name: string;
    /** Set for an app-scoped credential, null for one that covers every app of its owner. */
    appId: string | null;
    createdAt: number;
    expiresAt: number | null;
    lastUsedAt: number | null;
    revokedAt: number | null;
};

export type NewCredential = { ownerId: string; kind: CredentialKind; name: string; appId: string | null; secretHash: string; expiresAt: number | null };

export type CliSignIn = {
    id: string;
    userCode: string;
    status: "pending" | "approved" | "consumed";
    accountId: string | null;
    credentialId: string | null;
    createdAt: number;
    expiresAt: number;
};

export type CliSignInExchange =
    | { status: "pending" }
    | { status: "gone" }
    | { status: "approved"; accountId: string; credential: Credential };

/** Owners' apps and the credentials that manage them. */
export interface PlatformStore {
    getSecret(name: string): string | null;
    /** Stores the value unless one exists, and returns whichever is stored. */
    putSecretIfAbsent(name: string, value: string): string;
    listSigningKeys(): { kid: string; privateJwk: string; publicJwk: string; createdAt: number; retiredAt: number | null }[];
    insertSigningKey(key: { kid: string; privateJwk: string; publicJwk: string }): void;

    /** With `intendedVersion`, the app is recorded together with the first version it is meant to serve. */
    createApp(app: { ownerId: string; slug: string; name: string; intendedVersion?: string }): AppRecord;
    /** Only for an app that never served a version: its id and slugs become free again. */
    deleteApp(id: string): boolean;
    getApp(id: string): AppRecord | null;
    /** The app whose slug, or one of whose alias slugs, is `slug`. */
    getAppBySlug(slug: string): AppRecord | null;
    listApps(ownerId?: string): AppRecord[];
    /** One write, so a version is marked active together with the environment it was deployed with. */
    updateApp(id: string, patch: AppPatch): AppRecord | null;
    /** Kept apart from AppRecord so the environment never rides along into a listing, a manifest or a log. */
    getAppServerEnv(id: string): Record<string, string>;
    /** The environment the intended version was deployed with, or null when its deploy keeps the stored one. */
    getAppIntendedServerEnv(id: string): Record<string, string> | null;
    setAppServerEnv(id: string, values: Record<string, string>): void;
    /** The other slugs an app answers on, each at its own origin, oldest first. */
    listAppAliases(appId: string): string[];
    /** False when the slug already names an app or an alias. */
    addAppAlias(appId: string, slug: string): boolean;
    /** False when the app has no alias by that slug. */
    removeAppAlias(appId: string, slug: string): boolean;

    insertCredential(credential: NewCredential): Credential;
    /** A credential that is neither revoked nor expired. */
    findActiveCredential(secretHash: string, now: number): Credential | null;
    markCredentialUsed(id: string, now: number): void;
    listCredentials(ownerId?: string): Credential[];
    /** Revokes it if it exists, belongs to `ownerId` when given, and is not revoked yet. */
    revokeCredential(id: string, now: number, ownerId?: string): boolean;
    /** Revokes every credential limited to the app, as when it is terminated. */
    revokeAppCredentials(appId: string, now: number): void;

    createCliSignIn(signIn: { userCode: string; pollSecretHash: string; expiresAt: number }): CliSignIn;
    getCliSignIn(id: string): CliSignIn | null;
    findCliSignInByUserCode(userCode: string): CliSignIn | null;
    /** Approves a pending, unexpired sign-in for the account. */
    approveCliSignIn(id: string, accountId: string, now: number): boolean;
    /**
     * Checks the poll secret and, once approved, stores `credential` for the approving account and consumes the sign-in,
     * all in one transaction, so the CLI gets its token exactly once.
     */
    exchangeCliSignIn(id: string, pollSecretHash: string, now: number, credential: Omit<NewCredential, "ownerId">): CliSignInExchange;
    /** Ends the account's CLI access, as after a password reset: its CLI session credentials, its approved sign-ins the CLI has not collected, and every pending sign-in, since a pending one belongs to no account until someone approves it. */
    endCliAccess(accountId: string, now: number): void;
    /** Deletes CLI sign-ins that expired by `now`, and says how many. */
    deleteExpiredCliSignIns(now: number): number;

    /** Throws when the store cannot answer, for the health check. */
    ping(): void;
}
