import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createGuestAuth, createSignedOutAuth, type GuestAuth, type SignedOutAuth } from "../_core/identity.js";
import { cliCommand } from "../command.js";
import { root, usageError } from "./args.js";
function authFile(): string {
    return resolve(root, ".nook/auth.json");
}
function isDevGuest(value: unknown): value is GuestAuth {
    if (!value || typeof value !== "object") {
        return false;
    }
    const auth: Partial<Record<keyof GuestAuth, unknown>> = value;
    return (typeof auth.userId === "string" &&
        auth.userId.startsWith("guest:") &&
        typeof auth.displayName === "string" &&
        auth.isAuthenticated === false &&
        auth.isGuest === true &&
        auth.isSignedIn === false &&
        auth.provider === "guest");
}
export async function readAuth(): Promise<GuestAuth | SignedOutAuth> {
    try {
        const auth: unknown = JSON.parse(await readFile(authFile(), "utf8"));
        return isDevGuest(auth) ? createGuestAuth(auth.userId) : createSignedOutAuth();
    }
    catch {
        return createSignedOutAuth();
    }
}
async function writeAuth(auth: GuestAuth | SignedOutAuth): Promise<void> {
    await mkdir(dirname(authFile()), { recursive: true });
    await writeFile(authFile(), `${JSON.stringify(auth, null, 2)}\n`);
}
export async function authCommand(args: string[]): Promise<void> {
    if (args[0] === "as" && !args[1]) {
        usageError(`Expected a name: ${cliCommand} auth as alice. The name becomes the local guest user id.`);
    }
    if (args[0] === "as" && args[1]) {
        const auth = createGuestAuth(args[1]);
        await writeAuth(auth);
        console.log(`Local development identity set to ${auth.userId}. This is not a protected guest session.`);
        return;
    }
    if (args[0] === "reset") {
        await writeAuth(createSignedOutAuth());
        console.log("Local development identity cleared. Each browser uses its own guest session.");
        return;
    }
    usageError(`Unknown auth subcommand: ${args[0] || "(none)"}. Expected login, status, logout, as <name>, or reset.`);
}
