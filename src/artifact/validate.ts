// Artifact validation: walk an untrusted built artifact (schema, handlers,
// endpoints, server bundle) and return diagnostics.
import { stableStringify, type JsonRecord } from "../_core/index.js";
import { cliCommand } from "../command.js";
import { DATABASE_API_VERSION, INDEX_CODEC_VERSION, MAX_INDEX_KEY_BYTES, METADATA_FIELDS, isFieldKind, validateScalar } from "../database/schema.js";
import { describeValue, diagnostic, schemaNamePattern, validateEndpointRoute, type Diagnostic } from "./diagnostics.js";
import { isPlainObject, rec } from "./json.js";
import { ARTIFACT_FORMAT, DEFAULT_APP_LIMITS, byteLength, sha256 } from "./shared.js";
import { APP_FAVICON_MAX_BYTES } from "../favicon.js";
function isBase64(value: string): boolean {
    return /^[A-Za-z0-9+/]*={0,2}$/.test(value) && value.length % 4 === 0;
}
function validateArtifactFavicon(favicon: unknown, diagnostics: Diagnostic[]): void {
    if (favicon === undefined) {
        return;
    }
    if (!isPlainObject(favicon)) {
        diagnostics.push(diagnostic("artifact.favicon", "Artifact favicon must be a JSON object."));
        return;
    }
    if (favicon.contentType !== "image/svg+xml" && favicon.contentType !== "image/x-icon") {
        diagnostics.push(diagnostic("artifact.favicon.contentType", "Artifact favicon content type must be image/svg+xml or image/x-icon."));
    }
    if (favicon.routePath !== "/favicon.svg" && favicon.routePath !== "/favicon.ico") {
        diagnostics.push(diagnostic("artifact.favicon.routePath", "Artifact favicon route path must be /favicon.svg or /favicon.ico."));
    }
    if ((favicon.contentType === "image/svg+xml" && favicon.routePath !== "/favicon.svg") ||
        (favicon.contentType === "image/x-icon" && favicon.routePath !== "/favicon.ico")) {
        diagnostics.push(diagnostic("artifact.favicon.routePath", "Artifact favicon route path must match its content type."));
    }
    if (typeof favicon.sourcePath !== "string" || !favicon.sourcePath) {
        diagnostics.push(diagnostic("artifact.favicon.sourcePath", "Artifact favicon source path must be a string."));
    }
    if (typeof favicon.bodyBase64 !== "string" || !isBase64(favicon.bodyBase64)) {
        diagnostics.push(diagnostic("artifact.favicon.bodyBase64", "Artifact favicon body must be base64."));
        return;
    }
    if (favicon.bodyBase64.length > 4 * Math.ceil(APP_FAVICON_MAX_BYTES / 3)) {
        diagnostics.push(diagnostic("artifact.favicon.bytes", `Artifact favicon exceeds ${APP_FAVICON_MAX_BYTES} bytes.`));
        return;
    }
    const bytes = Buffer.from(favicon.bodyBase64, "base64");
    const declaredBytes = favicon.bytes;
    if (typeof declaredBytes !== "number" || !Number.isInteger(declaredBytes) || declaredBytes < 0 || declaredBytes !== bytes.byteLength) {
        diagnostics.push(diagnostic("artifact.favicon.bytes", "Artifact favicon byte count does not match artifact.favicon.bytes."));
    }
    if (bytes.byteLength > APP_FAVICON_MAX_BYTES) {
        diagnostics.push(diagnostic("artifact.favicon.bytes", `Artifact favicon exceeds ${APP_FAVICON_MAX_BYTES} bytes.`));
    }
    if (typeof favicon.hash !== "string" || sha256(bytes) !== favicon.hash) {
        diagnostics.push(diagnostic("artifact.favicon.hash", "Artifact favicon hash does not match artifact.favicon.hash."));
    }
}
// Read handler definitions without invoking accessors. Return true if a later
// artifact size check would invoke one of the rejected accessors.
function validateSourceHandlers(descriptor: PropertyDescriptor | undefined, kind: string, pathPrefix: string, diagnostics: Diagnostic[]): boolean {
    if (!descriptor)
        return false;
    if (descriptor.get || descriptor.set) {
        diagnostics.push(diagnostic(pathPrefix, "Handler maps cannot use accessors."));
        return true;
    }
    const handlers = descriptor.value;
    if (handlers === undefined)
        return false;
    if (!isPlainObject(handlers)) {
        diagnostics.push(diagnostic(pathPrefix, "Handlers must be a record."));
        return false;
    }
    let unsafeAccessor = false;
    for (const [name, entry] of Object.entries(Object.getOwnPropertyDescriptors(handlers))) {
        const path = `${pathPrefix}.${name}`;
        if (entry.get || entry.set) {
            unsafeAccessor = true;
            diagnostics.push(diagnostic(path, "Handler definitions cannot use accessors."));
        }
        else if (!isPlainObject(entry.value)) {
            diagnostics.push(diagnostic(path, `Invalid ${kind} definition. Expected { op: "source" }.`));
        }
        else {
            const op = Object.getOwnPropertyDescriptor(entry.value, "op");
            if (op?.get || op?.set) {
                unsafeAccessor = true;
                diagnostics.push(diagnostic(`${path}.op`, "Handler definitions cannot use accessors."));
            }
            else if (op?.value !== "source") {
                diagnostics.push(diagnostic(path, `Invalid ${kind} definition. Expected { op: "source" }.`));
            }
        }
    }
    return unsafeAccessor;
}
function validateArtifactAuth(server: JsonRecord): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(server, "auth");
    if (!descriptor || (!descriptor.get && !descriptor.set && descriptor.value === undefined)) {
        return [diagnostic("artifact.server.auth", "Artifact v2 requires an explicit auth policy with boolean requireSignIn.")];
    }
    if (descriptor.get || descriptor.set) {
        return [diagnostic("artifact.server.auth", "Auth configuration cannot use accessors.")];
    }
    if (!descriptor.enumerable) {
        return [diagnostic("artifact.server.auth", "Auth configuration must be included in JSON serialization.")];
    }
    const auth = descriptor.value;
    if (!isPlainObject(auth)) {
        return [diagnostic("artifact.server.auth", "Auth configuration must be a JSON object.")];
    }
    const properties = Object.getOwnPropertyDescriptors(auth);
    for (const key of Reflect.ownKeys(auth)) {
        if (key !== "requireSignIn" && key !== "onGuestUpgrade") {
            diagnostics.push(diagnostic("artifact.server.auth", `Unknown auth option: ${String(key)}.`));
        }
        else if (properties[key].get || properties[key].set) {
            diagnostics.push(diagnostic(`artifact.server.auth.${key}`, "Auth configuration cannot use accessors."));
        }
        else if (!properties[key].enumerable) {
            diagnostics.push(diagnostic(`artifact.server.auth.${key}`, "Auth configuration must be included in JSON serialization."));
        }
    }
    if (typeof properties.requireSignIn?.value !== "boolean") {
        diagnostics.push(diagnostic("artifact.server.auth.requireSignIn", "requireSignIn must be a boolean."));
    }
    const hook = properties.onGuestUpgrade?.value;
    if (hook !== undefined) {
        const path = "artifact.server.auth.onGuestUpgrade";
        if (!isPlainObject(hook)) {
            diagnostics.push(diagnostic(path, "onGuestUpgrade must be source-backed."));
        }
        else {
            const hookProperties = Object.getOwnPropertyDescriptors(hook);
            for (const key of Reflect.ownKeys(hook)) {
                if (key !== "op") {
                    diagnostics.push(diagnostic(path, `Unknown onGuestUpgrade option: ${String(key)}.`));
                }
                else if (hookProperties.op.get || hookProperties.op.set) {
                    diagnostics.push(diagnostic(path, "onGuestUpgrade cannot use accessors."));
                }
                else if (!hookProperties.op.enumerable) {
                    diagnostics.push(diagnostic(path, "onGuestUpgrade must be included in JSON serialization."));
                }
            }
            if (hookProperties.op?.value !== "source") {
                diagnostics.push(diagnostic(path, "onGuestUpgrade must be source-backed."));
            }
        }
    }
    return diagnostics;
}
const artifactFields = new Set(["client", "createdWith", "database", "favicon", "format", "limits", "name", "server", "source"]);

