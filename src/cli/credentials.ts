import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { errorMessage, isEnoent } from "../_core/index.js";
import { canonicalControlApiUrl } from "./control-api.js";
type SavedSignIns = {
    profiles: Record<string, SavedSignIn>;
};
function credentialsFile(): string {
    return resolve(homedir(), ".nook/credentials.json");
}
function readSavedSignIns(): SavedSignIns {
    const path = credentialsFile();
    try {
        const parsed: Partial<SavedSignIns> | null = JSON.parse(readFileSync(path, "utf8"));
        return parsed && typeof parsed === "object" && parsed.profiles && typeof parsed.profiles === "object"
            ? { profiles: parsed.profiles }
            : { profiles: {} };
    }
    catch (error) {
        if (isEnoent(error)) {
            return { profiles: {} };
        }
        // JSON parser messages can include token bytes from the file.
        throw new Error(`Unable to read the saved sign-ins at ${path}: ${error instanceof SyntaxError ? "invalid JSON" : errorMessage(error)}. Delete that file and sign in again.`);
    }
}
async function writeSavedSignIns(auth: SavedSignIns): Promise<void> {
    const path = credentialsFile();
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
    // Replace the file so readers see complete JSON and old permissions cannot
    // expose the new token. Exclusive creation avoids reusing a leftover file.
    const tempPath = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    const file = await open(tempPath, "wx", 0o600);
    try {
        try {
            await file.writeFile(`${JSON.stringify(auth, null, 2)}\n`);
        }
        finally {
            await file.close();
        }
        await rename(tempPath, path);
    }
    catch (error) {
        // Cleanup must not hide the write or rename failure.
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
    }
}
type SavedSignIn = {
    api: string;
    token: string;
    updatedAt: string;
    user?: Record<string, unknown>;
};
/** The servers with a saved sign-in, by origin. */
export function savedSignInApis(): string[] {
    return Object.keys(readSavedSignIns().profiles);
}
export async function saveSignIn(profile: SavedSignIn): Promise<void> {
    const auth = readSavedSignIns();
    const api = canonicalControlApiUrl(profile.api);
    auth.profiles[api] = { ...profile, api };
    await writeSavedSignIns(auth);
}
export async function clearSavedSignIn(api: string): Promise<boolean> {
    const auth = readSavedSignIns();
    const canonicalApi = canonicalControlApiUrl(api);
    const removed = Boolean(auth.profiles[canonicalApi]);
    delete auth.profiles[canonicalApi];
    await writeSavedSignIns(auth);
    return removed;
}
function assertEnvironmentTokenDestination(api: string, env: NodeJS.ProcessEnv = process.env): void {
    if (!env.NOOK_TOKEN) {
        return;
    }
    const canonicalApi = canonicalControlApiUrl(api);
    // CI names the server it gave the token for. A command-line flag or a saved sign-in cannot authorize a different origin.
    const issuer = env.NOOK_TOKEN_API || env.NOOK_API;
    if (issuer && canonicalControlApiUrl(issuer) === canonicalApi) {
        return;
    }
    throw new Error(`Refusing to send NOOK_TOKEN to ${api}, which is not the origin the token was issued for. Set NOOK_TOKEN_API=${canonicalApi} to authorize this origin, or unset NOOK_TOKEN.`);
}
/** The token `auth login` saved for the server, ignoring NOOK_TOKEN. */
export function savedSignInToken(api: string): string {
    return readSavedSignIns().profiles[canonicalControlApiUrl(api)]?.token ?? "";
}
export async function tokenForApi(api: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
    if (env.NOOK_TOKEN) {
        assertEnvironmentTokenDestination(api, env);
        return env.NOOK_TOKEN;
    }
    return savedSignInToken(api);
}
export async function authorizationHeaders(api: string): Promise<Record<string, string>> {
    const token = await tokenForApi(api);
    return token ? { Authorization: `Bearer ${token}` } : {};
}
