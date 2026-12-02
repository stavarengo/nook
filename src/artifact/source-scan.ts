import { isFieldKind, METADATA_FIELDS, validateScalar } from "../database/schema.js";
import type { JsonRecord, ServerAuth } from "../_core/index.js";
import type { SourceStoreLike } from "../source-store.js";
import { diagnostic, validateEndpointRoute, type Diagnostic } from "./diagnostics.js";
import { isPlainObject, rec } from "./json.js";
import { sha256 } from "./shared.js";
export const NOOK_CONFIG_FILE = "nook.json";
export const SERVER_ENV_FILE = ".env.nook.server";
export async function readSourceFiles(sourceStore: SourceStoreLike): Promise<{
    bytes: number;
    contents: string;
    hash: string;
    path: string;
}[]> {
    const paths = (await sourceStore.listFiles()).filter((path) => !path.startsWith("__nook/") && path !== NOOK_CONFIG_FILE && path !== SERVER_ENV_FILE);
    const files = [];
    for (const path of paths) {
        const contents = await sourceStore.readFile(path);
        const bytes = Buffer.from(sourceStore.readFileBytes ? await sourceStore.readFileBytes(path) : new TextEncoder().encode(contents));
        files.push({
            bytes: bytes.byteLength,
            contents,
            hash: sha256(bytes),
            path
        });
    }
    return files.sort((left, right) => left.path.localeCompare(right.path));
}
function executableSourceText(source: string): {
    escapedIdentifier: boolean;
    escapedModuleSpecifier: boolean;
    nodeBuiltinImport: boolean;
    source: string;
} {
    const characters = source.split("");
    const maxLookbehind = 64;
    let index = 0;
    let escapedIdentifier = false;
    let escapedModuleSpecifier = false;
    let nodeBuiltinImport = false;
    let pendingModuleSpecifier = false;
    // Position of the last executable character, tracked as the scan advances.
    // Deriving it afterwards does not work: the raw text still shows a comment's
    // closing slash, and the blanked text has lost a string's closing quote.
    let lastSignificant = -1;
    // Same, ignoring `!`. A run of them reads differently after a value than after
    // an operator, and the token before the whole run is what decides.
    let lastBeforeBangs = -1;
    const mark = (position: number): void => {
        if (source[position] !== "!") {
            lastBeforeBangs = position;
        }
        lastSignificant = position;
    };
    // JavaScript ends a line at U+2028 and U+2029 too, so a line comment or a regex
    // stops there and whatever follows runs. Treating them as ordinary characters
    // would blank executable code.
    const lineTerminator = (character: string): boolean => character === "\n" || character === "\r" || character === "\u2028" || character === "\u2029";
    const blank = () => {
        if (!lineTerminator(characters[index])) {
            characters[index] = " ";
        }
        index += 1;
    };
    const scanQuoted = (quote: string, moduleSpecifier = false): void => {
        const contentsStart = index + 1;
        let escaped = false;
        blank();
        while (index < characters.length) {
            const character = characters[index];
            if (character === "\\") {
                escaped = true;
                blank();
                if (index < characters.length)
                    blank();
                continue;
            }
            blank();
            if (character === quote) {
                if (moduleSpecifier) {
                    // The prefix test reads raw text, so `import "node\x3afs"` would slip
                    // through a decoded comparison. Real specifiers never need escapes, so
                    // reject every escaped one rather than reimplementing string decoding.
                    if (escaped) {
                        escapedModuleSpecifier = true;
                    }
                    else if (source.slice(contentsStart, index - 1).startsWith("node:")) {
                        nodeBuiltinImport = true;
                    }
                }
                return;
            }
        }
    };
    // Would a slash placed directly after the token ending at `cursor` open a regex?
    const regexFollows = (cursor: number): boolean => {
        // Nothing executable before it, so it opens a regex.
        if (cursor < 0)
            return true;
        const previous = source[cursor];
        // Keep ambiguous slashes as executable text: treating division as a regex can blank a forbidden RHS call.
        if ((previous === "+" || previous === "-") && source[cursor - 1] === previous)
            return false;
        // `=>` opens a body, so a slash after it starts a regex. A bare `>` can close
        // a TypeScript generic instantiation, where the slash is division. Reading
        // that as a regex would blank the right-hand side, hiding `Array<any> / eval(code)`.
        if (previous === ">")
            return source[cursor - 1] === "=";
        if ("([{:;,=!?&|+-*%^~<".includes(previous))
            return true;
        // Every word here is reserved in a module, so it cannot also be a variable.
        // `of` is only contextual, so `const of = 2; of / eval(code)` would let a
        // division blank the call. It is left out for that reason.
        return /\b(?:await|case|delete|in|instanceof|return|throw|typeof|void|yield)$/.test(source.slice(Math.max(0, cursor + 1 - maxLookbehind), cursor + 1));
    };
    const regexMayStart = () => {
        // Postfix `!` is a TypeScript non-null assertion, so `value!! / eval(code)`
        // divides and the call must stay visible. Prefix `!` negates, so
        // `return !!/eval/.test(v)` is a regex. TypeScript accepts a run of either,
        // so skip the whole run and let the token before it decide.
        if (source[lastSignificant] === "!")
            return regexFollows(lastBeforeBangs);
        return regexFollows(lastSignificant);
    };
    const scanRegex = () => {
        let inCharacterClass = false;
        blank();
        while (index < characters.length && !lineTerminator(characters[index])) {
            const character = characters[index];
            if (character === "\\") {
                blank();
                if (index < characters.length)
                    blank();
            }
            else if (character === "[") {
                inCharacterClass = true;
                blank();
            }
            else if (character === "]") {
                inCharacterClass = false;
                blank();
            }
            else if (character === "/" && !inCharacterClass) {
                blank();
                while (index < characters.length && /[A-Za-z]/.test(characters[index]))
                    blank();
                return;
            }
            else {
                blank();
            }
        }
    };
    const scanCode = (templateExpression = false) => {
        let braceDepth = 0;
        while (index < characters.length) {
            const character = characters[index];
            const next = characters[index + 1];
            if (templateExpression && character === "}" && braceDepth === 0) {
                blank();
                return;
            }
            // A hashbang is only a comment at the very start of a file, and no code can
            // share that line. Without this the words in it look executable.
            if (index === 0 && character === "#" && next === "!") {
                blank();
                blank();
                while (index < characters.length && !lineTerminator(characters[index]))
                    blank();
                continue;
            }
            if (character === "/" && next === "/") {
                blank();
                blank();
                while (index < characters.length && !lineTerminator(characters[index]))
                    blank();
                continue;
            }
            if (character === "/" && next === "*") {
                blank();
                blank();
                while (index < characters.length) {
                    const end = characters[index] === "*" && characters[index + 1] === "/";
                    blank();
                    if (end) {
                        blank();
                        break;
                    }
                }
                continue;
            }
            if (character === "/" && regexMayStart()) {
                pendingModuleSpecifier = false;
                scanRegex();
                mark(index - 1);
                continue;
            }
            if (character === "\"" || character === "'") {
                const moduleSpecifier = pendingModuleSpecifier;
                pendingModuleSpecifier = false;
                scanQuoted(character, moduleSpecifier);
                mark(index - 1);
                continue;
            }
            if (character === "`") {
                pendingModuleSpecifier = false;
                blank();
                while (index < characters.length) {
                    if (characters[index] === "\\") {
                        blank();
                        if (index < characters.length)
                            blank();
                    }
                    else if (characters[index] === "`") {
                        blank();
                        break;
                    }
                    else if (characters[index] === "$" && characters[index + 1] === "{") {
                        blank();
                        blank();
                        // The `{` of `${` is the token an expression-leading slash follows.
                        mark(index - 1);
                        scanCode(true);
                    }
                    else {
                        blank();
                    }
                }
                mark(index - 1);
                continue;
            }
            // Outside comments, strings, templates, and regexes a backslash can only
            // start a Unicode escape inside an identifier. An escaped spelling of
            // `eval` is still the identifier `eval`, and the checks below match
            // ASCII only, so they would miss it. Reject the spelling, do not decode it.
            if (character === "\\") {
                escapedIdentifier = true;
                mark(index);
                index += 1;
                continue;
            }
            if (/[A-Za-z_$]/.test(character)) {
                const identifierStart = index;
                index += 1;
                while (index < characters.length && /[A-Za-z0-9_$]/.test(characters[index]))
                    index += 1;
                const identifier = source.slice(identifierStart, index);
                pendingModuleSpecifier = identifier === "from" || identifier === "import";
                mark(index - 1);
                continue;
            }
            if (templateExpression && character === "{")
                braceDepth += 1;
            if (templateExpression && character === "}")
                braceDepth -= 1;
            if (!/\s/.test(character)) {
                pendingModuleSpecifier = false;
                mark(index);
            }
            index += 1;
        }
    };
    scanCode();
    return { escapedIdentifier, escapedModuleSpecifier, nodeBuiltinImport, source: characters.join("") };
}
// Static source checks for server code. `reportUnindexedCalls` adds the
// checks for `where()`, `orderBy()` and `all()`, which read whole tables and
// throw when they run. Deploys allow them; `nook dev` reports them as warnings.
// The compiler supplies its actual server inputs. Missing or empty metadata
// keeps the conservative check of every server and shared file.
export function forbiddenSourceDiagnostics(files: Array<{
    contents: string;
    path: string;
}>, { reportUnindexedCalls = false, serverInputs }: {
    reportUnindexedCalls?: boolean;
    serverInputs?: readonly string[];
} = {}): Diagnostic[] {
    const checks: Array<[RegExp, string]> = [
        [/\beval\s*\(/, "eval is not available in app server code. Write the logic out as normal code."],
        [
            /\bFunction\s*\(/,
            "Function constructors are not available in app server code. Declare the function with function or an arrow instead."
        ],
        [
            /\bimport\s*\(/,
            "Dynamic import is not available in app server code. Move the import to a static import at the top of the file."
        ],
        [
            /\bwhile\s*\(/,
            "while loops are not available in app server code. Iterate a collection with for...of, or use a for loop with a fixed bound."
        ],
        [
            /\bfor\s*\(\s*;/,
            "Unbounded for loops are not available in app server code. Give the loop a start and an end, or iterate a collection with for...of."
        ],
        [
            /\bprocess\b/,
            "process is not available in app server code. Remove the process reference. For configuration, put the value in .env.nook.server and read it with ctx.env in a handler."
        ],
        [
            /\bglobalThis\b/,
            "globalThis is not available in app server code. Keep state in the database through ctx.db instead of on a global."
        ],
        [
            /\bsetTimeout\s*\(/,
            "Timers are not available in app server code. A handler runs to completion, so do the work inline instead of scheduling it."
        ],
        [
            /\bsetInterval\s*\(/,
            "Timers are not available in app server code. A handler runs to completion, so do the work inline instead of scheduling it."
        ],
        ...(reportUnindexedCalls
            ? [
                [/\.where\s*\(/, "where() reads the whole table and throws when it runs. Declare an index and use withIndex()."],
                [/\.orderBy\s*\(/, "orderBy() sorts the whole table in memory and throws when it runs. Use index traversal with order()."],
                [/(?<!\bPromise\s*)\.\s*all\s*\(/, "all() is not part of the database API and throws when it runs. Use collect(), take(), first(), or paginate()."]
            ] satisfies Array<[RegExp, string]>
            : [])
    ];
    const diagnostics: Diagnostic[] = [];
    const serverInputPaths = serverInputs?.length ? new Set(serverInputs) : undefined;
    const serverFiles = files.filter((file) => serverInputPaths
        ? serverInputPaths.has(file.path)
        : file.path.startsWith("server/") || file.path.startsWith("shared/"));
    for (const file of serverFiles) {
        const { escapedIdentifier, escapedModuleSpecifier, nodeBuiltinImport, source } = executableSourceText(file.contents);
        for (const [pattern, message] of checks) {
            if (pattern.test(source)) {
                diagnostics.push(diagnostic(file.path, message));
            }
        }
        if (nodeBuiltinImport) {
            diagnostics.push(diagnostic(file.path, "Node built-ins are not available in app server code. Remove the node: import and use the Nook server API from nook/server."));
        }
        if (escapedModuleSpecifier) {
            diagnostics.push(diagnostic(file.path, "Import paths cannot use string escapes. Write the module name directly."));
        }
        if (escapedIdentifier) {
            diagnostics.push(diagnostic(file.path, "Identifiers cannot use Unicode escapes. Write the name directly."));
        }
    }
    return diagnostics;
}
export function serializeSchema(schema: JsonRecord): {
    diagnostics: Diagnostic[];
    schema: JsonRecord;
} {
    const cleanSchema: Record<string, JsonRecord> = {};
    const diagnostics: Diagnostic[] = [];
    for (const [tableName, tableValue] of Object.entries(schema ?? {})) {
        const table = rec(tableValue);
        if (table.kind !== "table" || !isPlainObject(table.fields ?? {})) {
            diagnostics.push(diagnostic("server/index.ts", `A schema holds only Nook table() entries. Check schema.${tableName}.`));
            continue;
        }
        const fields: Record<string, JsonRecord> = {};
        for (const [fieldName, fieldValue] of Object.entries(rec(table.fields))) {
            const field = rec(fieldValue);
            if (!field || !isFieldKind(field.kind)) {
                diagnostics.push(diagnostic("server/index.ts", `${tableName}.${fieldName} is not a Nook field. Declare it with string(), boolean(), number(), id(), or userId() from "nook/server".`));
                continue;
            }
            if (field.kind === "userId" && field.refTable !== undefined) {
                diagnostics.push(diagnostic("server/index.ts", `${tableName}.${fieldName} is a userId() field with a refTable. A userId() holds the signed-in user id, so drop the reference, or use id("<table>") to point at a row.`));
            }
            if (typeof field.defaultValue === "function") {
                diagnostics.push(diagnostic("server/index.ts", `${tableName}.${fieldName} has a function default, which a deployed schema cannot carry. Pass a literal default, or set the value in the mutation that inserts the row.`));
                continue;
            }
            // Match `serializeSchema` in database/schema.ts: a default must be a
            // value the field can store, so `number().default(NaN)` fails the build
            // instead of the first insert that relies on it.
            if (field.defaultValue !== undefined) {
                try {
                    validateScalar({ kind: field.kind }, field.defaultValue, `${tableName}.${fieldName} default`);
                }
                catch (error) {
                    diagnostics.push(diagnostic("server/index.ts", `${error instanceof Error ? error.message : "Invalid default value."} Check ${tableName}.${fieldName}.`));
                }
            }
            fields[fieldName] = {
                defaultValue: field.defaultValue,
                kind: field.kind,
                ...(field.optionalValue === true ? { optional: true } : {}),
                ...(field.refTable ? { refTable: field.refTable } : {})
            };
        }
        const indexes: Array<{
            fields: string[];
            name: string;
        }> = [];
        const rawIndexes = table.indexes;
        if (rawIndexes !== undefined && !Array.isArray(rawIndexes)) {
            diagnostics.push(diagnostic("server/index.ts", `schema.${tableName}.indexes must be an array, like indexes: [index("by_owner", ["owner"])].`));
        }
        const seenIndexes = new Set<string>();
        for (const index of Array.isArray(rawIndexes) ? rawIndexes : []) {
            if (!isPlainObject(index) ||
                typeof index.name !== "string" ||
                !Array.isArray(index.fields) ||
                index.fields.length === 0 ||
                index.fields.some((fieldName: unknown) => typeof fieldName !== "string" ||
                    (!Object.prototype.hasOwnProperty.call(fields, fieldName) && !METADATA_FIELDS.has(fieldName)))) {
                diagnostics.push(diagnostic("server/index.ts", `An index on schema.${tableName} is not usable. Each index needs a name and at least one field, and every field it lists must be declared on the table or be id, createdAt, or updatedAt, like index("by_owner", ["owner"]).`));
                continue;
            }
            if (seenIndexes.has(index.name)) {
                diagnostics.push(diagnostic("server/index.ts", `Index name ${index.name} is declared twice on ${tableName}. Rename one of them.`));
                continue;
            }
            if (new Set(index.fields).size !== index.fields.length) {
                diagnostics.push(diagnostic("server/index.ts", `Index ${tableName}.${index.name} lists the same field twice. List each field once, in the order you want to sort by.`));
                continue;
            }
            seenIndexes.add(index.name);
            indexes.push({ fields: [...index.fields], name: index.name });
        }
        cleanSchema[tableName] = { kind: "table", fields, indexes };
    }
    for (const [tableName, tableValue] of Object.entries(cleanSchema)) {
        for (const [fieldName, fieldValue] of Object.entries(rec(rec(tableValue).fields))) {
            const field = rec(fieldValue);
            if (field.kind === "id" && !cleanSchema[field.refTable as string]) {
                diagnostics.push(diagnostic("server/index.ts", `ID field ${tableName}.${fieldName} points at table ${field.refTable}, which this schema does not declare. Add that table to schema, or change the id() reference.`));
            }
        }
    }
    return { diagnostics, schema: cleanSchema };
}
export function serializeAuth(app: JsonRecord): {
    auth: ServerAuth;
    diagnostics: Diagnostic[];
} {
    const diagnostics: Diagnostic[] = [];
    const defaultAuth: ServerAuth = { requireSignIn: false };
    const authDescriptor = Object.getOwnPropertyDescriptor(app, "auth");
    if (!authDescriptor || (!authDescriptor.get && !authDescriptor.set && authDescriptor.value === undefined)) {
        return { auth: defaultAuth, diagnostics };
    }
    if (authDescriptor.get || authDescriptor.set) {
        diagnostics.push(diagnostic("app.auth", "Auth configuration cannot use accessors."));
        return { auth: defaultAuth, diagnostics };
    }
    const authValue = authDescriptor.value;
    if (!isPlainObject(authValue)) {
        diagnostics.push(diagnostic("app.auth", "Auth configuration must be an object."));
        return { auth: defaultAuth, diagnostics };
    }
    const descriptors = Object.getOwnPropertyDescriptors(authValue);
    for (const key of Reflect.ownKeys(authValue)) {
        if (key !== "requireSignIn" && key !== "onGuestUpgrade") {
            diagnostics.push(diagnostic("app.auth", `Unknown auth option: ${String(key)}.`));
        }
        else if (descriptors[key].get || descriptors[key].set) {
            diagnostics.push(diagnostic(`app.auth.${key}`, "Auth configuration cannot use accessors."));
        }
    }
    const requireSignIn = descriptors.requireSignIn?.value;
    const onGuestUpgrade = descriptors.onGuestUpgrade?.value;
    if (requireSignIn !== undefined && typeof requireSignIn !== "boolean") {
        diagnostics.push(diagnostic("app.auth.requireSignIn", "requireSignIn must be a boolean."));
    }
    if (onGuestUpgrade !== undefined && typeof onGuestUpgrade !== "function") {
        diagnostics.push(diagnostic("app.auth.onGuestUpgrade", "onGuestUpgrade must be a function."));
    }
    const auth: ServerAuth = {
        requireSignIn: requireSignIn === true,
        ...(typeof onGuestUpgrade === "function" ? { onGuestUpgrade: { op: "source" } } : {})
    };
    return { auth, diagnostics };
}
export function serializeEndpoints(endpoints: JsonRecord): {
    diagnostics: Diagnostic[];
    endpoints: JsonRecord;
} {
    const diagnostics: Diagnostic[] = [];
    const cleanEndpoints: JsonRecord = {};
    const seenRoutes = new Map<string, string>();
    for (const [name, endpointValue] of Object.entries(endpoints ?? {})) {
        const endpoint = rec(endpointValue);
        const diagnosticPath = `server.index.endpoints.${name}`;
        if (!endpointValue || endpoint.kind !== "endpoint" || typeof endpoint.handler !== "function") {
            diagnostics.push(diagnostic("server/index.ts", `Endpoint ${name} is not an endpoint. Define it with endpoint({ method: "POST", path: "/${name}" }, handler) imported from "nook/server".`));
            continue;
        }
        const method = String(endpoint.method ?? "").toUpperCase();
        const path = String(endpoint.path ?? "");
        validateEndpointRoute({ method, path }, diagnosticPath, diagnostics);
        if (endpoint.readOnly !== undefined && typeof endpoint.readOnly !== "boolean") {
            diagnostics.push(diagnostic(diagnosticPath, "Endpoint readOnly must be true or false. Drop the option to default it to false."));
        }
        const routeKey = `${method} ${path}`;
        const existing = seenRoutes.get(routeKey);
        if (existing) {
            diagnostics.push(diagnostic("server/index.ts", `Endpoints ${name} and ${existing} both serve ${routeKey}. Give one of them a different method or path.`));
            continue;
        }
        seenRoutes.set(routeKey, name);
        cleanEndpoints[name] = {
            method,
            op: "source",
            path,
            ...(typeof endpoint.readOnly === "boolean" ? { readOnly: endpoint.readOnly } : {})
        };
    }
    return { diagnostics, endpoints: cleanEndpoints };
}
