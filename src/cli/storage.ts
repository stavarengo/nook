// `nook storage` subcommands: list, get, put, and delete the files an app stored.
// With no target the commands talk to `nook dev` on `--port`; with an app id or
// URL they talk to the deployed app with the same credentials as `nook db` and
// `nook inspect`.
import { readFile, writeFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { cliCommand } from "../command.js";
import { hasFlag, positionals, readArg, readNumberArg, root, usageError } from "./args.js";
import { readAuth } from "./auth-store.js";
import { CommandFailure, runCommandWithFailures } from "./command-failure.js";
import { controlApiUrl, isLocalHostname } from "./control-api.js";
import { tokenForApi } from "./credentials.js";
import { refusedCredentialAction } from "./errors.js";
import { ServerRequestError, unsentCredentialAction, deployedAppUrl, serverJsonClientFor, serverTargetContext } from "./inspect.js";
import type { JsonRecord } from "../_core/index.js";
/** `nook dev` on a loopback origin, acting as a local guest. */
type LocalStorageTarget = {
    guestName: string;
    onServer: false;
    origin: string;
};
/** An app id or URL, resolved later through the inspect lookup. */
type ServerStorageTarget = {
    onServer: true;
    raw: string;
};
type StorageTarget = LocalStorageTarget | ServerStorageTarget;
type AppRoute = {
    onServer: boolean;
    origin: string;
    path: string;
};
type StorageListedObject = {
    contentType: string;
    key: string;
    size: number;
    uploaderEmail?: string | null;
};
/** GET /__nook/storage, with the totals filled in and the prefix filter applied. */
type StorageListing = {
    configured?: boolean;
    objects: StorageListedObject[];
    prefix?: string;
    scanned?: number;
    totalBytes: number;
    totalCount: number;
    truncated: boolean;
};
const STORAGE_KEY_PATTERN = /^(public|private)\/[0-9a-f]{32}$/;
// Enough to cover what people actually upload from a shell. Anything else is sent as
// `application/octet-stream`, which storage stores and serves as an attachment.
const CONTENT_TYPE_BY_EXTENSION = new Map([
    [".avif", "image/avif"],
    [".csv", "text/csv"],
    [".gif", "image/gif"],
    [".jpeg", "image/jpeg"],
    [".jpg", "image/jpeg"],
    [".json", "application/json"],
    [".md", "text/markdown"],
    [".mp3", "audio/mpeg"],
    [".mp4", "video/mp4"],
    [".pdf", "application/pdf"],
    [".png", "image/png"],
    [".svg", "image/svg+xml"],
    [".txt", "text/plain"],
    [".wav", "audio/wav"],
    [".webm", "video/webm"],
    [".webp", "image/webp"],
    [".zip", "application/zip"]
]);
function assertStorageKey(value: string): string {
    const key = String(value ?? "").trim().replace(/^\/+/, "");
    if (!STORAGE_KEY_PATTERN.test(key)) {
        throw new CommandFailure(`"${value}" is not a storage key. Keys look like public/<32 hex characters> or private/<32 hex characters>.`, `Run ${cliCommand} storage list to see the keys for this app.`);
    }
    return key;
}
function isLocalUrl(value: string): boolean {
    try {
        return isLocalHostname(new URL(value).hostname);
    }
    catch {
        return false;
    }
}
/**
 * The development identity the CLI acts as against `nook dev`. `nook auth as
 * <name>` picks the guest, otherwise the CLI is `guest:cli`. The dev server accepts
 * `?nook_guest=` on every app route, so uploads and deletes have an uploader.
 */
async function localGuestName(): Promise<string> {
    const auth = await readAuth();
    return auth.isGuest ? auth.userId.replace(/^guest:/, "") : "cli";
}
async function resolveStorageTarget(target: string | undefined, args: string[]): Promise<StorageTarget> {
    if (!target) {
        const port = readNumberArg(args, "--port", 3000);
        return { guestName: await localGuestName(), onServer: false, origin: `http://localhost:${port}` };
    }
    if (isLocalUrl(target)) {
        return { guestName: await localGuestName(), onServer: false, origin: new URL(target).origin };
    }
    return { onServer: true, raw: target };
}
/** Pull a message out of either error envelope: `{ error: { code, message } }` or `{ error: "..." }`. */
function storageErrorMessage(body: string, status: number): string {
    try {
        const parsed = JSON.parse(body) as {
            error?: unknown;
        } | null;
        const error = parsed?.error;
        if (typeof error === "string" && error) {
            return error;
        }
        const message = (error as {
            message?: unknown;
        } | null | undefined)?.message;
        if (typeof message === "string" && message) {
            return message;
        }
    }
    catch {
        // Not JSON. Fall through to the status line below.
    }
    return `Request failed with ${status}.`;
}
function parseJsonResponse(body: string, what: string): unknown {
    try {
        return JSON.parse(body);
    }
    catch {
        throw new CommandFailure(`${what}: the server did not return JSON.`, "Check that the target is a Nook app and not a proxy or a different server.");
    }
}
/** Accept a listing only when it has the `objects` array the commands read. */
function assertStorageListing(value: unknown, what: string): StorageListing {
    const listing = value as {
        objects?: unknown;
        totalBytes?: unknown;
        totalCount?: unknown;
        truncated?: unknown;
    } | null;
    if (!listing || typeof listing !== "object" || !Array.isArray(listing.objects)) {
        throw new CommandFailure(`${what}: the server returned no file listing.`, "Check that the target is a Nook app and not a proxy or a different server.");
    }
    return {
        ...listing,
        objects: listing.objects,
        totalBytes: typeof listing.totalBytes === "number" ? listing.totalBytes : 0,
        totalCount: typeof listing.totalCount === "number" ? listing.totalCount : listing.objects.length,
        truncated: listing.truncated === true
    };
}
function unreachableFailure(origin: string, onServer: boolean, cause: unknown): CommandFailure {
    if (onServer) {
        return new CommandFailure(`Unable to reach ${origin}: ${cause instanceof Error ? cause.message : String(cause)}`, "Check the app id or URL, then confirm the app is still deployed.");
    }
    return new CommandFailure(`Unable to reach the development server at ${origin}.`, `Start it with ${cliCommand} dev, or pass an app id to use a deployed app.`);
}
/** Fetch an app route on the target, turning transport failures into command failures. */
async function requestApp(target: Pick<AppRoute, "onServer" | "origin">, path: string, init: RequestInit = {}): Promise<Response> {
    try {
        return await fetch(`${target.origin}${path}`, init);
    }
    catch (error) {
        throw unreachableFailure(target.origin, target.onServer, error);
    }
}
/** The app origin for a public app route, plus the guest identity on local targets. */
async function appRouteTarget(target: StorageTarget, args: string[], path: string, params: Record<string, string> = {}): Promise<AppRoute> {
    const search = new URLSearchParams(params);
    if (!target.onServer) {
        search.set("nook_guest", target.guestName);
    }
    const encoded = search.toString();
    const query = encoded ? `?${encoded}` : "";
    if (!target.onServer) {
        return { onServer: false, origin: target.origin, path: `${path}${query}` };
    }
    return { onServer: true, origin: await deployedAppUrl(target.raw, args), path: `${path}${query}` };
}
function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KiB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
function notAuthorizedToList(detail: string, error: ServerRequestError, context: { api: string; appId: string | null }): CommandFailure {
    return new CommandFailure(`Not authorized to list files for this app: ${detail}`, error.sentCredential
        ? refusedCredentialAction(error.status === 403 ? 403 : 401, context.api)
        : unsentCredentialAction(context.appId, context.api, "File listing"));
}
async function readLocalStorageListing(target: LocalStorageTarget): Promise<StorageListing> {
    const response = await requestApp(target, "/__nook/storage");
    const body = await response.text();
    if (!response.ok) {
        throw new CommandFailure(`Unable to list files: ${storageErrorMessage(body, response.status)}`);
    }
    return assertStorageListing(parseJsonResponse(body, "Unable to list files"), "Unable to list files");
}
// The inspect client is reused verbatim so `storage list <app-id>` resolves and
// authenticates exactly like `db list <app-id>`, including its fallback of calling a
// local API with a Host header when the app hostname does not resolve.
async function readServerStorageListing(target: ServerStorageTarget, args: string[]): Promise<StorageListing> {
    let listing: unknown;
    let context = { api: "", appId: null as string | null };
    try {
        const resolved = await serverTargetContext(target.raw, args);
        context = resolved;
        listing = await serverJsonClientFor(resolved)("/__nook/storage");
    }
    catch (error) {
        if (error instanceof ServerRequestError) {
            throw notAuthorizedToList(storageErrorMessage(error.body, error.status), error, context);
        }
        throw new CommandFailure(`Unable to list files for ${target.raw}: ${error instanceof Error ? error.message : String(error)}`, "Check the app id or URL, then confirm the app is still deployed.");
    }
    return assertStorageListing(listing, `Unable to list files for ${target.raw}`);
}
async function readStorageListing(target: StorageTarget, args: string[]): Promise<StorageListing> {
    const listing = target.onServer
        ? await readServerStorageListing(target, args)
        : await readLocalStorageListing(target);
    const prefix = readArg(args, "--prefix");
    if (!prefix) {
        return listing;
    }
    const matched = listing.objects.filter((object) => object.key.startsWith(prefix));
    return {
        ...listing,
        objects: matched,
        prefix,
        scanned: listing.objects.length,
        totalBytes: matched.reduce((total, object) => total + object.size, 0),
        totalCount: matched.length
    };
}
async function storageListCommand(args: string[], target: string | undefined): Promise<void> {
    const resolved = await resolveStorageTarget(target, args);
    const listing = await readStorageListing(resolved, args);
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(listing, null, 2));
        return;
    }
    if (listing.configured === false) {
        console.log("Storage is not available for this app, so it holds no files.");
        console.log(`Run ${cliCommand} inspect to check that this app is live.`);
        return;
    }
    const partial = listing.prefix !== undefined && listing.truncated;
    if (listing.objects.length === 0) {
        if (partial) {
            console.log(`No files match that prefix in the newest ${listing.scanned} files.`);
            console.log("The listing is truncated, so older files were not checked.");
            return;
        }
        console.log(listing.prefix !== undefined ? "No files match that prefix." : "No files stored.");
        return;
    }
    const keyWidth = Math.max("Key".length, ...listing.objects.map((object) => object.key.length));
    const sizeCells = listing.objects.map((object) => formatBytes(object.size));
    const sizeWidth = Math.max("Size".length, ...sizeCells.map((cell) => cell.length));
    const typeWidth = Math.max("Type".length, ...listing.objects.map((object) => object.contentType.length));
    console.log(`${"Key".padEnd(keyWidth)}  ${"Size".padEnd(sizeWidth)}  ${"Type".padEnd(typeWidth)}  Uploader`);
    listing.objects.forEach((object, index) => {
        console.log(`${object.key.padEnd(keyWidth)}  ${sizeCells[index].padEnd(sizeWidth)}  ${object.contentType.padEnd(typeWidth)}  ${object.uploaderEmail ?? "-"}`);
    });
    const note = partial
        ? ` (matched in the newest ${listing.scanned} files; listing truncated)`
        : listing.truncated
            ? " (listing truncated)"
            : "";
    console.log(`\n${listing.totalCount} file${listing.totalCount === 1 ? "" : "s"}, ${formatBytes(listing.totalBytes)}${note}`);
}
function downloadRefusedHint(key: string, onServer: boolean, guestName: string | undefined): string {
    if (!onServer) {
        return `${cliCommand} dev refused the download for guest:${guestName}. If the app sets auth.requireSignIn, private files need a signed-in app user, so open the file from the app instead.`;
    }
    if (key.startsWith("private/")) {
        return "On a server, a private file downloads only for a visitor of the app, never with the CLI's credential, so open it from the app instead. Every file downloads against nook dev.";
    }
    return "On a server, public files download without sign-in unless the app requires sign-in. Open the file from the app instead.";
}
async function storageGetCommand(args: string[], rawKey: string, target: string | undefined): Promise<void> {
    const key = assertStorageKey(rawKey);
    const resolved = await resolveStorageTarget(target, args);
    const outArg = readArg(args, "--out");
    if (hasFlag(args, "--json") && !outArg) {
        throw new CommandFailure("--json cannot be used without --out, because the file bytes would be mixed into the JSON output.", `Run ${cliCommand} storage get ${key} --out <file> --json.`);
    }
    // Downloads are an app route, not an inspect route, so they take app-user
    // credentials rather than the owner credential this CLI holds. Sending the
    // CLI's token here would leak it to the app without granting any extra read.
    const route = await appRouteTarget(resolved, args, `/storage/${key}`);
    const response = await requestApp(route, route.path);
    if (!response.ok) {
        const body = await response.text();
        if (response.status === 401 || response.status === 403) {
            throw new CommandFailure(`Unable to download ${key}: ${storageErrorMessage(body, response.status)}`, downloadRefusedHint(key, resolved.onServer, resolved.onServer ? undefined : resolved.guestName));
        }
        if (response.status === 404) {
            throw new CommandFailure(`No file at ${key}.`, `Run ${cliCommand} storage list${target ? ` ${target}` : ""} to see the keys that exist.`);
        }
        throw new CommandFailure(`Unable to download ${key}: ${storageErrorMessage(body, response.status)}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    if (!outArg) {
        process.stdout.write(bytes);
        return;
    }
    const outPath = resolve(root, outArg);
    try {
        await writeFile(outPath, bytes);
    }
    catch (error) {
        throw new CommandFailure(`Unable to write ${outPath}: ${error instanceof Error ? error.message : String(error)}`, "Pass --out a path in a directory that exists and is writable.");
    }
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({ contentType, key, path: outPath, size: bytes.byteLength }, null, 2));
        return;
    }
    console.log(`Wrote ${formatBytes(bytes.byteLength)} to ${outPath} (${contentType}).`);
}
function contentTypeForFile(path: string, args: string[]): string {
    const explicit = readArg(args, "--content-type");
    if (explicit) {
        return explicit;
    }
    return CONTENT_TYPE_BY_EXTENSION.get(extname(path).toLowerCase()) ?? "application/octet-stream";
}
async function readUpload(filePath: string): Promise<Buffer> {
    let bytes: Buffer;
    try {
        bytes = await readFile(filePath);
    }
    catch (error) {
        throw new CommandFailure(`Unable to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`, "Pass a path to a readable file.");
    }
    if (bytes.byteLength === 0) {
        throw new CommandFailure(`${filePath} is empty.`, "Storage rejects empty uploads. Pass a file with bytes in it.");
    }
    return bytes;
}
async function storagePutCommand(args: string[], file: string, target: string | undefined): Promise<void> {
    if (readArg(args, "--key")) {
        throw new CommandFailure("Storage assigns the key, so --key is not accepted.", "Pass --public to store the file at a public key. The assigned key is printed when the upload finishes.");
    }
    const filePath = resolve(root, file);
    const bytes = await readUpload(filePath);
    const resolved = await resolveStorageTarget(target, args);
    const contentType = contentTypeForFile(filePath, args);
    const route = await appRouteTarget(resolved, args, "/storage", hasFlag(args, "--public") ? { public: "true" } : {});
    const response = await requestApp(route, route.path, {
        body: new Uint8Array(bytes),
        headers: { "Content-Type": contentType },
        method: "POST"
    });
    const body = await response.text();
    if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
            throw new CommandFailure(`Unable to upload ${basename(filePath)}: ${storageErrorMessage(body, response.status)}`, resolved.onServer
                ? "On a server, files are uploaded by visitors of the app, never with the CLI's credential. Upload against nook dev, or upload from the app with client.storage.upload."
                : `${cliCommand} dev refused the upload for guest:${resolved.guestName}. If the app sets auth.requireSignIn, uploads need a signed-in app user, so upload from the app with client.storage.upload instead.`);
        }
        throw new CommandFailure(`Unable to upload ${basename(filePath)}: ${storageErrorMessage(body, response.status)}`);
    }
    const uploaded = parseJsonResponse(body, `Unable to upload ${basename(filePath)}`) as JsonRecord;
    if (typeof uploaded.key !== "string" || typeof uploaded.url !== "string") {
        throw new CommandFailure(`Unable to upload ${basename(filePath)}: the server returned no key for the upload.`, "Check that the target is a Nook app and not a proxy or a different server.");
    }
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(uploaded, null, 2));
        return;
    }
    console.log(`Key:  ${uploaded.key}`);
    console.log(`URL:  ${uploaded.url}`);
    console.log(`Size: ${formatBytes(typeof uploaded.size === "number" ? uploaded.size : bytes.byteLength)} (${String(uploaded.contentType ?? contentType)})`);
}
function noCredential(): CommandFailure {
    return new CommandFailure("Deleting a file on a server needs an owner's credential.", `Run ${cliCommand} auth login, or set NOOK_TOKEN, then run this command again.`);
}
/**
 * Resolve the app id and owner token for an owner's operation on a server.
 * A URL must match a saved or bound app through the trusted API. Never send
 * the CLI's credential to an unknown URL or trust its manifest to choose an app.
 */
async function serverOwnerTarget(rawTarget: string, args: string[]): Promise<{
    api: string;
    appId: string;
    ownerToken: string;
}> {
    const context = await serverTargetContext(rawTarget, args, undefined, root);
    if (!context.appId) {
        throw new CommandFailure(`Unable to identify the app behind ${rawTarget}.`, `Pass the app id instead of the URL: ${cliCommand} storage delete <key> <app-id>. ${cliCommand} apps list shows your app ids.`);
    }
    const api = context.api || controlApiUrl(args);
    const ownerToken = await tokenForApi(api);
    if (!ownerToken) {
        throw noCredential();
    }
    return { api, appId: context.appId, ownerToken };
}
async function storageDeleteCommand(args: string[], rawKey: string, target: string | undefined): Promise<void> {
    const key = assertStorageKey(rawKey);
    const resolved = await resolveStorageTarget(target, args);
    // On a server the app's own delete route lets only the uploader delete a file,
    // so an owner deleting someone else's upload goes through the owner route of
    // the control API instead. Locally there is only one uploader, so the app route
    // is both correct and available without an API.
    if (resolved.onServer) {
        const { api, appId, ownerToken } = await serverOwnerTarget(resolved.raw, args);
        const deleteUrl = `${api}/v1/me/apps/${encodeURIComponent(appId)}/storage/${key}`;
        let response;
        try {
            response = await fetch(deleteUrl, {
                headers: { Authorization: `Bearer ${ownerToken}` },
                method: "DELETE"
            });
        }
        catch (error) {
            throw unreachableFailure(api, true, error);
        }
        const body = await response.text();
        if (!response.ok) {
            throw new CommandFailure(`Unable to delete ${key}: ${storageErrorMessage(body, response.status)}`, response.status === 404 ? "Only the app's owner can delete its files. Check that you are signed in as the owner." : undefined);
        }
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify({ deleted: true, appId, key }, null, 2));
            return;
        }
        console.log(`Deleted ${key}.`);
        return;
    }
    const route = await appRouteTarget(resolved, args, `/storage/${key}`);
    const response = await requestApp(route, route.path, { method: "DELETE" });
    if (!response.ok) {
        const body = await response.text();
        throw new CommandFailure(`Unable to delete ${key}: ${storageErrorMessage(body, response.status)}`, response.status === 401 || response.status === 403
            ? `${cliCommand} dev only lets the uploader delete a file, and the CLI acts as guest:${resolved.guestName}. Run ${cliCommand} auth as <name> to act as the uploader, or delete from the app.`
            : undefined);
    }
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({ deleted: true, key }, null, 2));
        return;
    }
    console.log(`Deleted ${key}.`);
}
export async function storageCommand(args: string[]): Promise<void> {
    const [subcommand, first, second] = positionals(args);
    if (subcommand === "list") {
        await runCommandWithFailures(args, () => storageListCommand(args, first));
        return;
    }
    if (subcommand === "get") {
        if (!first) {
            usageError(`Expected a storage key: ${cliCommand} storage get <key>.`);
        }
        await runCommandWithFailures(args, () => storageGetCommand(args, first, second));
        return;
    }
    if (subcommand === "put") {
        if (!first) {
            usageError(`Expected a file to upload: ${cliCommand} storage put <file>.`);
        }
        await runCommandWithFailures(args, () => storagePutCommand(args, first, second));
        return;
    }
    if (subcommand === "delete") {
        if (!first) {
            usageError(`Expected a storage key: ${cliCommand} storage delete <key>.`);
        }
        await runCommandWithFailures(args, () => storageDeleteCommand(args, first, second));
        return;
    }
    usageError(subcommand
        ? `Unknown storage subcommand: ${subcommand}. Expected list, get, put, or delete.`
        : "Expected a storage subcommand: list, get, put, or delete.");
}
