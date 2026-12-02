// Type-level machinery that lets an app's declared schema and endpoints flow
// into `ctx.db` row types and into a typed `createClient()`. This module is
// types-only — it emits no runtime code — and is shared by the server entry
// (which brands `app()` results) and the client entry (which reads the
// brand). Keeping it standalone avoids a server <-> client runtime import.

import type { ReadDatabaseFor, WriteDatabaseFor } from "./database/query.js";
import type { Schema } from "./database/schema.js";
export type DefaultSchema = Schema;
type AnyHandler = (ctx: never, ...args: never[]) => unknown;
export type HandlerArgs<THandler> = THandler extends (ctx: never, ...args: infer TArgs) => unknown ? TArgs : never;
export type HandlerResult<THandler> = THandler extends (...args: never[]) => infer TResult ? Awaited<TResult> : never;
export type AppDefinition = {
    name?: string;
    favicon?: string;
    auth?: {
        requireSignIn?: boolean;
        onGuestUpgrade?: AnyHandler;
    };
    schema?: Schema;
    actions?: Record<string, AnyHandler>;
    queries?: Record<string, AnyHandler>;
    mutations?: Record<string, AnyHandler>;
    endpoints?: Record<string, unknown>;
};
export type SchemaOf<TDefinition> = TDefinition extends {
    schema: infer TSchema;
} ? TSchema extends Schema ? TSchema : DefaultSchema : DefaultSchema;
export type ReadDatabaseOf<TDefinition> = ReadDatabaseFor<SchemaOf<TDefinition>>;
export type WriteDatabaseOf<TDefinition> = WriteDatabaseFor<SchemaOf<TDefinition>>;
export type ReadDatabaseForSchema<TSchema extends Schema> = ReadDatabaseFor<TSchema>;
export type WriteDatabaseForSchema<TSchema extends Schema> = WriteDatabaseFor<TSchema>;
type QueriesOf<TDefinition> = TDefinition extends {
    queries: infer TQueries;
} ? TQueries extends Record<string, AnyHandler> ? TQueries : Record<string, AnyHandler> : Record<string, never>;
type MutationsOf<TDefinition> = TDefinition extends {
    mutations: infer TMutations;
} ? TMutations extends Record<string, AnyHandler> ? TMutations : Record<string, AnyHandler> : Record<string, never>;
type ActionsOf<TDefinition> = TDefinition extends {
    actions: infer TActions;
} ? TActions extends Record<string, AnyHandler> ? TActions : Record<string, AnyHandler> : Record<string, never>;
export type QueryName<TDefinition> = keyof QueriesOf<TDefinition> & string;
export type MutationName<TDefinition> = keyof MutationsOf<TDefinition> & string;
export type ActionName<TDefinition> = keyof ActionsOf<TDefinition> & string;
export type QueryArgs<TDefinition, TName extends QueryName<TDefinition>> = HandlerArgs<QueriesOf<TDefinition>[TName]>;
export type QueryResult<TDefinition, TName extends QueryName<TDefinition>> = HandlerResult<QueriesOf<TDefinition>[TName]>;
export type MutationArgs<TDefinition, TName extends MutationName<TDefinition>> = HandlerArgs<MutationsOf<TDefinition>[TName]>;
export type MutationResult<TDefinition, TName extends MutationName<TDefinition>> = HandlerResult<MutationsOf<TDefinition>[TName]>;
export type ActionArgs<TDefinition, TName extends ActionName<TDefinition>> = HandlerArgs<ActionsOf<TDefinition>[TName]>;
export type ActionResult<TDefinition, TName extends ActionName<TDefinition>> = HandlerResult<ActionsOf<TDefinition>[TName]>;
export declare const APP_BRAND: unique symbol;
export type App<TDefinition> = TDefinition & {
    readonly [APP_BRAND]?: TDefinition;
};
export type DefinitionOf<TApp> = TApp extends {
    readonly [APP_BRAND]?: infer TDefinition;
} ? [TDefinition] extends [undefined] ? TApp : TDefinition : TApp;