export function unknownArtifactField(artifact: object): string | undefined {
    return Object.keys(artifact).find((key) => !artifactFields.has(key));
}

export function validateArtifact(artifact: unknown, { maxArtifactBytes = DEFAULT_APP_LIMITS.artifactBytes }: {
    /** The largest serialized artifact in bytes. Defaults to DEFAULT_APP_LIMITS.artifactBytes. */
    maxArtifactBytes?: number;
} = {}): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    if (!isPlainObject(artifact)) {
        return [diagnostic("artifact", `Artifact must be a JSON object. Rebuild it with ${cliCommand} deploy.`)];
    }
    const unknown = unknownArtifactField(artifact);
    if (unknown !== undefined) {
        return [diagnostic("artifact", `Unknown artifact field: ${JSON.stringify(unknown)}.`)];
    }
    const format = artifact.format;
    if (format !== ARTIFACT_FORMAT) {
        return [
            diagnostic("artifact.format", `Artifact format is ${describeValue(format)}, but this Nook build only runs ${ARTIFACT_FORMAT}. Rebuild with ${cliCommand} deploy.`)
        ];
    }
    validateArtifactFavicon(artifact.favicon, diagnostics);
    const clientDescriptor = Object.getOwnPropertyDescriptor(artifact, "client");
    if (clientDescriptor?.get || clientDescriptor?.set) {
        return [...diagnostics, diagnostic("artifact.client", "Client definitions cannot use accessors.")];
    }
    if (clientDescriptor && !clientDescriptor.enumerable) {
        return [...diagnostics, diagnostic("artifact.client", "Client definitions must be included in JSON serialization.")];
    }
    const clientValue = clientDescriptor?.value;
    if (clientValue !== undefined && !isPlainObject(clientValue)) {
        return [...diagnostics, diagnostic("artifact.client", "Client definitions must be a JSON object.")];
    }
    const client = clientValue ?? {};
    if (Object.hasOwn(client, "toJSON")) {
        return [...diagnostics, diagnostic("artifact.client", "Client definitions cannot use custom JSON serialization.")];
    }
    const stylesDescriptor = Object.getOwnPropertyDescriptor(client, "styles");
    if (stylesDescriptor?.get || stylesDescriptor?.set) {
        return [...diagnostics, diagnostic("artifact.client.styles", "Client styles cannot use accessors.")];
    }
    if (stylesDescriptor && !stylesDescriptor.enumerable) {
        return [...diagnostics, diagnostic("artifact.client.styles", "Client styles must be included in JSON serialization.")];
    }
    const clientStyles = stylesDescriptor?.value;
    if (clientStyles !== undefined && clientStyles !== "bundled") {
        return [...diagnostics, diagnostic("artifact.client.styles", 'Client styles must be "bundled" or left out.')];
    }
    // Read the server container through its descriptor, without invoking accessors.
    const serverDescriptor = Object.getOwnPropertyDescriptor(artifact, "server");
    if (serverDescriptor?.get || serverDescriptor?.set) {
        return [diagnostic("artifact.server", "Server definitions cannot use accessors.")];
    }
    const server = rec(serverDescriptor?.value);
    const authDiagnostics = validateArtifactAuth(server);
    if (authDiagnostics.length > 0) {
        // Do not serialize malformed auth objects. A getter or toJSON method could
        // change the access policy between validation and storage.
        return [...diagnostics, ...authDiagnostics];
    }
    const schema = server.schema;
    if (!isPlainObject(schema)) {
        diagnostics.push(diagnostic("artifact.server.schema", "Artifact must include a server schema."));
    }
    else {
        for (const [tableName, table] of Object.entries(schema)) {
            const tablePath = `artifact.server.schema.${tableName}`;
            if (!schemaNamePattern.test(tableName)) {
                diagnostics.push(diagnostic(tablePath, "Table names must start with a letter and contain only letters, numbers, and underscores."));
            }
            if (!isPlainObject(table) || table.kind !== "table" || !isPlainObject(table.fields)) {
                diagnostics.push(diagnostic(tablePath, `Table ${tableName} is not a table. Declare it with table({ ...fields }) from "nook/server".`));
            }
            const fields = isPlainObject(table) && isPlainObject(table.fields) ? table.fields as Record<string, Partial<JsonRecord> | null | undefined> : {};
            for (const [fieldName, field] of Object.entries(fields)) {
                const fieldPath = `${tablePath}.${fieldName}`;
                if (!schemaNamePattern.test(fieldName) || METADATA_FIELDS.has(fieldName)) {
                    diagnostics.push(diagnostic(fieldPath, `Field name ${describeValue(fieldName)} is not usable. Start it with a letter, use only letters, numbers, and underscores, and avoid id, createdAt, and updatedAt, which Nook sets on every row.`));
                }
                if (!isFieldKind(field?.kind)) {
                    diagnostics.push(diagnostic(fieldPath, `Field kind is ${describeValue(field?.kind)}. Declare the field with string(), boolean(), number(), id(), or userId() from "nook/server".`));
                }
                if (field?.optional !== undefined && field.optional !== true) {
                    diagnostics.push(diagnostic(fieldPath, `Field optional is ${describeValue(field.optional)}. Call .optional() on the field to make it optional, or leave the flag off to make it required.`));
                }
                // A default is a stored value, so it must pass the same check as a
                // write. This also rejects empty userId defaults. `serializeSchema`
                // emits `defaultValue: undefined` for fields without one, and the
                // runtime treats that as no default, so only defined values are checked.
                if (isFieldKind(field?.kind) && field.defaultValue !== undefined) {
                    try {
                        validateScalar({ kind: field.kind }, field.defaultValue, `${tableName}.${fieldName} default`);
                    }
                    catch (error) {
                        diagnostics.push(diagnostic(fieldPath, error instanceof Error ? error.message : "Invalid default value."));
                    }
                }
                if (field?.kind === "userId") {
                    if (rec(artifact.database).apiVersion !== DATABASE_API_VERSION) {
                        diagnostics.push(diagnostic(fieldPath, `userId() fields need artifact.database.apiVersion ${DATABASE_API_VERSION}. Rebuild the artifact with ${cliCommand} deploy.`));
                    }
                    if (field.refTable !== undefined) {
                        diagnostics.push(diagnostic(fieldPath, `This userId() field carries a refTable. A userId() holds the signed-in user id, so drop the reference, or use id("<table>") to point at a row.`));
                    }
                }
                if (field?.kind === "id" &&
                    (typeof field.refTable !== "string" ||
                        !field.refTable ||
                        !Object.prototype.hasOwnProperty.call(schema, field.refTable))) {
                    diagnostics.push(diagnostic(fieldPath, "ID fields must reference an existing table."));
                }
            }
            const rawIndexes = isPlainObject(table) ? table.indexes : undefined;
            if (rawIndexes !== undefined && !Array.isArray(rawIndexes)) {
                diagnostics.push(diagnostic(`${tablePath}.indexes`, `Indexes on ${tableName} must be an array, like indexes: [index("by_owner", ["owner"])].`));
            }
            const indexes: unknown[] = Array.isArray(rawIndexes) ? rawIndexes : [];
            const seenIndexes = new Set<string>();
            for (const [index, definition] of indexes.entries()) {
                const path = `${tablePath}.indexes.${index}`;
                if (!isPlainObject(definition) ||
                    typeof definition.name !== "string" ||
                    !schemaNamePattern.test(definition.name) ||
                    definition.name === "by_creation" ||
                    !Array.isArray(definition.fields) ||
                    definition.fields.length === 0) {
                    diagnostics.push(diagnostic(path, `Index ${index} on ${tableName} is not usable. Give it a name that starts with a letter, is not by_creation, and list at least one field, like index("by_owner", ["owner"]).`));
                    continue;
                }
                if (seenIndexes.has(definition.name)) {
                    diagnostics.push(diagnostic(path, `Index name ${definition.name} is declared twice on ${tableName}. Rename one of them.`));
                }
                seenIndexes.add(definition.name);
                const seenFields = new Set<string>();
                for (const fieldName of definition.fields as unknown[]) {
                    if (typeof fieldName !== "string" ||
                        seenFields.has(fieldName) ||
                        (!Object.prototype.hasOwnProperty.call(fields, fieldName) && !METADATA_FIELDS.has(fieldName))) {
                        diagnostics.push(diagnostic(path, `Index ${definition.name} lists ${describeValue(fieldName)}, which ${tableName} does not declare, or lists it twice. Index only fields on the table, plus id, createdAt, or updatedAt.`));
                    }
                    if (typeof fieldName === "string") {
                        seenFields.add(fieldName);
                    }
                }
            }
        }
    }
    // Every artifact needs a database manifest that matches its schema.
    if (artifact.database === undefined) {
        diagnostics.push(diagnostic("artifact.database", `Artifact has no database manifest. Rebuild it with ${cliCommand} deploy.`));
    }
    else {
        let expectedSchemaHash: string | null = null;
        try {
            expectedSchemaHash = sha256(stableStringify(schema ?? {}) ?? "");
        }
        catch (error) {
            diagnostics.push(diagnostic("artifact.server.schema", error instanceof Error ? error.message : "Schema cannot be serialized."));
        }
        const database = rec(artifact.database);
        const validVersion = isPlainObject(artifact.database) &&
            database.apiVersion === DATABASE_API_VERSION &&
            database.indexCodecVersion === INDEX_CODEC_VERSION;
        if (!validVersion ||
            typeof database.schemaHash !== "string" ||
            expectedSchemaHash === null ||
            database.schemaHash !== expectedSchemaHash) {
            diagnostics.push(diagnostic("artifact.database", `artifact.database does not match the schema in this artifact. It must carry apiVersion ${DATABASE_API_VERSION}, indexCodecVersion ${INDEX_CODEC_VERSION}, and the schema hash. Rebuild it with ${cliCommand} deploy.`));
        }
    }
    if (!isPlainObject(artifact.limits) || rec(artifact.limits).maxIndexKeyBytes !== MAX_INDEX_KEY_BYTES) {
        diagnostics.push(diagnostic("artifact.limits.maxIndexKeyBytes", `artifact.limits.maxIndexKeyBytes must be ${MAX_INDEX_KEY_BYTES}. Rebuild the artifact with ${cliCommand} deploy instead of editing it by hand.`));
    }
    const unsafeHandlerAccessor = [
        validateSourceHandlers(Object.getOwnPropertyDescriptor(server, "queries"), "query", "artifact.server.queries", diagnostics),
        validateSourceHandlers(Object.getOwnPropertyDescriptor(server, "mutations"), "mutation", "artifact.server.mutations", diagnostics),
        validateSourceHandlers(Object.getOwnPropertyDescriptor(server, "actions"), "action", "artifact.server.actions", diagnostics)
    ].some(Boolean);
    const seenEndpointRoutes = new Map<string, string>();
    for (const [name, endpointValue] of Object.entries(rec(server.endpoints))) {
        const endpoint = rec(endpointValue);
        const path = `artifact.server.endpoints.${name}`;
        if (!isPlainObject(endpointValue) || endpoint.op !== "source") {
            diagnostics.push(diagnostic(path, `Endpoint ${name} is not source-backed. Rebuild the artifact with ${cliCommand} deploy.`));
            continue;
        }
        validateEndpointRoute({ method: endpoint.method, path: endpoint.path }, path, diagnostics);
        if (endpoint.readOnly !== undefined && typeof endpoint.readOnly !== "boolean") {
            diagnostics.push(diagnostic(`${path}.readOnly`, "Endpoint readOnly must be a boolean."));
        }
        const routeKey = `${endpoint.method} ${endpoint.path}`;
        const existing = seenEndpointRoutes.get(routeKey);
        if (existing) {
            diagnostics.push(diagnostic(path, `Endpoints ${name} and ${existing} both serve ${routeKey}. Give one of them a different method or path.`));
        }
        seenEndpointRoutes.set(routeKey, name);
    }
    const source = rec(server.source);
    if (!isPlainObject(server.source) ||
        typeof source.bundle !== "string" ||
        typeof source.bundleHash !== "string" ||
        !Number.isInteger(source.bytes) ||
        (source.bytes as number) <= 0) {
        diagnostics.push(diagnostic("artifact.server.source", `artifact.server.source must carry the bundled server module as bundle, bundleHash, and a positive bytes count. Rebuild with ${cliCommand} deploy.`));
    }
    else {
        const bundle = Buffer.from(source.bundle, "base64");
        if (bundle.byteLength !== source.bytes) {
            diagnostics.push(diagnostic("artifact.server.source.bytes", `The server bundle is ${bundle.byteLength} bytes, but artifact.server.source.bytes says ${String(source.bytes)}. Rebuild with ${cliCommand} deploy.`));
        }
        if (sha256(bundle) !== source.bundleHash) {
            diagnostics.push(diagnostic("artifact.server.source.bundleHash", `The server bundle hashes to ${sha256(bundle)}, but artifact.server.source.bundleHash says ${String(source.bundleHash)}. Rebuild with ${cliCommand} deploy.`));
        }
    }
    if (!unsafeHandlerAccessor) {
        try {
            const artifactBytes = byteLength(artifact);
            if (artifactBytes > maxArtifactBytes) {
                diagnostics.push(diagnostic("artifact", `Artifact is ${artifactBytes} bytes, past the ${maxArtifactBytes} byte deploy limit. Remove unused files, large strings, or inline assets from the app and deploy again.`));
            }
        }
        catch (error) {
            diagnostics.push(diagnostic("artifact", error instanceof Error
                ? error.message
                : "The artifact could not be serialized to JSON. Remove getters, class instances, and circular references from the app schema and endpoint definitions."));
        }
    }
    return diagnostics;
}
