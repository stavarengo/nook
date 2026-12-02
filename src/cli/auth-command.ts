import { setTimeout } from "node:timers/promises";
import { cliCommand } from "../command.js";
import { hasFlag, parseOptions, positionals, root, shellQuote, table, usageError } from "./args.js";
import { notAuthenticatedMessage, signInCommand, terminalSafeText } from "./errors.js";
import { isBrowsableUrl, openUrlInBrowser } from "./browser.js";
import { readAppBinding, readResponseJson, controlApiUrl } from "./control-api.js";
import { clearSavedSignIn, authorizationHeaders, tokenForApi, saveSignIn, savedSignInToken } from "./credentials.js";
type CliSession = {
    code: string;
    expiresAt: string;
    intervalSeconds: number;
    pollSecret: string;
    sessionId: string;
    verificationUrl: string;
};
async function createCliSession(api: string): Promise<CliSession> {
    const response = await fetch(`${api}/v1/auth/cli-sessions`, { method: "POST" });
    return (await readResponseJson(response, undefined, { api, what: "Starting a CLI sign-in session" })) as CliSession;
}
type AccountView = Record<string, unknown>;
/** POST /v1/me/tokens. */
type CreatedToken = { id: string; name: string; kind: string; appId: string | null; expiresAt: string | null; token: string };
/** One entry of GET /v1/me/tokens. `current` marks the credential that made the request. */
type ListedToken = { id: string; name: string; kind: string; appId: string | null; expiresAt: string | null; lastUsedAt: string | null; current: boolean };
async function waitForCliSession(api: string, session: CliSession): Promise<{
    token: string;
    user?: AccountView;
}> {
    while (Date.now() < Date.parse(session.expiresAt)) {
        const response = await fetch(`${api}/v1/auth/cli-sessions/${encodeURIComponent(session.sessionId)}/exchange`, {
            body: JSON.stringify({ pollSecret: session.pollSecret }),
            headers: { "Content-Type": "application/json" },
            method: "POST"
        });
        // Invalid or expired sessions need a new sign-in. Other failures keep their
        // status guidance, including uncertain results and rate-limit reset times.
        const body = (await readResponseJson(response, undefined, {
            api,
            next: response.status === 401 || response.status === 410
                ? `The sign-in session is no longer valid. Run ${signInCommand(api)} again.`
                : undefined,
            what: "Waiting for CLI sign-in approval"
        })) as {
            status?: string;
            token?: string;
            user?: AccountView;
        };
        if (body.status === "approved" && body.token) {
            return { token: body.token, user: body.user };
        }
        await setTimeout(Math.max(250, Number(session.intervalSeconds || 1) * 1000));
    }
    throw new Error(`The CLI sign-in expired before it was approved. Run ${signInCommand(api)} and approve it in the browser.`);
}
async function saveCliSession(api: string, session: CliSession): Promise<{
    token: string;
    user?: Record<string, unknown>;
}> {
    const approved = await waitForCliSession(api, session);
    await saveSignIn({
        api,
        token: approved.token,
        updatedAt: new Date().toISOString(),
        user: approved.user
    });
    return approved;
}
export async function serverAuthCommand(args: string[]): Promise<boolean> {
    const [subcommand] = positionals(args);
    if (!["login", "status", "logout"].includes(subcommand)) {
        return false;
    }
    const api = controlApiUrl(args);
    if (subcommand === "login") {
        const session = await createCliSession(api);
        if (!isBrowsableUrl(session.verificationUrl)) {
            throw new Error(`The server at ${api} sent the sign-in address ${terminalSafeText(JSON.stringify(session.verificationUrl))}, which nook does not open: only https addresses, or http on this machine, with no credentials. Check that ${api} is your Nook server.`);
        }
        // With --json, standard output carries only the result, so a script can wait for the sign-in and parse it.
        const json = hasFlag(args, "--json");
        const say = json ? console.error : console.log;
        try {
            await openUrlInBrowser(session.verificationUrl);
            say(`Opened ${session.verificationUrl}`);
        }
        catch {
            console.warn(`Unable to open a browser. Open this URL manually: ${session.verificationUrl}`);
        }
        say(`Type this code on that page: ${session.code}`);
        say("Waiting for approval...");
        const approved = await saveCliSession(api, session);
        if (json) {
            console.log(JSON.stringify({ api, authenticated: true, user: approved.user }, null, 2));
        }
        else {
            console.log(`Authenticated${approved.user?.login ? ` as ${approved.user.login}` : ""}.`);
        }
        return true;
    }
    if (subcommand === "logout") {
        // Revoke the saved sign-in on the server too, so a copy of the file is useless. NOOK_TOKEN is never revoked here.
        const saved = savedSignInToken(api);
        if (saved) {
            const response = await fetch(`${api}/v1/auth/session`, { headers: { Authorization: `Bearer ${saved}` }, method: "DELETE" }).catch(() => null);
            if (!response?.ok && response?.status !== 401) {
                console.warn(`Could not revoke the saved token on ${api}${response ? ` (HTTP ${response.status})` : ""}. It is removed from this machine; revoke it with ${cliCommand} token revoke once the server is reachable.`);
            }
            await response?.body?.cancel();
        }
        const removed = await clearSavedSignIn(api);
        console.log(removed ? `Removed the saved sign-in for ${api}.` : `No saved sign-in for ${api}.`);
        return true;
    }
    const token = await tokenForApi(api);
    if (!token) {
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify({ api, authenticated: false }, null, 2));
        }
        else {
            console.log(notAuthenticatedMessage(api));
        }
        return true;
    }
    const response = await fetch(`${api}/v1/me`, { headers: await authorizationHeaders(api) });
    const result = (await readResponseJson(response, undefined, {
        api,
        what: `${cliCommand} auth status`
    })) as {
        user?: AccountView;
    };
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({ api, authenticated: true, ...result }, null, 2));
    }
    else {
        console.log(`Authenticated for ${api}${result.user?.login ? ` as ${result.user.login}` : ""}.`);
    }
    return true;
}
export async function tokenCommand(args: string[]): Promise<void> {
    const [subcommand, tokenId] = positionals(args);
    if (subcommand !== "create" && subcommand !== "list" && !(subcommand === "revoke" && tokenId)) {
        usageError(subcommand === "revoke"
            ? `Expected a token id: ${cliCommand} token revoke <token-id>. List ids with ${cliCommand} token list.`
            : subcommand
                ? `Unknown token subcommand: ${subcommand}. Expected create, list, or revoke.`
                : "Expected a token subcommand: create, list, or revoke.");
    }
    const api = controlApiUrl(args);
    const authorization = await authorizationHeaders(api);
    if (!authorization.Authorization) {
        throw new Error(notAuthenticatedMessage(api, `${cliCommand} token ${subcommand}`));
    }
    const headers = {
        ...authorization,
        "Content-Type": "application/json"
    };
    if (subcommand === "create") {
        const options = parseOptions(args, ["--name", "--api"], ["--personal", "--json"], "nook help", true);
        if (options.positionals.length !== 1 || options.positionals[0] !== "create") {
            throw new Error("Token creation takes only --name, --personal, --api and --json. For a token limited to one app, run the command in its directory.");
        }
        const personal = options.flags.has("--personal");
        const binding = personal ? null : await readAppBinding(root);
        if (!personal && !binding) {
            throw new Error(`No nook.json in this directory, so there is no app to limit the token to. Run ${cliCommand} deploy first, or pass --personal for an account-wide token.`);
        }
        const name = options.values.get("--name");
        if (!name) {
            throw new Error("Expected a token name. Add --name ci-deploy to the same token create command and keep its other options.");
        }
        const response = await fetch(`${api}/v1/me/tokens`, {
            body: JSON.stringify({ appId: binding?.appId ?? null, name }),
            headers,
            method: "POST"
        });
        const created = await readResponseJson(response, undefined, { api, what: `${cliCommand} token create` }) as CreatedToken;
        if (options.flags.has("--json")) {
            console.log(JSON.stringify(created, null, 2));
            return;
        }
        // The token alone on the last line, so it can be copied, or read with tail -n 1.
        console.log(`Created token ${created.id} "${created.name}", ${created.appId ? `limited to app ${created.appId}` : "for your whole account"}. It is shown only now:`);
        console.log(created.token);
        return;
    }
    if (subcommand === "list") {
        const response = await fetch(`${api}/v1/me/tokens`, { headers });
        const listed = await readResponseJson(response, undefined, { api, what: `${cliCommand} token list` }) as { tokens: ListedToken[] };
        if (hasFlag(args, "--json")) {
            console.log(JSON.stringify(listed, null, 2));
            return;
        }
        if (listed.tokens.length === 0) {
            console.log("No tokens.");
            return;
        }
        const when = (iso: string | null) => iso === null ? "-" : iso.replace(/\.\d+Z$/, "Z");
        console.log(table([
            ["id", "kind", "name", "app", "last used", "expires"],
            ...listed.tokens.map((token) => [token.id, token.kind, `${token.name}${token.current ? " (this CLI)" : ""}`, token.appId ?? "-", when(token.lastUsedAt), when(token.expiresAt)])
        ]));
        return;
    }
    if (subcommand === "revoke" && tokenId) {
        const response = await fetch(`${api}/v1/me/tokens/${encodeURIComponent(tokenId)}`, {
            headers,
            method: "DELETE"
        });
        const result = await readResponseJson(response, undefined, {
            api,
            next: response.status === 404
                ? `Check the id with ${cliCommand} token list --api ${shellQuote(api)}.`
                : undefined,
            what: `Revoking token ${tokenId}`
        });
        console.log(hasFlag(args, "--json") ? JSON.stringify(result, null, 2) : `Revoked ${tokenId}.`);
    }
}
