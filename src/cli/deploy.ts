import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ARTIFACT_MEDIA_TYPE, NOOK_VERSION, SERVER_ENV_FILE, createArtifact, stableStringify } from "../artifact/index.js";
import { parseTableDeletions } from "../database/schema-change.js";
import { type MemorySourceStore, createMemorySourceStoreFromDirectory } from "../source-store.js";
import { cliCommand } from "../command.js";
import { hasFlag, positionals, readArg, resolveAppDir, usageError } from "./args.js";
import { buildApp, readAppServerEnv } from "./build.js";
import { defaultArtifactPath, controlApiUrl, readAppBinding, readResponseJson, writeAppBinding } from "./control-api.js";
import { authorizationHeaders } from "./credentials.js";
import { notAuthenticatedMessage } from "./errors.js";
import type { TableDeletion } from "../database/schema-change.js";
/** What `build` writes and `deploy` sends: the artifact, its client bundle, and their hashes. */
type DeployEnvelope = {
    artifact: Awaited<ReturnType<typeof createArtifact>>["artifact"];
    artifactHash: string;
    clientBundle: string;
    clientBundleHash: string;
    mediaType: typeof ARTIFACT_MEDIA_TYPE;
};
type DeployRequestBody = {
    artifact: DeployEnvelope["artifact"];
    clientBundle: string;
    clientVersion: string;
    deleteTables?: TableDeletion[];
    serverEnv?: {
        mode: "replace";
        values: Record<string, string>;
    };
};
/** The create and update responses: PUT /v1/apps/{id}, POST /v1/apps. */
type DeployResponse = {
    appId: string;
    updatedAt?: string | null;
    url: string;
};
async function buildDeployEnvelope(appArg: string | undefined, sourceStore?: MemorySourceStore): Promise<DeployEnvelope> {
    const appDir = resolveAppDir(appArg);
    sourceStore ??= await createMemorySourceStoreFromDirectory(appDir);
    const built = await buildApp({
        appDir,
        appId: `deploy-${Date.now()}`,
        sourceStore
    });
    // The server checks the size against its own limit.
    const artifact = await createArtifact({
        app: built.app,
        maxArtifactBytes: Number.POSITIVE_INFINITY,
        clientOut: built.clientOut,
        clientStyles: built.clientStyles,
        serverInputs: built.serverInputs,
        serverOut: built.serverOut,
        sourceStore,
        tools: built.tools
    });
    return {
        artifact: artifact.artifact,
        artifactHash: artifact.artifactHash,
        clientBundle: artifact.clientBundle,
        clientBundleHash: artifact.clientBundleHash,
        mediaType: ARTIFACT_MEDIA_TYPE
    };
}
function deployRequestBody(envelope: DeployEnvelope, { serverEnv, deleteTables }: {
    deleteTables?: TableDeletion[];
    serverEnv?: Record<string, string>;
} = {}): string {
    const body: DeployRequestBody = {
        artifact: envelope.artifact,
        clientBundle: envelope.clientBundle,
        clientVersion: NOOK_VERSION
    };
    if (deleteTables?.length)
        body.deleteTables = deleteTables;
    if (serverEnv !== undefined) {
        body.serverEnv = {
            mode: "replace",
            values: serverEnv
        };
    }
    return JSON.stringify(body);
}
export async function buildCommand(args: string[]): Promise<void> {
    const [appArg] = positionals(args);
    const appDir = resolveAppDir(appArg);
    const out = readArg(args, "--out", defaultArtifactPath(appDir));
    const envelope = await buildDeployEnvelope(appArg);
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${stableStringify(envelope)}\n`);
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({
            artifactHash: envelope.artifactHash,
            artifactPath: out,
            clientBundleHash: envelope.clientBundleHash,
            format: envelope.artifact.format
        }, null, 2));
        return;
    }
    console.log(`Artifact written to ${out}`);
    console.log(`Artifact: ${envelope.artifactHash}`);
    console.log(`Client:   ${envelope.clientBundleHash}`);
}
export async function deployCommand(args: string[]): Promise<void> {
    const separatorIndex = args.indexOf("--");
    const options = separatorIndex === -1 ? args : args.slice(0, separatorIndex);
    const confirmations = [];
    for (let index = 0; index < options.length; index += 1) {
        const option = options[index];
        if (option !== "--delete-table" && !option.startsWith("--delete-table="))
            continue;
        const value = readArg(options.slice(index), "--delete-table")!;
        const match = /^([^=]+)=([1-9][0-9]*)$/.exec(value);
        if (!match)
            throw new Error("--delete-table needs TABLE=COUNT, for example --delete-table archived=12.");
        confirmations.push({ table: match[1], rowCount: Number(match[2]) });
        if (option === "--delete-table")
            index += 1;
    }
    const deleteTables = parseTableDeletions(confirmations);
    const [appArg, extra] = positionals(args);
    if (extra) {
        usageError(`${cliCommand} deploy takes one app directory. Run ${cliCommand} help to print every command.`);
    }
    const api = controlApiUrl(args);
    const appDir = resolveAppDir(appArg);
    const binding = await readAppBinding(appDir);
    const authHeaders = await authorizationHeaders(api);
    if (!authHeaders.Authorization) {
        throw new Error(notAuthenticatedMessage(api, binding ? `Updating app ${binding.appId}` : `${cliCommand} deploy`));
    }
    if (deleteTables.length && !binding) {
        throw new Error("--delete-table needs an app that was deployed before. No app was created.");
    }
    const sourceStore = await createMemorySourceStoreFromDirectory(appDir);
    const serverEnvFileExists = sourceStore.hasFile(SERVER_ENV_FILE);
    const serverEnv = await readAppServerEnv(sourceStore);
    const serverEnvKeys = Object.keys(serverEnv).sort();
    const envelope = await buildDeployEnvelope(appDir, sourceStore);
    const headers = {
        ...authHeaders,
        "Content-Type": "application/json"
    };
    const mode = binding ? "updated" : "created";
    // Without the file, the server keeps the env it has, so a deploy from a checkout without secrets wipes none.
    const serverEnvSynced = serverEnvFileExists;
    const response = binding
        ? await fetch(`${api}/v1/apps/${encodeURIComponent(binding.appId)}`, {
            body: deployRequestBody(envelope, { serverEnv: serverEnvFileExists ? serverEnv : undefined, deleteTables }),
            headers,
            method: "PUT"
        })
        : await fetch(`${api}/v1/apps`, {
            body: deployRequestBody(envelope, { serverEnv: serverEnvFileExists ? serverEnv : undefined }),
            headers,
            method: "POST"
        });
    const deployed = (await readResponseJson(response, undefined, {
        api,
        what: `${cliCommand} deploy to ${api}`
    })) as DeployResponse;
    await writeAppBinding(appDir, { appId: deployed.appId });
    if (hasFlag(args, "--json")) {
        console.log(JSON.stringify({
            ...deployed,
            ...(serverEnvSynced ? { serverEnv: { keys: serverEnvKeys, mode: "replace", synced: true } } : {})
        }, null, 2));
        return;
    }
    console.log(`${mode === "updated" ? "Updated" : "Created"} app.\n`);
    console.log(`App:        ${deployed.url}`);
    console.log(`Updated:    ${deployed.updatedAt || "unknown"}`);
    console.log(`Inspect:    ${cliCommand} inspect ${deployed.appId}`);
    if (serverEnvSynced) {
        console.log(`\nServer env: ${serverEnvKeys.length} synced`);
        for (const key of serverEnvKeys) {
            console.log(`  ${key}`);
        }
    }
}
