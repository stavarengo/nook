// Data hooks built on top of the WebSocket transport.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { addQueryListener, getQueryError, getQueryValue, hasQueryValue, prefetchMutation, querySubscription, querySubscriptionTuple, removeQueryListener, request, runMutation, type QueryMetadata } from "./transport.js";
import { appendPaginationCursor, combinePaginationPages, type PaginationPage } from "./pagination.js";
type PaginationState = {
    cursors: Array<string | null>;
    error?: Error;
    pages: Map<string, PaginationPage<unknown>>;
    revision: number;
    scopeKey: string;
};
type PageCandidate = Partial<Record<keyof PaginationPage<unknown>, unknown>>;
type QuerySubscription = ReturnType<typeof querySubscription>;
type PageListener = (value: unknown, metadata?: QueryMetadata) => void;
function emptyPaginationState(scopeKey: string, revision = 0): PaginationState {
    return {
        cursors: [null],
        pages: new Map(),
        revision,
        scopeKey
    };
}
function isPageResult(value: unknown): value is PaginationPage<unknown> {
    return (Boolean(value) &&
        typeof value === "object" &&
        Array.isArray((value as PageCandidate).page) &&
        typeof (value as PageCandidate).isDone === "boolean" &&
        ((value as PageCandidate).continueCursor === null ||
            typeof (value as PageCandidate).continueCursor === "string"));
}
export type PaginatedQueryResult<T> = PaginationPage<T> & {
    loadMore(): void;
    reset(): void;
};
export function paginatedQueryScopeKey(name: string, args: Record<string, unknown>, initialNumItems: number): string {
    return paginatedQuerySubscription(name, args, null, initialNumItems).subscriptionId;
}
function paginatedQuerySubscription(name: string, args: Record<string, unknown>, cursor: string | null, numItems: number): QuerySubscription {
    // The wire array is built explicitly here (a single positional arg object with
    // the injected `pagination` field), so this must use the no-wrap TUPLE path
    // rather than the single-argument `querySubscription`, which would re-wrap.
    return querySubscriptionTuple(name, [
        {
            ...args,
            pagination: { cursor, numItems }
        }
    ]);
}
// Shared subscribe-and-track body for both query entry points. Takes a fully
// built subscription so the two public signatures (single argument vs typed
// positional tuple) differ only in how they construct the wire args; the live
// transport wiring below is identical.
//
// Loading contract, shared by every query hook: the value is `undefined` until
// the first server result is cached. There is no `[]` fallback, so a list,
// scalar, or object query all read the same way while loading.
function useQuerySubscription(subscription: QuerySubscription): unknown {
    // Use the CACHED value if present (even a legitimate `null`), otherwise
    // `undefined`. Applied at every read, including the initializer, so a new
    // subscriber to an already-cached `null` query renders the cached value, not a
    // phantom loading state.
    const readValue = () => hasQueryValue(subscription.subscriptionId) ? getQueryValue(subscription.subscriptionId) : undefined;
    const [state, setState] = useState(() => ({
        error: getQueryError(subscription.subscriptionId),
        subscriptionId: subscription.subscriptionId,
        value: readValue()
    }));
    const activeState = state.subscriptionId === subscription.subscriptionId
        ? state
        : {
            error: getQueryError(subscription.subscriptionId),
            subscriptionId: subscription.subscriptionId,
            value: readValue()
        };
    useLayoutEffect(() => {
        const error = getQueryError(subscription.subscriptionId);
        const value = readValue();
        setState((current) => current.subscriptionId === subscription.subscriptionId &&
            current.error === error &&
            Object.is(current.value, value)
            ? current
            : { error, subscriptionId: subscription.subscriptionId, value });
        const listener: PageListener = (value, metadata) => {
            setState((current) => current.subscriptionId === subscription.subscriptionId &&
                current.error === metadata?.error &&
                Object.is(current.value, value)
                ? current
                : { error: metadata?.error, subscriptionId: subscription.subscriptionId, value });
        };
        addQueryListener(subscription, listener);
        return () => {
            removeQueryListener(subscription.subscriptionId, listener);
        };
    }, [subscription.subscriptionId]);
    if (activeState.error) {
        throw activeState.error;
    }
    return activeState.value;
}
/**
 * Standalone query hook for callers that provide their own result type. A query
 * takes at most one argument value, which `querySubscription` wraps into a
 * one-element wire tuple, so `useQuery<Row[]>("list", { filter })` keeps working.
 *
 * Returns `undefined` until the first server result arrives. This is the same
 * loading contract as `createClient<typeof app>().useQuery`, which is the
 * preferred API because it infers names, arguments, and results from the
 * server definition.
 */
