import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseOptions, table, type ParsedOptions } from "../cli/args.js";
import { createBackup, restoreBackup } from "./backup.js";
import { purgeApp } from "./purge.js";
import { changePassword, issueCredential } from "./credentials.js";
import { prepareDataDir } from "./data-dir.js";
import { hashPassword, passwordProblem } from "./passwords.js";
import { openPlatformDatabase, type PlatformDatabase } from "./sqlite-stores.js";
import type { Account, Credential, Role } from "./stores.js";

export const ADMIN_USAGE = `Usage: nook admin <command> [--data-dir <dir>]

Runs against the data directory (NOOK_DATA_DIR, default /data), also while the server is running.

  nook admin account create --login <login> --role owner|member [--email <email>] (--password-file <file> | --password-stdin) [--json]
  nook admin account list [--json]
  nook admin account reset-password --login <login> (--password-file <file> | --password-stdin)
  nook admin token create --login <login> --name <name> (--personal | --app <app-id-or-slug>) [--expires-in-days <days>] [--json]
  nook admin token list [--login <login>] [--json]
  nook admin token revoke <token-id>
  nook admin backup --to <new-dir> [--json]
  nook admin restore --from <backup-dir> [--json]
  nook admin purge <app-id-or-slug> [--json]

A live backup takes a consistent snapshot of each database separately and copies the files. To capture the whole server at one point in time, stop the server before running the backup and keep it stopped until the backup finishes.
Restore needs an empty data directory and checks every checksum and database before it puts anything in place.
Purge deletes a terminated app's database, files, versions, log and server environment for good, once it has been terminated for a minute.
`;

function parseArgs(args: string[], valueOptions: string[], flagOptions: string[], unique = false): ParsedOptions {
    return parseOptions(args, [...valueOptions, "--data-dir"], flagOptions, "nook admin --help", unique);
}

function required(parsed: ParsedOptions, name: string): string {
    const value = parsed.values.get(name);
    if (!value) {
        throw new Error(`${name} is required. Run nook admin --help for the usage.`);
    }
    return value;
}

async function readPassword(parsed: ParsedOptions): Promise<string> {
    const file = parsed.values.get("--password-file");
    const fromStdin = parsed.flags.has("--password-stdin");
    if ((file === undefined) === !fromStdin) {
        throw new Error("Pass exactly one of --password-file <file> or --password-stdin. A password is never taken as an argument, where other users of the machine could see it.");
    }
    let password: string;
    if (file !== undefined) {
        password = readFileSync(file, "utf8");
    }
    else {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk);
        password = Buffer.concat(chunks).toString("utf8");
    }
    password = password.replace(/\r?\n$/, "");
    const problem = passwordProblem(password);
    if (problem) {
        throw new Error(`The password ${problem}`);
    }
    return password;
}

function dataDirOf(parsed: ParsedOptions): string {
    return resolve(parsed.values.get("--data-dir") ?? (process.env.NOOK_DATA_DIR?.trim() || "/data"));
}

function openDatabase(parsed: ParsedOptions): PlatformDatabase {
    const root = dataDirOf(parsed);
    if (!existsSync(root)) {
        throw new Error(`No data directory at ${root}. Set NOOK_DATA_DIR or pass --data-dir <dir>.`);
    }
    return openPlatformDatabase(prepareDataDir(root));
}

function accountByLogin(database: PlatformDatabase, login: string): Account {
    const account = database.identity.findAccountByLogin(login);
    if (!account) {
        throw new Error(`No account with login ${JSON.stringify(login)}. Run nook admin account list to see them.`);
    }
    return account;
}

function time(value: number | null): string {
    return value === null ? "-" : new Date(value).toISOString().replace(/\.\d+Z$/, "Z");
}

function credentialStatus(credential: Credential, now: number): string {
    if (credential.revokedAt !== null) return "revoked";
    if (credential.expiresAt !== null && credential.expiresAt <= now) return "expired";
    return "active";
}

