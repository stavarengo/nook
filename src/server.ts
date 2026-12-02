import type { App, AppDefinition, DefaultSchema, ReadDatabaseForSchema, WriteDatabaseForSchema } from "./app-types.js";
import { createReadDatabaseApi, createWriteDatabaseApi, type DatabaseExecutor, type PaginationOptions, type PaginationResult, type ReadDatabase, type WriteDatabase } from "./database/query.js";
import { boolean, id, number, serializeSchema, string, table, userId, type Field, type Schema, type TableDefinition } from "./database/schema.js";
import type { AppFavicon } from "./favicon.js";
import type { Auth, GuestAuth, SignedInAuth } from "./_core/index.js";
import type { Logger } from "./runtime.js";
import { defineTool, type HandlerOptions, type ToolArgs, type ToolInput } from "./tools.js";
export { boolean, id, number, string, table, userId };
export type { Field, PaginationOptions, PaginationResult, Schema, TableDefinition };
export type { ActionArgs, ActionName, ActionResult, App, DefaultSchema, MutationArgs, MutationName, MutationResult, QueryArgs, QueryName, QueryResult, ReadDatabaseOf, SchemaOf, WriteDatabaseOf } from "./app-types.js";
export type { AppFavicon };
export type Id<TTable extends string> = string & {
    readonly __nookTable?: TTable;
};
export type AuthContext = Auth & {
    requireIdentity(): GuestAuth | SignedInAuth;
    requireSignedIn(): SignedInAuth;
};
// This binding is bundled with app code so auth guards also work in workers.
export function createAuthContext(auth: unknown): AuthContext {
    const value: Record<string, unknown> = auth && typeof auth === "object" ? auth as Record<string, unknown> : {};
    const identityId = typeof value.userId === "string" && value.userId ? value.userId : null;
    const displayName = typeof value.displayName === "string" ? value.displayName : undefined;
    const profile = {
        ...(typeof value.subject === "string" ? { subject: value.subject } : {}),
        ...(Array.isArray(value.identityAliases)
            ? { identityAliases: value.identityAliases.filter((alias: unknown): alias is string => typeof alias === "string") }
            : {}),
        ...(typeof value.email === "string" ? { email: value.email } : {}),
        ...(typeof value.emailVerified === "boolean" ? { emailVerified: value.emailVerified } : {}),
        ...(typeof value.picture === "string" ? { picture: value.picture } : {})
    };
    // Any provider but `guest`: this code ships inside deployed apps, and the
    // runtime's verifier already decided which providers it allows.
    const provider = typeof value.provider === "string" && value.provider !== "guest" ? value.provider : "";
    const signedIn = provider !== ""
        && value.isAuthenticated === true
        && (value.isGuest === undefined || value.isGuest === false)
        && (value.isSignedIn === undefined || value.isSignedIn === true);
    const guest = value.provider === "guest"
        && (value.isAuthenticated === undefined || value.isAuthenticated === false)
        && (value.isGuest === undefined || value.isGuest === true)
        && (value.isSignedIn === undefined || value.isSignedIn === false);
    const identity: Auth = identityId !== null && signedIn
        ? { ...profile, displayName: displayName ?? "User", isAuthenticated: true, isGuest: false, isSignedIn: true, provider, userId: identityId }
        : identityId !== null && guest
            ? { ...profile, displayName: displayName ?? "Guest", isAuthenticated: false, isGuest: true, isSignedIn: false, provider: "guest", userId: identityId }
            : { displayName: "Signed out", isAuthenticated: false, isGuest: false, isSignedIn: false, provider: null, userId: null };
    return {
        ...identity,
        requireIdentity() {
            if (identity.userId === null) {
                throw new Error("A guest session or sign-in is required.");
            }
            return identity;
        },
        requireSignedIn() {
            if (!identity.isSignedIn) {
                throw new Error("Sign in is required.");
            }
            return identity;
        }
    };
}
const appDefinitionKeys = new Set(["actions", "auth", "endpoints", "favicon", "mutations", "name", "queries", "schema"]);
export type LogContext = Logger;
export type DbContext = ReadDatabase;
export type MutationDbContext = WriteDatabase;
export type QueryServerContext<TDb = DbContext> = {
    auth: AuthContext;
    db: TDb;
    env: Record<string, string | undefined>;
    log: LogContext;
};
export type ServerContext<TDb = MutationDbContext> = Omit<QueryServerContext, "db"> & {
    db: TDb;
};
export type ActionServerContext<TDb = DbContext> = QueryServerContext<TDb>;
export type GuestUpgrade = {
    guestUserId: string;
    userId: string;
};
export type AppAuth<TSchema extends Schema = DefaultSchema> = {
    requireSignIn?: boolean;
    onGuestUpgrade?: (ctx: ServerContext<WriteDatabaseForSchema<TSchema>>, upgrade: GuestUpgrade) => void | Promise<void>;
};
export type SchemaQueries<TSchema extends Schema> = Record<string, (ctx: QueryServerContext<ReadDatabaseForSchema<TSchema>>, ...args: never[]) => unknown>;
export type SchemaMutations<TSchema extends Schema> = Record<string, (ctx: ServerContext<WriteDatabaseForSchema<TSchema>>, ...args: never[]) => unknown>;
export type SchemaActions<TSchema extends Schema> = Record<string, (ctx: ActionServerContext<ReadDatabaseForSchema<TSchema>>, ...args: never[]) => unknown>;
export type EndpointRoute<TReadOnly extends boolean = boolean> = {
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "HEAD" | (string & {});
    path: `/${string}`;
    readOnly?: TReadOnly;
};
export type EndpointHeaders = {
    get(name: string): string | null;
    has(name: string): boolean;
    entries(): IterableIterator<[string, string]>;
};
export type EndpointRequest = {
    method: string;
    path: string;
    url: string;
    headers: EndpointHeaders;
    query: URLSearchParams;
    text(): Promise<string>;
    json<T = unknown>(): Promise<T>;
    bytes(): Promise<Uint8Array>;
};
export type EndpointResponse = {
    body: string;
    headers: Record<string, string>;
    kind: "response";
    status: number;
};
export type EndpointResponseOptions = {
    status?: number;
    headers?: Record<string, string>;
};
export type EndpointDefinition<TResult = unknown, TReadOnly extends boolean = false> = {
    kind: "endpoint";
    method: string;
    path: string;
    readOnly?: TReadOnly;
    handler: (ctx: TReadOnly extends false ? ServerContext : QueryServerContext, req: EndpointRequest) => TResult | Promise<TResult>;
};
// `app()` is generic over the *definition* it is given. The schema is
// inferred from `definition.schema`, which is what lets `createClient<typeof
// app>()` and `ReadDatabaseOf<typeof app>` recover row and endpoint types. The
// parameter is defaulted and constrained to the loose `AppDefinition`, so
// every existing `app({...})` call site keeps compiling unchanged and the
// runtime behavior is identical: we still return the same definition object with
// the non-enumerable `__nookCreateDb` installed.
//
// `TDefinition` is not a `const` type parameter on purpose. A `const` parameter
// makes every nested field of the inferred definition `readonly`, so a caller
// that mutates the returned definition (`app.endpoints.r.method = "POST"`)
// would stop compiling. Inference does not need it: query and mutation names
// come from the handler-map keys and schema field types from the `table()` and
// `string()` builder results.
//
// `TSchema` is inferred from `definition.schema` and then used to *contextually
// type* `definition.queries` / `definition.mutations` via `SchemaQueries` /
// `SchemaMutations`. That is what makes each handler's `ctx.db` resolve to the
// schema-derived database inside the handler body, so `ctx.db.<unknownTable>`
// and unknown insert/update fields are compile errors for a schema-typed
// app. For an untyped app `TSchema` is the default (erased) schema,
// whose database carries a string index signature, so `ctx.db` stays exactly as
// permissive as before. Inference of names/args/results still flows through
// `TDefinition`.
export function app<TDefinition extends AppDefinition, TSchema extends Schema = DefaultSchema>(definition: TDefinition & {
    schema?: TSchema;
    auth?: AppAuth<TSchema>;
    actions?: SchemaActions<TSchema>;
    queries?: SchemaQueries<TSchema>;
    mutations?: SchemaMutations<TSchema>;
}): App<TDefinition> {
    if (!definition || typeof definition !== "object") {
        throw new Error('app() was called without a definition. Pass an object, for example app({ name: "My app", schema: {}, queries: {}, mutations: {} }).');
    }
    // A silently dropped key would make a security-relevant option fail open on
    // a typo, so unknown options are build errors.
    for (const key of Object.keys(definition)) {
        if (!appDefinitionKeys.has(key)) {
            throw new Error(`Unknown app() option: ${key}. Supported options: name, favicon, auth, schema, actions, queries, mutations, endpoints.`);
        }
    }
    if (definition.auth !== undefined) {
        if (!definition.auth || typeof definition.auth !== "object" || Array.isArray(definition.auth)) {
            throw new Error("app() auth must be an object.");
        }
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(definition.auth))) {
            if (key !== "requireSignIn" && key !== "onGuestUpgrade") {
                throw new Error(`Unknown app() auth option: ${key}. Supported options: requireSignIn, onGuestUpgrade.`);
            }
            if (descriptor.get || descriptor.set) {
                throw new Error(`app() auth.${key} cannot be an accessor.`);
            }
        }
        if (definition.auth.requireSignIn !== undefined && typeof definition.auth.requireSignIn !== "boolean") {
            throw new Error("app() auth.requireSignIn must be a boolean.");
        }
        if (definition.auth.onGuestUpgrade !== undefined && typeof definition.auth.onGuestUpgrade !== "function") {
            throw new Error("app() auth.onGuestUpgrade must be a function.");
        }
    }
    Object.defineProperty(definition, "__nookCreateAuth", {
        configurable: false,
        enumerable: false,
        value: createAuthContext,
        writable: false
    });
    Object.defineProperty(definition, "__nookCreateDb", {
        configurable: false,
        enumerable: false,
        value(executor: DatabaseExecutor, writable: boolean): ReadDatabase | WriteDatabase {
            const schema = serializeSchema(definition.schema);
            return writable ? createWriteDatabaseApi(schema, executor) : createReadDatabaseApi(schema, executor);
        },
        writable: false
    });
    return definition;
}
export function query<const TArgs extends ToolArgs, TResult, TDb = DbContext>(handler: (ctx: QueryServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>, options: HandlerOptions<TArgs> & {
    tool: {
        args: TArgs;
    };
}): (ctx: QueryServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>;
export function query<TResult, TDb = DbContext>(handler: (ctx: QueryServerContext<TDb>) => TResult | Promise<TResult>, options: HandlerOptions<undefined>): (ctx: QueryServerContext<TDb>) => TResult | Promise<TResult>;
export function query<TArgs extends unknown[], TResult, TDb = DbContext>(handler: (ctx: QueryServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>): (ctx: QueryServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>;
export function query(handler: (...args: never[]) => unknown, options?: unknown): unknown {
    return defineTool(handler, "query", options);
}
export function mutation<const TArgs extends ToolArgs, TResult, TDb = MutationDbContext>(handler: (ctx: ServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>, options: HandlerOptions<TArgs> & {
    tool: {
        args: TArgs;
    };
}): (ctx: ServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>;
export function mutation<TResult, TDb = MutationDbContext>(handler: (ctx: ServerContext<TDb>) => TResult | Promise<TResult>, options: HandlerOptions<undefined>): (ctx: ServerContext<TDb>) => TResult | Promise<TResult>;
export function mutation<TArgs extends unknown[], TResult, TDb = MutationDbContext>(handler: (ctx: ServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>): (ctx: ServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>;
export function mutation(handler: (...args: never[]) => unknown, options?: unknown): unknown {
    return defineTool(handler, "mutation", options);
}
export function action<const TArgs extends ToolArgs, TResult, TDb = DbContext>(handler: (ctx: ActionServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>, options: HandlerOptions<TArgs> & {
    tool: {
        args: TArgs;
    };
}): (ctx: ActionServerContext<TDb>, args: ToolInput<TArgs>) => TResult | Promise<TResult>;
export function action<TResult, TDb = DbContext>(handler: (ctx: ActionServerContext<TDb>) => TResult | Promise<TResult>, options: HandlerOptions<undefined>): (ctx: ActionServerContext<TDb>) => TResult | Promise<TResult>;
export function action<TArgs extends unknown[], TResult, TDb = DbContext>(handler: (ctx: ActionServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>): (ctx: ActionServerContext<TDb>, ...args: TArgs) => TResult | Promise<TResult>;
export function action(handler: (...args: never[]) => unknown, options?: unknown): unknown {
    return defineTool(handler, "action", options);
}
type EndpointMethodReadOnly<TMethod extends string> = string extends TMethod ? boolean : TMethod extends unknown ? Uppercase<TMethod> extends "GET" | "HEAD" ? true : false : never;
type EndpointReadOnly<TRoute extends EndpointRoute> = TRoute extends {
    readOnly: infer TReadOnly extends boolean;
} ? TReadOnly : EndpointMethodReadOnly<TRoute["method"]> | ("readOnly" extends keyof TRoute ? Exclude<TRoute["readOnly"], undefined> : never);
export function endpoint<TResult, const TRoute extends EndpointRoute>(route: TRoute, handler: (ctx: EndpointReadOnly<TRoute> extends false ? ServerContext : QueryServerContext, req: EndpointRequest) => TResult | Promise<TResult>): EndpointDefinition<TResult, EndpointReadOnly<TRoute>> {
    if (route.readOnly !== undefined && typeof route.readOnly !== "boolean") {
        throw new Error(`endpoint() got readOnly: ${JSON.stringify(route.readOnly)}. Pass true or false. GET and HEAD default to true. Other methods default to false.`);
    }
    const method = String(route?.method ?? "").toUpperCase();
    return {
        handler,
        kind: "endpoint",
        method,
        path: String(route?.path ?? ""),
        readOnly: (route.readOnly ?? (method === "GET" || method === "HEAD")) as EndpointReadOnly<TRoute>
    };
}
function response(body: string, { headers = {}, status = 200 }: EndpointResponseOptions = {}): EndpointResponse {
    return {
        body,
        headers,
        kind: "response",
        status
    };
}
export function json(value: unknown, options: EndpointResponseOptions = {}): EndpointResponse {
    return response(JSON.stringify(value ?? null), {
        ...options,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            ...(options.headers ?? {})
        }
    });
}
export function text(value: unknown, options: EndpointResponseOptions = {}): EndpointResponse {
    return response(String(value ?? ""), {
        ...options,
        headers: {
            "Content-Type": "text/plain; charset=utf-8",
            ...(options.headers ?? {})
        }
    });
}
export function empty(options: EndpointResponseOptions = {}): EndpointResponse {
    return response("", { status: 204, ...options });
}
export function redirect(url: string, options: EndpointResponseOptions = {}): EndpointResponse {
    return response("", {
        status: 302,
        ...options,
        headers: {
            Location: String(url),
            ...(options.headers ?? {})
        }
    });
}
