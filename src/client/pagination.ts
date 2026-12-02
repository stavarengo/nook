export type PaginationPage<T> = {
    continueCursor: string | null;
    isDone: boolean;
    page: T[];
};
export function appendPaginationCursor(cursors: Array<string | null>, continueCursor: string | null): Array<string | null> {
    if (!continueCursor || cursors.includes(continueCursor)) {
        return cursors;
    }
    return [...cursors, continueCursor];
}
export function combinePaginationPages<T>(subscriptionIds: string[], pages: Map<string, PaginationPage<T>>): PaginationPage<T> {
    const lastPage = subscriptionIds.length > 0 ? pages.get(subscriptionIds.at(-1)!) : undefined;
    return {
        continueCursor: lastPage?.continueCursor ?? null,
        isDone: lastPage?.isDone ?? false,
        page: subscriptionIds.flatMap((subscriptionId) => pages.get(subscriptionId)?.page ?? [])
    };
}