async function accountCommand(subcommand: string | undefined, args: string[]): Promise<void> {
    if (subcommand === "create") {
        const parsed = parseArgs(args, ["--login", "--role", "--email", "--password-file"], ["--password-stdin", "--json"]);
        const role = required(parsed, "--role");
        if (role !== "owner" && role !== "member") {
            throw new Error(`--role must be owner or member, got ${JSON.stringify(role)}.`);
        }
        const login = required(parsed, "--login");
        const passwordHash = await hashPassword(await readPassword(parsed));
        const database = openDatabase(parsed);
        try {
            if (database.identity.findAccountByLogin(login)) {
                throw new Error(`An account with login ${JSON.stringify(login)} exists already. To change its password, run nook admin account reset-password --login ${login}.`);
            }
            const account = database.identity.createAccount({ login, role: role as Role, email: parsed.values.get("--email") ?? null, passwordHash });
            console.log(parsed.flags.has("--json") ? JSON.stringify(account) : `Created ${account.role} ${account.login} (${account.id}).`);
        }
        finally {
            database.close();
        }
        return;
    }
    if (subcommand === "list") {
        const parsed = parseArgs(args, [], ["--json"]);
        const database = openDatabase(parsed);
        try {
            const accounts = database.identity.listAccounts();
            console.log(parsed.flags.has("--json")
                ? JSON.stringify({ accounts })
                : table([["login", "role", "email", "id", "created"], ...accounts.map((account) => [account.login, account.role, account.email ?? "-", account.id, time(account.createdAt)])]));
        }
        finally {
            database.close();
        }
        return;
    }
    if (subcommand === "reset-password") {
        const parsed = parseArgs(args, ["--login", "--password-file"], ["--password-stdin"]);
        const login = required(parsed, "--login");
        const passwordHash = await hashPassword(await readPassword(parsed));
        const database = openDatabase(parsed);
        try {
            const account = accountByLogin(database, login);
            const now = Date.now();
            const remaining = changePassword(database, account.id, passwordHash, now);
            console.log(`Changed the password of ${account.login} and signed it out of every browser, app and CLI.`);
            console.log(remaining.length === 0
                ? "It has no other tokens."
                : `These tokens still work; revoke any you did not create with nook admin token revoke <id>:\n${table([["id", "kind", "name", "app"], ...remaining.map((credential) => [credential.id, credential.kind, credential.name, credential.appId ?? "-"])])}`);
        }
        finally {
            database.close();
        }
        return;
    }
    throw new Error(`Unknown admin account command: ${subcommand ?? "(none)"}. Expected create, list, or reset-password.`);
}

function tokenCommand(subcommand: string | undefined, args: string[]): void {
    if (subcommand === "create") {
        const parsed = parseArgs(args, ["--login", "--name", "--app", "--expires-in-days"], ["--personal", "--json"], true);
        if (parsed.positionals.length) {
            throw new Error("Token creation takes only named options. Pass --app <app-id-or-slug> or --personal.");
        }
        const appRef = parsed.values.get("--app");
        if ((appRef !== undefined) === parsed.flags.has("--personal")) {
            throw new Error("Choose exactly one of --app <app-id-or-slug> or --personal for the whole account.");
        }
        const login = required(parsed, "--login");
        const name = required(parsed, "--name");
        const days = parsed.values.get("--expires-in-days");
        if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days)) {
            throw new Error(`--expires-in-days must be a whole number of days from 1, got ${JSON.stringify(days)}.`);
        }
        const database = openDatabase(parsed);
        try {
            const account = accountByLogin(database, login);
            if (account.role !== "owner") {
                throw new Error(`${account.login} is a member. Only owners hold tokens.`);
            }
            const app = appRef === undefined ? null : database.platform.getApp(appRef) ?? database.platform.getAppBySlug(appRef);
            if (appRef !== undefined && (!app || app.ownerId !== account.id)) {
                throw new Error(`${account.login} owns no app ${JSON.stringify(appRef)}.`);
            }
            const expiresAt = days === undefined ? null : Date.now() + Number(days) * 86_400_000;
            const { credential, token } = issueCredential(database.platform, { ownerId: account.id, kind: app ? "app" : "personal", name, appId: app?.id ?? null, expiresAt });
            if (parsed.flags.has("--json")) {
                console.log(JSON.stringify({ id: credential.id, name, kind: credential.kind, login: account.login, appId: credential.appId, expiresAt: credential.expiresAt === null ? null : time(credential.expiresAt), token }));
            }
            else {
                console.log(`Created token ${credential.id} for ${account.login}${app ? `, limited to app ${app.slug}` : ""}. It is shown only now:\n${token}`);
            }
        }
        finally {
            database.close();
        }
        return;
    }
    if (subcommand === "list") {
        const parsed = parseArgs(args, ["--login"], ["--json"]);
        const database = openDatabase(parsed);
        try {
            const login = parsed.values.get("--login");
            const owner = login === undefined ? undefined : accountByLogin(database, login);
            const logins = new Map(database.identity.listAccounts().map((account) => [account.id, account.login]));
            const now = Date.now();
            const tokens = database.platform.listCredentials(owner?.id).map((credential) => ({ ...credential, login: logins.get(credential.ownerId) ?? null, status: credentialStatus(credential, now) }));
            console.log(parsed.flags.has("--json")
                ? JSON.stringify({ tokens })
                : table([["id", "kind", "name", "login", "app", "last used", "status"], ...tokens.map((token) => [token.id, token.kind, token.name, token.login ?? "-", token.appId ?? "-", time(token.lastUsedAt), token.status])]));
        }
        finally {
            database.close();
        }
        return;
    }
    if (subcommand === "revoke") {
        const parsed = parseArgs(args, [], []);
        const [id] = parsed.positionals;
        if (!id || parsed.positionals.length !== 1) {
            throw new Error("Usage: nook admin token revoke <token-id>. Run nook admin token list to see the ids.");
        }
        const database = openDatabase(parsed);
        try {
            if (!database.platform.revokeCredential(id, Date.now())) {
                throw new Error(`No active token ${JSON.stringify(id)}. Run nook admin token list to see the ids.`);
            }
            console.log(`Revoked token ${id}.`);
        }
        finally {
            database.close();
        }
        return;
    }
    throw new Error(`Unknown admin token command: ${subcommand ?? "(none)"}. Expected create, list, or revoke.`);
}

