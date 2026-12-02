import type { ActionArgs, ActionName, ActionResult, DefinitionOf, MutationArgs, MutationName, MutationResult, QueryArgs, QueryName, QueryResult } from "../app-types.js";
import type { PaginationResult } from "../database/query.js";
// Typed client factory. `createClient<typeof app>()` returns the same runtime
// hooks (`useQuery`/`useMutation`/`usePaginatedQuery`) but with query/mutation
// names, arguments, and results inferred from the app's type. It is a thin,
// behavior-preserving wrapper: every call delegates straight to the underlying
// hook, so there is no new runtime transport path to keep in sync.
import { useAction as useActionBase, useMutation as useMutationBase, usePaginatedQuery as usePaginatedQueryBase, 
// The typed client forwards a query handler's full positional args, so it uses
// the no-wrap tuple hook rather than the single-argument `useQuery`.
useQueryTuple as useQueryBase, type PaginatedQueryResult } from "./hooks.js";
import { storage, type StorageClient } from "./storage.js";
import { disableOptimisticUpdates } from "./transport.js";
type PageItem<TResult> = [TResult] extends [PaginationResult<infer TItem>] ? TItem : never;
type PaginatableArgsTuple<TArgs> = TArgs extends readonly [unknown?] ? true : false;
type FirstArg<TArgs> = TArgs extends readonly [infer THead, ...unknown[]] ? THead : TArgs extends readonly [(infer THead)?] ? THead : undefined;
type PaginatableQueryName<TDefinition> = {
    [TName in QueryName<TDefinition>]: [PageItem<QueryResult<TDefinition, TName>>] extends [never] ? never : PaginatableArgsTuple<QueryArgs<TDefinition, TName>> extends true ? TName : never;
}[QueryName<TDefinition>];
type PaginatedArgs<TArgs> = [TArgs] extends [undefined] ? Record<string, unknown> : Omit<TArgs, "pagination"> & Record<string, unknown>;
type PaginatedQueryCall<TDefinition, TName extends PaginatableQueryName<TDefinition>> = [TName] extends [unknown] ? TName extends PaginatableQueryName<TDefinition> ? {
    args: PaginatedArgs<FirstArg<QueryArgs<TDefinition, TName>>>;
    name: TName;
    result: PaginatedQueryResult<JsonifyArrayItem<PageItem<QueryResult<TDefinition, TName>>>>;
} : never : never;
type Jsonify<T> = T extends {
    toJSON(): infer R;
} ? Jsonify<R> : T extends string | number | boolean | null ? T : T extends bigint ? never : T extends undefined | symbol | ((...args: never[]) => unknown) ? never : T extends readonly unknown[] ? {
    [K in keyof T]: JsonifyArrayItem<T[K]>;
} : T extends object ? JsonifyObject<T> : unknown extends T ? unknown : never;
type JsonMayOmit<T> = T extends {
    toJSON(): infer R;
} ? JsonMayOmit<R> : T extends undefined | symbol | ((...args: never[]) => unknown) ? true : false;
type JsonifyObject<T> = {
    [K in keyof T as [Jsonify<T[K]>] extends [never] ? never : true extends JsonMayOmit<T[K]> ? never : K]: Jsonify<T[K]>;
} & {
    [K in keyof T as [Jsonify<T[K]>] extends [never] ? never : true extends JsonMayOmit<T[K]> ? K : never]?: Jsonify<T[K]>;
};
type JsonifyArrayItem<T> = [Jsonify<T>] extends [never] ? null : Jsonify<T> | (true extends JsonMayOmit<T> ? null : never);
export type NookClient<TApp> = {
    useAction<TName extends ActionName<DefinitionOf<TApp>>>(name: TName): (...args: Jsonify<ActionArgs<DefinitionOf<TApp>, TName>>) => Promise<Jsonify<ActionResult<DefinitionOf<TApp>, TName>>>;
    useQuery<TName extends QueryName<DefinitionOf<TApp>>>(name: TName, ...args: Jsonify<QueryArgs<DefinitionOf<TApp>, TName>>): Jsonify<QueryResult<DefinitionOf<TApp>, TName>> | undefined;
    useMutation<TName extends MutationName<DefinitionOf<TApp>>>(name: TName): (...args: Jsonify<MutationArgs<DefinitionOf<TApp>, TName>>) => Promise<Jsonify<MutationResult<DefinitionOf<TApp>, TName>>>;
    usePaginatedQuery<TName extends PaginatableQueryName<DefinitionOf<TApp>>>(name: TName, args: Extract<PaginatedQueryCall<DefinitionOf<TApp>, TName>, {
        name: TName;
    }>["args"], options?: {
        initialNumItems?: number;
    }): Extract<PaginatedQueryCall<DefinitionOf<TApp>, TName>, {
        name: TName;
    }>["result"];
    storage: StorageClient;
};
export type CreateClientOptions = {
    /**
     * Show a mutation's writes before the server confirms them, when the host
     * supports it. This needs no app code: Nook predicts calls it can prove
     * from the mutation's code and shows the server's rows when the call ends.
     * Other calls wait for the server. Set `false` to turn predictions off for
     * the whole page. They stay off, even if another client asks for them.
     */
    optimistic?: boolean;
};
export function createClient<TApp>(options: CreateClientOptions = {}): NookClient<TApp> {
    if (options.optimistic === false)
        disableOptimisticUpdates();
    return {
        useAction(name) {
            return useActionBase(name);
        },
        useQuery(name, ...args) {
            return useQueryBase(name, args);
        },
        useMutation(name) {
            return useMutationBase(name);
        },
        usePaginatedQuery(name, args, options) {
            return usePaginatedQueryBase(name, args, options);
        },
        storage
    };
}
