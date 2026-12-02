// Build the deploy artifact for a compiled app.
import { readFile } from "node:fs/promises";
import { cloneJson, errorMessage, stableStringify, type AppArtifact, type AppSchema, type EndpointDefinition, type JsonRecord, type SourceHandlerIr, type ToolIr } from "../_core/index.js";
import { DATABASE_API_VERSION, INDEX_CODEC_VERSION, MAX_INDEX_KEY_BYTES } from "../database/schema.js";
import { resolveAppFavicon } from "../favicon.js";
import { NOOK_VERSION } from "../version.js";
import type { SourceStoreLike } from "../source-store.js";
import { diagnostic, type Diagnostic } from "./diagnostics.js";
import { isPlainObject, rec } from "./json.js";
import { ARTIFACT_FORMAT, DEFAULT_APP_LIMITS, sha256, validateServerEnvPayload } from "./shared.js";
import { forbiddenSourceDiagnostics, readSourceFiles, serializeAuth, serializeEndpoints, serializeSchema } from "./source-scan.js";
import { validateArtifact } from "./validate.js";
export class DiagnosticsError extends Error {
    diagnostics: Diagnostic[];
    constructor(diagnostics: Diagnostic[]) {
        super(diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
        this.name = "DiagnosticsError";
        this.diagnostics = diagnostics;
    }
}
/** `{ name: { op: "source" } }` for every handler the source runtime executes. */
function sourceHandlerMap(handlers: unknown): Record<string, SourceHandlerIr> {
    const source: SourceHandlerIr = { op: "source" };
    return Object.fromEntries(Object.keys(handlers ?? {}).map((name): [string, SourceHandlerIr] => [name, source]));
}
/**
 * Scan and validate the source, read the bundles, resolve the favicon, and hash
 * everything. Returns the artifact fields and the raw pieces the caller needs.
 */
async function buildArtifactBase({ app, clientOut, clientStyles, serverInputs, serverOut, sourceStore, tools = {}, version = NOOK_VERSION }: ArtifactBuildOptions) {
    const sourceFiles = await readSourceFiles(sourceStore);
    const diagnostics = forbiddenSourceDiagnostics(sourceFiles, { serverInputs });
    if (typeof app.__nookCreateDb !== "function") {
        diagnostics.push(diagnostic("server/index.ts", 'The server default export must use app({...}) from "nook/server".'));
    }
    const { diagnostics: schemaDiagnostics, schema } = serializeSchema(rec(app.schema));
    const { diagnostics: endpointDiagnostics, endpoints } = serializeEndpoints(rec(app.endpoints));
    const { auth, diagnostics: authDiagnostics } = serializeAuth(app);
    diagnostics.push(...schemaDiagnostics);
    diagnostics.push(...endpointDiagnostics);
    diagnostics.push(...authDiagnostics);
    if (diagnostics.length > 0) {
        throw new DiagnosticsError(diagnostics);
    }
    const clientBundle = await readFile(clientOut);
    const serverBundle = await readFile(serverOut);
    if (serverBundle.byteLength === 0) {
        throw new DiagnosticsError([diagnostic("server/index.ts", "The bundled server module must not be empty.")]);
    }
    let favicon;
    try {
        favicon = await resolveAppFavicon(app, sourceStore);
    }
    catch (error) {
        throw new DiagnosticsError([diagnostic("app.favicon", errorMessage(error))]);
    }
    const sourceManifest = sourceFiles.map(({ bytes, hash, path }) => ({ bytes, hash, path }));
    const clientBundleHash = sha256(clientBundle);
    const common = {
        database: {
            apiVersion: DATABASE_API_VERSION,
            indexCodecVersion: INDEX_CODEC_VERSION,
            schemaHash: sha256(stableStringify(schema) ?? "")
        },
        name: app.name as string | undefined ?? "Nook App",
        client: {
            bundleHash: clientBundleHash,
            bytes: clientBundle.byteLength,
            entry: "/client.js",
            ...(clientStyles ? { styles: clientStyles } : {})
        },
        createdWith: {
            compiler: "0.1.0",
            nook: version
        },
        ...(favicon ? { favicon } : {}),
        format: ARTIFACT_FORMAT,
        limits: {
            maxRowsReturned: DEFAULT_APP_LIMITS.rowsReturned,
            maxValueBytes: DEFAULT_APP_LIMITS.maxValueBytes,
            maxIndexKeyBytes: MAX_INDEX_KEY_BYTES,
            maxRowsRead: DEFAULT_APP_LIMITS.databaseRowsRead,
            maxBytesRead: DEFAULT_APP_LIMITS.databaseBytesRead,
            maxDirectGets: DEFAULT_APP_LIMITS.databaseDirectGets,
            maxScanCalls: DEFAULT_APP_LIMITS.databaseScanCalls,
            maxWrites: DEFAULT_APP_LIMITS.databaseWrites
        },
        server: {
            actions: sourceHandlerMap(app.actions),
            auth,
            endpoints: endpoints as Record<string, EndpointDefinition>,
            helpers: {},
            imports: ["nook/server"],
            mutations: sourceHandlerMap(app.mutations),
            queries: sourceHandlerMap(app.queries),
            schema: schema as AppSchema,
            source: {
                bytes: serverBundle.byteLength,
                bundle: serverBundle.toString("base64"),
                bundleHash: sha256(serverBundle),
                entry: "/server.mjs"
            },
            ...(Object.keys(tools).length > 0 ? { tools } : {})
        },
        source: {
            files: sourceManifest,
            snapshotHash: sha256(stableStringify(sourceManifest) ?? "")
        }
    };
    return { clientBundle, clientBundleHash, common };
}
function finishArtifact<TArtifact extends AppArtifact>(artifact: TArtifact, clientBundle: Buffer, clientBundleHash: string, maxArtifactBytes: number | undefined): {
    artifact: TArtifact;
    artifactHash: string;
    clientBundle: string;
    clientBundleHash: string;
} {
    const diagnostics = validateArtifact(artifact, { maxArtifactBytes });
    if (diagnostics.length > 0) {
        throw new DiagnosticsError(diagnostics);
    }
    return {
        artifact,
        artifactHash: sha256(stableStringify(artifact) ?? ""),
        clientBundle: clientBundle.toString("base64"),
        clientBundleHash
    };
}
type ArtifactBuildOptions = {
    app: JsonRecord;
    clientOut: string;
    /** Set only when the supplied client bundle installs its own compiled CSS. */
    clientStyles?: AppArtifact["client"]["styles"];
    /** App-relative paths from buildApp. Omit to scan all server and shared files. */
    serverInputs?: readonly string[];
    serverOut: string;
    sourceStore: SourceStoreLike;
    /** WebMCP tools from buildApp. The deployed handlers do not carry them. */
    tools?: Record<string, ToolIr>;
    version?: string;
    /** The largest serialized artifact in bytes. Defaults to DEFAULT_APP_LIMITS.artifactBytes. */
    maxArtifactBytes?: number;
};
// The return type below is spelled out on purpose. The literal built with
// `satisfies AppArtifact` keeps `database`, `name`, `createdWith`, and
// `limits` required, which callers rely on. Annotating it as `AppArtifact`
// would widen them to the optional shape.
export async function createArtifact(options: ArtifactBuildOptions): Promise<{
    artifact: {
        format: "nook.artifact.v2";
        limits: {
            maxRowsReturned: number;
            maxValueBytes: number;
            maxIndexKeyBytes: number;
            maxRowsRead: number;
            maxBytesRead: number;
            maxDirectGets: number;
            maxScanCalls: number;
            maxWrites: number;
        };
        server: {
            tools?: Record<string, ToolIr> | undefined;
            actions: Record<string, SourceHandlerIr>;
            auth: import("../_core/ir.js").ServerAuth;
            endpoints: Record<string, EndpointDefinition>;
            helpers: {};
            imports: string[];
            mutations: Record<string, SourceHandlerIr>;
            queries: Record<string, SourceHandlerIr>;
            schema: AppSchema;
            source: {
                bytes: number;
                bundle: string;
                bundleHash: string;
                entry: string;
            };
        };
        source: {
            files: {
                bytes: number;
                hash: string;
                path: string;
            }[];
            snapshotHash: string;
        };
        favicon?: import("../favicon.js").ResolvedAppFavicon | undefined;
        database: {
            apiVersion: number;
            indexCodecVersion: number;
            schemaHash: string;
        };
        name: string;
        client: {
            styles?: "bundled" | undefined;
            bundleHash: string;
            bytes: number;
            entry: string;
        };
        createdWith: {
            compiler: string;
            nook: string;
        };
    };
    artifactHash: string;
    clientBundle: string;
    clientBundleHash: string;
}> {
    const { clientBundle, clientBundleHash, common } = await buildArtifactBase(options);
    return finishArtifact(common satisfies AppArtifact, clientBundle, clientBundleHash, options.maxArtifactBytes);
}
export function validateDeployPayload(payload: unknown, options: {
    /** The largest serialized artifact in bytes. Defaults to DEFAULT_APP_LIMITS.artifactBytes. */
    maxArtifactBytes?: number;
} = {}): {
    artifact: AppArtifact;
    artifactHash: string;
    clientBundle: Buffer<ArrayBuffer>;
    clientBundleBase64: string;
    clientBundleHash: string;
    serverEnv: Record<string, string> | undefined;
} {
    if (!isPlainObject(payload)) {
        throw new Error('Deploy payload must be a JSON object with artifact and clientBundle keys, like { "artifact": {...}, "clientBundle": "<base64>" }.');
    }
    const diagnostics = validateArtifact(payload.artifact, options);
    if (diagnostics.length > 0) {
        throw new DiagnosticsError(diagnostics);
    }
    const clientBundle = Buffer.from(String(payload.clientBundle ?? ""), "base64");
    const clientBundleHash = sha256(clientBundle);
    const artifactClient = rec(rec(payload.artifact).client);
    if (clientBundleHash !== artifactClient.bundleHash) {
        throw new Error(`The uploaded client bundle hashes to ${clientBundleHash}, but artifact.client.bundleHash says ${String(artifactClient.bundleHash)}. Rebuild the artifact so the two come from the same build.`);
    }
    if (clientBundle.byteLength !== artifactClient.bytes) {
        throw new Error(`The uploaded client bundle is ${clientBundle.byteLength} bytes, but artifact.client.bytes says ${String(artifactClient.bytes)}. Rebuild the artifact so the two come from the same build.`);
    }
    const artifactHash = sha256(stableStringify(payload.artifact) ?? "");
    const serverEnv = validateServerEnvPayload(payload.serverEnv);
    return {
        // validateArtifact accepted the payload, so its artifact has the shape.
        artifact: cloneJson(payload.artifact) as AppArtifact,
        artifactHash,
        clientBundle,
        clientBundleBase64: clientBundle.toString("base64"),
        clientBundleHash,
        serverEnv
    };
}
