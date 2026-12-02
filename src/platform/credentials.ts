import { createHash, randomBytes } from "node:crypto";
import type { Account, AppRecord, Credential, CredentialKind, IdentityStore, PlatformStore, Role } from "./stores.js";

const TOKEN_PATTERN = /^nook_(session|personal|app)_[A-Za-z0-9_-]{43}$/;
const LAST_USED_RESOLUTION_MS = 60_000;

/** Hash of a secret as the stores keep it. Use it for every token, code and poll secret before it reaches a store. */
export function hashSecret(secret: string): string {
    return createHash("sha256").update(secret).digest("hex");
}

/** A random secret for a cookie, code or poll secret, as base64url. */
export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export type Principal = {
    accountId: string;
    login: string;
    role: Role;
    credentialId: string;
    kind: CredentialKind;
    /** The one app this credential may manage, or null for every app its owner has. */
    appId: string | null;
};

/** Creates a credential and returns its token. The token exists only in this return value; the store keeps its hash. */
export function issueCredential(store: PlatformStore, input: { ownerId: string; kind: CredentialKind; name: string; appId?: string | null; expiresAt?: number | null }): { credential: Credential; token: string } {
    const token = newCredentialToken(input.kind);
    const credential = store.insertCredential({
        ownerId: input.ownerId,
        kind: input.kind,
        name: input.name,
        appId: input.appId ?? null,
        secretHash: hashSecret(token),
        expiresAt: input.expiresAt ?? null
    });
    return { credential, token };
}

/** A token for `kind`, for a caller that must hand the store a hash before it knows whether the token is needed. */
export function newCredentialToken(kind: CredentialKind): string {
    return `nook_${kind}_${newSecret()}`;
}

/**
 * Who a bearer credential belongs to, or null when it is missing, malformed, unknown, revoked or expired.
 * Takes the Authorization header value as received. It never looks at cookies.
 */
export function authenticateBearer(stores: { platform: PlatformStore; identity: IdentityStore }, authorization: string | null | undefined, now = Date.now()): Principal | null {
    const credential = presentedCredential(stores.platform, authorization, now);
    // A token limited to an archived app works again once the app is restored. Termination revokes it.
    if (!credential || (credential.appId !== null && stores.platform.getApp(credential.appId)?.status !== "active")) {
        return null;
    }
    const account: Account | null = stores.identity.getAccount(credential.ownerId);
    if (!account) {
        return null;
    }
    if (credential.lastUsedAt === null || now - credential.lastUsedAt >= LAST_USED_RESOLUTION_MS) {
        stores.platform.markCredentialUsed(credential.id, now);
    }
    return { accountId: account.id, login: account.login, role: account.role, credentialId: credential.id, kind: credential.kind, appId: credential.appId };
}

/** The unrevoked, unexpired credential the Authorization header carries, whatever its app's status. */
function presentedCredential(platform: PlatformStore, authorization: string | null | undefined, now: number): Credential | null {
    const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization ?? "");
    return match && TOKEN_PATTERN.test(match[1]) ? platform.findActiveCredential(hashSecret(match[1]), now) : null;
}

/** The 401 reason when `authenticateBearer` found no principal. The client knows how it got the credential, so it adds the remedy. */
export function noPrincipalReason(platform: PlatformStore, authorization: string | null | undefined, now = Date.now()): string {
    if (!authorization) {
        return "This needs an owner's credential: a CLI sign-in or a token.";
    }
    const appId = presentedCredential(platform, authorization, now)?.appId;
    const app = appId ? platform.getApp(appId) : null;
    return app?.status === "archived"
        ? `This token is limited to the app ${app.slug}, which is archived. It works again once the app is restored with nook apps restore ${app.id}.`
        : "The server refused this credential: it is unknown, revoked or expired.";
}

/** The account's tokens that neither are revoked nor have expired. */
export function activeCredentials(platform: PlatformStore, accountId: string, now: number): Credential[] {
    return platform.listCredentials(accountId).filter((credential) => credential.revokedAt === null && (credential.expiresAt === null || credential.expiresAt > now));
}

/**
 * Sets an account's password and ends what the old one let anyone in through: browser sessions, app sign-ins and their unused codes,
 * CLI session credentials, and CLI sign-ins not yet collected. Every place that changes a password calls this, so none ends less.
 * Personal and app tokens stay; the result lists those that still work, for the person to revoke any they did not create.
 */
export function changePassword(stores: { platform: PlatformStore; identity: IdentityStore }, accountId: string, passwordHash: string, now: number): Credential[] {
    stores.identity.setPasswordHash(accountId, passwordHash);
    stores.identity.revokeAccountSessions(accountId, now);
    stores.platform.endCliAccess(accountId, now);
    return activeCredentials(stores.platform, accountId, now);
}

/** The rule for every control API and inspection check: an owner, the app's own owner, and inside an app-scoped credential's app. */
export function mayManageApp(principal: Principal | null, app: AppRecord): boolean {
    return principal !== null
        && principal.role === "owner"
        && principal.accountId === app.ownerId
        && (principal.appId === null || principal.appId === app.id);
}
