import type { JsonRecord, JsonValue } from "./json.js";
/** A handler that the host runs via the source runtime. */
export type SourceHandlerIr = {
    op: "source";
};
/** What an artifact's `server.queries[name]` may be. */
export type QueryDefinition = SourceHandlerIr;
/** What an artifact's `server.mutations[name]` may be. */
export type MutationDefinition = SourceHandlerIr;
export type EndpointDefinition = {
    op: "source";
    method: string;
    path: string;
    readOnly?: boolean;
};
/** One tool argument. Tools accept the database field builders except userId() and .default(). */
export type ToolArgIr = {
    kind: "boolean" | "id" | "number" | "string";
    optional?: true;
    /** The table an id() argument points at. */
    table?: string;
};
/**
 * A query, mutation, or action the app page registers as a WebMCP tool. The
 * tool name is the handler name. Without `args`, the tool takes no input and
 * the handler gets no argument. With `args`, the handler gets one object.
 */
export type ToolIr = {
    args?: Record<string, ToolArgIr>;
    description: string;
    kind: "action" | "mutation" | "query";
};
/** Field/table schema as it appears inside the artifact's `server.schema`. */
export type SchemaField = {
    kind: string;
    defaultValue?: JsonValue;
} & JsonRecord;
export type SchemaTable = {
    fields?: Record<string, SchemaField>;
} & JsonRecord;
export type AppSchema = Record<string, SchemaTable>;
export type ServerSource = {
    bytes: number;
    bundle: string;
    bundleHash: string;
    entry: string;
};
/** Server access policy and the private guest-upgrade handler. */
export type ServerAuth = {
    requireSignIn: boolean;
    onGuestUpgrade?: SourceHandlerIr;
};
/**
 * The artifact's `server` block. Only `schema` is required; the collection
 * fields (`endpoints`/`helpers`/`imports`/`mutations`/`queries`) are OPTIONAL
 * because the host reads them defensively (`server.queries ?? {}`, etc.) and
 * minimal artifacts omit the empty ones. `nook build` still writes them all.
 */
export type ServerIr = {
    actions?: Record<string, SourceHandlerIr>;
    /** Optional in the type; the artifact validator requires it. */
    auth?: ServerAuth;
    endpoints?: Record<string, EndpointDefinition>;
    helpers?: JsonRecord;
    imports?: string[];
    mutations?: Record<string, MutationDefinition>;
    queries?: Record<string, QueryDefinition>;
    schema: AppSchema;
    source?: ServerSource;
    /** Handlers tagged with a `tool` option. Absent when there are none. */
    tools?: Record<string, ToolIr>;
};
export type ArtifactDatabase = {
    apiVersion: number;
    indexCodecVersion: number;
    schemaHash: string;
};
export type ArtifactClient = {
    bundleHash: string;
    bytes: number;
    entry: string;
    /** `"bundled"` when client.js installs the app's compiled CSS itself, as every `nook build` does. */
    styles?: "bundled";
};
export type ArtifactFavicon = {
    bodyBase64: string;
    bytes: number;
    contentType: "image/svg+xml" | "image/x-icon";
    hash: string;
    routePath: "/favicon.svg" | "/favicon.ico";
    sourcePath: string;
};
export type ArtifactCreatedWith = {
    compiler: string;
    nook: string;
};
export type ArtifactLimits = {
    maxRowsReturned: number;
    maxValueBytes: number;
    maxIndexKeyBytes: number;
    maxRowsRead: number;
    maxBytesRead: number;
    maxDirectGets: number;
    maxScanCalls: number;
    maxWrites: number;
};
export type ArtifactSource = {
    files: JsonValue;
    snapshotHash: string;
};
/**
 * The deploy artifact that `nook build` writes and `nook deploy` sends. The
 * server runs it from the bundled module in `server.source`, so every
 * query and mutation definition is `{ op: "source" }`.
 *
 * `name` and `createdWith` are optional, and so are `database` and `limits` in
 * the type, because the server reads them defensively; the artifact validator
 * requires a database manifest and `limits.maxIndexKeyBytes`. Every deploy also
 * needs the bundled module itself (`server.source`): the server cannot load the
 * app without it.
 */
export type AppArtifact = {
    database?: ArtifactDatabase;
    name?: string;
    client: ArtifactClient;
    createdWith?: ArtifactCreatedWith;
    favicon?: ArtifactFavicon;
    format: "nook.artifact.v2";
    limits?: Partial<ArtifactLimits>;
    server: ServerIr & {
        source: ServerSource;
    };
    source: ArtifactSource;
};
