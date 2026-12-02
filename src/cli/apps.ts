import { cliCommand } from "../command.js";
import { hasFlag, parseOptions, positionals, shellQuote, usageError } from "./args.js";
import { authorizationHeaders } from "./credentials.js";
import { controlApiUrl, readResponseJson } from "./control-api.js";
import { notAuthenticatedMessage } from "./errors.js";

/** GET /v1/me/apps. */
type AppList = {
    apps: {
        appId: string;
        name: string;
        status: string;
        url: string;
    }[];
};
async function cliAuthorizationHeaders(api: string): Promise<Record<string, string>> {
    const headers = await authorizationHeaders(api);
    if (!headers.Authorization) {
        throw new Error(notAuthenticatedMessage(api));
    }
    return headers;
}
async function listApps(args: string[]): Promise<void> {
    const [, unexpected] = positionals(args);
    if (unexpected) {
        usageError(`${cliCommand} apps list does not accept positional arguments.`);
    }
    const api = controlApiUrl(args);
    const response = await fetch(`${api}/v1/me/apps`, {
        headers: await cliAuthorizationHeaders(api)
    });
    const result = (await readResponseJson(response, undefined, { api, what: `${cliCommand} apps list` })) as AppList;
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (result.apps.length === 0) {
        console.log("No apps.");
        return;
    }
    for (const app of result.apps) {
        console.log(`${app.status.padEnd(10)}  ${app.appId}  ${app.name}  ${app.url}`);
    }
}
const retained = ["data", "files", "log", "server environment", "hostnames", "stored versions"];
const retainedAfterArchive = "Its data, files, log, server environment, hostnames and stored versions are kept.";
const retainedAfterTermination = (appId: string) => `Its data, files, log, server environment, hostnames and stored versions are kept until the server's operator deletes them with nook admin purge ${shellQuote(appId)}.`;
async function terminateApp(args: string[]): Promise<void> {
    const [, appId, unexpected] = positionals(args);
    if (!appId) {
        usageError(`Expected an app id: ${cliCommand} apps terminate <app-id> --yes.`);
    }
    if (unexpected) {
        usageError(`${cliCommand} apps terminate accepts exactly one app id.`);
    }
    const api = controlApiUrl(args);
    const headers = await cliAuthorizationHeaders(api);
    if (!hasFlag(args, "--yes")) {
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify({
                appId,
                requiresConfirmation: true,
                retained,
                stops: ["serving traffic", "updates"]
            }, null, 2));
            return;
        }
        console.log(`Terminate app ${appId}? This stops the deployed app from serving traffic and prevents further updates.`);
        console.log(retainedAfterTermination(appId));
        console.log(`Re-run with --yes to confirm: ${cliCommand} apps terminate ${shellQuote(appId)} --yes --api ${shellQuote(api)}`);
        return;
    }
    const response = await fetch(`${api}/v1/me/apps/${encodeURIComponent(appId)}/terminate`, {
        headers,
        method: "POST"
    });
    const result = await readResponseJson(response, undefined, {
        api,
        what: `Terminating app ${appId}`
    });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    console.log(`Terminated app ${appId}. The app no longer serves traffic and cannot be updated.`);
    console.log(retainedAfterTermination(appId));
}
async function archiveApp(args: string[]): Promise<void> {
    const [, appId, unexpected] = positionals(args);
    if (!appId) {
        usageError(`Expected an app id: ${cliCommand} apps archive <app-id>.`);
    }
    if (unexpected) {
        usageError(`${cliCommand} apps archive accepts exactly one app id.`);
    }
    const api = controlApiUrl(args);
    const response = await fetch(`${api}/v1/me/apps/${encodeURIComponent(appId)}/archive`, {
        headers: await cliAuthorizationHeaders(api),
        method: "POST"
    });
    const result = await readResponseJson(response, undefined, {
        api,
        what: `Archiving app ${appId}`
    });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    console.log(`Archived app ${appId}. The app no longer serves traffic.`);
    console.log(retainedAfterArchive);
    console.log(`Restore it with: ${cliCommand} apps restore ${shellQuote(appId)} --api ${shellQuote(api)}`);
}
async function restoreApp(args: string[]): Promise<void> {
    const [, appId, unexpected] = positionals(args);
    if (!appId) {
        usageError(`Expected an app id: ${cliCommand} apps restore <app-id>.`);
    }
    if (unexpected) {
        usageError(`${cliCommand} apps restore accepts exactly one app id.`);
    }
    const api = controlApiUrl(args);
    const response = await fetch(`${api}/v1/me/apps/${encodeURIComponent(appId)}/restore`, {
        headers: await cliAuthorizationHeaders(api),
        method: "POST"
    });
    const result = await readResponseJson(response, undefined, {
        api,
        what: `Restoring app ${appId}`
    });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    console.log(`Restored app ${appId}. The app can serve traffic again.`);
}
export const appCommands = new Map([
    ["list", listApps],
    ["archive", archiveApp],
    ["restore", restoreApp],
    ["terminate", terminateApp]
]);

export async function appsCommand(args: string[]): Promise<void> {
    const [action] = positionals(args);
    const command = appCommands.get(action);
    if (!command) {
        usageError(`Expected an apps command: ${[...appCommands.keys()].join(", ")}. Run ${cliCommand} help for usage.`);
    }
    parseOptions(args, ["--api"], action === "terminate" ? ["--yes", "--json"] : ["--json"], `${cliCommand} help`, true);
    await command(args);
}