function backupCommand(args: string[]): void {
    const parsed = parseArgs(args, ["--to"], ["--json"]);
    const { target, manifest } = createBackup(dataDirOf(parsed), required(parsed, "--to"));
    const bytes = manifest.entries.reduce((total, entry) => total + entry.bytes, 0);
    const databases = manifest.entries.filter((entry) => entry.kind === "database").length;
    console.log(parsed.flags.has("--json")
        ? JSON.stringify({ backup: target, createdAt: manifest.createdAt, databases, files: manifest.entries.length - databases, bytes })
        : `Backed up ${databases} databases and ${manifest.entries.length - databases} files (${bytes} bytes) to ${target}.`);
}

async function purgeCommand(args: string[]): Promise<void> {
    const parsed = parseArgs(args, [], ["--json"]);
    const [ref] = parsed.positionals;
    if (!ref || parsed.positionals.length !== 1) {
        throw new Error("Usage: nook admin purge <app-id-or-slug>. Run nook apps list to see the ids.");
    }
    const database = openDatabase(parsed);
    try {
        const { app, bytes, removed } = await purgeApp(prepareDataDir(dataDirOf(parsed)), database, ref);
        console.log(parsed.flags.has("--json")
            ? JSON.stringify({ id: app.id, slug: app.slug, bytes, removed })
            : removed.length === 0
                ? `Nothing of ${app.slug} (${app.id}) is left to purge.`
                : `Purged ${app.slug} (${app.id}): ${removed.join(", ")}, ${bytes} bytes. Its record stays, terminated, so its id and hostname are never reused.`);
    }
    finally {
        database.close();
    }
}

function restoreCommand(args: string[]): void {
    const parsed = parseArgs(args, ["--from"], ["--json"]);
    const { dataDir, manifest } = restoreBackup(required(parsed, "--from"), dataDirOf(parsed));
    console.log(parsed.flags.has("--json")
        ? JSON.stringify({ dataDir, backupCreatedAt: manifest.createdAt, entries: manifest.entries.length })
        : `Restored the backup of ${manifest.createdAt} into ${dataDir}: ${manifest.entries.length} files, each checked against the manifest. Start the server to use it.`);
}

/** `nook admin`: recovery and automation inside the container. */
export async function adminCommand(args: string[]): Promise<void> {
    const [group, subcommand, ...rest] = args;
    if (!group || args.includes("--help") || args.includes("-h")) {
        console.log(ADMIN_USAGE);
        return;
    }
    if (group === "backup") {
        backupCommand(args.slice(1));
        return;
    }
    if (group === "restore") {
        restoreCommand(args.slice(1));
        return;
    }
    if (group === "purge") {
        await purgeCommand(args.slice(1));
        return;
    }
    if (group === "account") {
        await accountCommand(subcommand, rest);
        return;
    }
    if (group === "token") {
        tokenCommand(subcommand, rest);
        return;
    }
    throw new Error(`Unknown admin command: ${group}. Expected account, token, backup, restore or purge. Run nook admin --help for the usage.`);
}
