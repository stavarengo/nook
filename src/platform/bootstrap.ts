import { readFileSync } from "node:fs";
import { ConfigError } from "./config.js";
import { hashPassword, passwordProblem } from "./passwords.js";
import { assertValidLogin, normalizeLogin } from "./sqlite-stores.js";
import type { Account, IdentityStore } from "./stores.js";

export type OwnerBootstrap = { login: string; password: string };

const BOOTSTRAP_VARIABLES = ["NOOK_OWNER_LOGIN", "NOOK_OWNER_PASSWORD", "NOOK_OWNER_PASSWORD_FILE"] as const;

/**
 * Reads the first-owner settings and removes them from `env`, whether or not they are valid,
 * so nothing started later in this process inherits them. Returns null when none is set.
 */
export function takeOwnerBootstrap(env: NodeJS.ProcessEnv): OwnerBootstrap | null {
    const [rawLogin, password, passwordFile] = BOOTSTRAP_VARIABLES.map((name) => env[name]);
    for (const name of BOOTSTRAP_VARIABLES) {
        delete env[name];
    }
    if (rawLogin === undefined && password === undefined && passwordFile === undefined) {
        return null;
    }
    const login = normalizeLogin(rawLogin ?? "");
    if (!login) {
        throw new ConfigError("NOOK_OWNER_LOGIN", "is required when NOOK_OWNER_PASSWORD or NOOK_OWNER_PASSWORD_FILE is set. Set it to the login name of the first owner.");
    }
    try {
        assertValidLogin(login);
    }
    catch (error) {
        throw new ConfigError("NOOK_OWNER_LOGIN", (error as Error).message.replace(/^Invalid login/, "is not a valid login:"));
    }
    if (password !== undefined && passwordFile !== undefined) {
        throw new ConfigError("NOOK_OWNER_PASSWORD_FILE", "and NOOK_OWNER_PASSWORD are both set. Set only one of them.");
    }
    if (password === undefined && passwordFile === undefined) {
        throw new ConfigError("NOOK_OWNER_PASSWORD", "is required with NOOK_OWNER_LOGIN. Set it, or set NOOK_OWNER_PASSWORD_FILE to a file holding the password.");
    }
    let value = password;
    let variable = "NOOK_OWNER_PASSWORD";
    if (passwordFile !== undefined) {
        variable = "NOOK_OWNER_PASSWORD_FILE";
        try {
            value = readFileSync(passwordFile, "utf8").replace(/\r?\n$/, "");
        }
        catch (error) {
            throw new ConfigError(variable, `names a file that cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}.`);
        }
    }
    const problem = passwordProblem(value!);
    if (problem) {
        throw new ConfigError(variable, passwordFile === undefined ? problem : `holds a password that ${problem}`);
    }
    return { login, password: value! };
}

/**
 * Creates the first owner from the bootstrap settings when no owner exists.
 * Returns the created account, or null when an owner already existed.
 */
export async function ensureOwner(identity: IdentityStore, bootstrap: OwnerBootstrap | null): Promise<Account | null> {
    if (identity.hasOwner()) {
        return null;
    }
    if (!bootstrap) {
        throw new ConfigError("NOOK_OWNER_LOGIN", "is required on the first start, together with NOOK_OWNER_PASSWORD or NOOK_OWNER_PASSWORD_FILE: no owner account exists yet. Or create one with: nook admin account create --role owner --login <login> --password-file <file>");
    }
    const passwordHash = await hashPassword(bootstrap.password);
    if (identity.findAccountByLogin(bootstrap.login)) {
        throw new ConfigError("NOOK_OWNER_LOGIN", `names the existing member account ${JSON.stringify(bootstrap.login)}. Choose another login.`);
    }
    return identity.createAccount({ login: bootstrap.login, role: "owner", passwordHash });
}
