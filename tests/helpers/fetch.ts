// Local stand-ins for remote services. A test installs a handler for the
// requests it expects; anything else still hits the guard and fails.
// Stand-ins model the contract the client code relies on. They are not a
// Nook server and say nothing about how one behaves.
import { guardedFetch } from "./guard.ts";

export type RecordedRequest = {
    method: string;
    url: URL;
    headers: Headers;
    body: string;
};

export type StandInHandler = (request: RecordedRequest) => Response | Promise<Response> | undefined;

export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
    return new Response(JSON.stringify(body), {
        ...init,
        headers: { "content-type": "application/json", ...(init.headers as Record<string, string> | undefined) }
    });
}

/** Routes fetch through `handler` until the returned restore is called. */
export function installStandIn(handler: StandInHandler): { requests: RecordedRequest[]; restore: () => void } {
    const requests: RecordedRequest[] = [];
    globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(String(input), init);
        const recorded: RecordedRequest = {
            method: request.method,
            url: new URL(request.url),
            headers: request.headers,
            body: request.body ? await request.text() : ""
        };
        requests.push(recorded);
        const response = await handler(recorded);
        if (response) return response;
        return guardedFetch(input, init);
    };
    return { requests, restore: () => { globalThis.fetch = guardedFetch; } };
}