export function useQuery<TResult = unknown, TArgs = undefined>(name: string, args?: TArgs): TResult | undefined {
    return useQuerySubscription(querySubscription(name, args)) as TResult | undefined;
}
// Positional-tuple hook used by the typed `createClient`. The caller passes the
// full positional arg array (a query handler's args after `ctx`), which goes on
// the wire with no wrapping. Same loading contract as `useQuery`: `undefined`
// until the first server result arrives.
export function useQueryTuple<TResult = unknown>(name: string, args: unknown[]): TResult | undefined {
    return useQuerySubscription(querySubscriptionTuple(name, args)) as TResult | undefined;
}
export function usePaginatedQuery<TResult = unknown, TArgs extends Record<string, unknown> = Record<string, unknown>>(name: string, args: TArgs, { initialNumItems = 20 }: {
    initialNumItems?: number;
} = {}): PaginatedQueryResult<TResult> {
    const firstPageSubscription = paginatedQuerySubscription(name, args, null, initialNumItems);
    const scopeKey = firstPageSubscription.subscriptionId;
    const [state, setState] = useState(() => emptyPaginationState(scopeKey));
    const activeSubscriptions = useRef(new Map<string, { listener: PageListener; revision: number }>());
    const activeState = state.scopeKey === scopeKey ? state : emptyPaginationState(scopeKey);
    const subscriptions = activeState.cursors.map((cursor) => ({
        cursor,
        subscription: cursor === null
            ? firstPageSubscription
            : paginatedQuerySubscription(name, args, cursor, initialNumItems)
    }));
    const subscriptionsKey = subscriptions
        .map(({ subscription }) => subscription.subscriptionId)
        .join("|");
    useLayoutEffect(() => {
        if (state.scopeKey !== scopeKey) {
            setState(emptyPaginationState(scopeKey));
        }
    }, [scopeKey, state.scopeKey]);
    useLayoutEffect(() => {
        const desiredIds = new Set(subscriptions.map(({ subscription }) => subscription.subscriptionId));
        for (const [subscriptionId, active] of activeSubscriptions.current) {
            if (!desiredIds.has(subscriptionId)) {
                removeQueryListener(subscriptionId, active.listener);
                activeSubscriptions.current.delete(subscriptionId);
            }
        }
        for (const { cursor, subscription } of subscriptions) {
            const active = activeSubscriptions.current.get(subscription.subscriptionId);
            if (active?.revision === activeState.revision) {
                continue;
            }
            if (active) {
                removeQueryListener(subscription.subscriptionId, active.listener);
                activeSubscriptions.current.delete(subscription.subscriptionId);
            }
            const listener: PageListener = (value, metadata) => {
                setState((current) => {
                    if (current.scopeKey !== scopeKey) {
                        return current;
                    }
                    if (metadata?.authChanged || metadata?.connectionChanged) {
                        return emptyPaginationState(scopeKey, current.revision + 1);
                    }
                    // A reset can happen before the previous page listeners are removed.
                    if (current.revision !== activeState.revision) {
                        return current;
                    }
                    if (metadata?.error) {
                        return { ...current, error: metadata.error };
                    }
                    if (!isPageResult(value)) {
                        return current;
                    }
                    if (metadata?.invalidation) {
                        if (cursor !== null && current.cursors.length === 1) {
                            return current;
                        }
                        const reset = emptyPaginationState(scopeKey, cursor === null ? current.revision : current.revision + 1);
                        if (cursor === null) {
                            reset.pages.set(subscription.subscriptionId, value);
                        }
                        return reset;
                    }
                    const pages = new Map(current.pages);
                    pages.set(subscription.subscriptionId, value);
                    return { ...current, error: undefined, pages };
                });
            };
            activeSubscriptions.current.set(subscription.subscriptionId, {
                listener,
                revision: activeState.revision
            });
            addQueryListener(subscription, listener);
        }
    }, [activeState.revision, scopeKey, subscriptionsKey]);
    useLayoutEffect(() => () => {
        for (const [subscriptionId, active] of activeSubscriptions.current) {
            removeQueryListener(subscriptionId, active.listener);
        }
        activeSubscriptions.current.clear();
    }, []);
    if (activeState.error) {
        throw activeState.error;
    }
    const result = combinePaginationPages(subscriptions.map(({ subscription }) => subscription.subscriptionId), activeState.pages) as PaginationPage<TResult>;
    return {
        ...result,
        loadMore() {
            const cursors = appendPaginationCursor(activeState.cursors, result.continueCursor);
            if (cursors === activeState.cursors) {
                return;
            }
            setState((current) => current.scopeKey === scopeKey
                ? { ...current, cursors: appendPaginationCursor(current.cursors, result.continueCursor) }
                : current);
        },
        reset() {
            setState((current) => current.scopeKey === scopeKey
                ? emptyPaginationState(scopeKey, current.revision + 1)
                : current);
        }
    };
}
export function useMutation<TArgs extends unknown[] = unknown[], TResult = unknown>(name: string): (...args: TArgs) => Promise<TResult> {
    // With optimistic updates on, fetch the write program before the first call.
    useEffect(() => prefetchMutation(name), [name]);
    return useCallback((...args: TArgs) => runMutation(name, args) as Promise<TResult>, [name]);
}
export function useAction<TArgs extends unknown[] = unknown[], TResult = unknown>(name: string): (...args: TArgs) => Promise<TResult> {
    return useCallback((...args: TArgs) => request("action.run", { name, args }) as Promise<TResult>, [name]);
}
