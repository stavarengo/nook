// Small browser fakes for the client runtime. A test installs them before it
// imports any dist/client module, because those modules read `window`,
// `document`, storage and `__NOOK_*` globals at import time.
import { guardedFetch } from "../helpers/guard.ts";

export class MemoryStorage implements Storage {
    #items = new Map<string, string>();
    get length(): number {
        return this.#items.size;
    }
    clear(): void {
        this.#items.clear();
    }
    getItem(key: string): string | null {
        return this.#items.get(key) ?? null;
    }
    key(index: number): string | null {
        return [...this.#items.keys()][index] ?? null;
    }
    removeItem(key: string): void {
        this.#items.delete(key);
    }
    setItem(key: string, value: string): void {
        this.#items.set(key, String(value));
    }
    [name: string]: unknown;
}

export class FakeLocation {
    #url: URL;
    assigned: string[] = [];
    replaced: string[] = [];
    reloads = 0;
    constructor(href: string) {
        this.#url = new URL(href);
    }
    get href(): string { return this.#url.href; }
    get origin(): string { return this.#url.origin; }
    get protocol(): string { return this.#url.protocol; }
    get host(): string { return this.#url.host; }
    get hostname(): string { return this.#url.hostname; }
    get pathname(): string { return this.#url.pathname; }
    get search(): string { return this.#url.search; }
    get hash(): string { return this.#url.hash; }
    /** Moves the page without recording a navigation, as `history.*State` does. */
    setUrl(href: string): void {
        this.#url = new URL(href, this.#url);
    }
    assign(href: string): void {
        this.assigned.push(String(href));
    }
    replace(href: string): void {
        this.replaced.push(String(href));
    }
    reload(): void {
        this.reloads += 1;
    }
}

export type HistoryEntry = { kind: "push" | "replace"; url: string };

export type FakeWindow = EventTarget & {
    __NOOK_AUTH__?: Record<string, unknown>;
    __NOOK_BASE_PATH__?: unknown;
    location: FakeLocation;
    history: { entries: HistoryEntry[]; pushState(state: unknown, title: string, url: string): void; replaceState(state: unknown, title: string, url: string): void };
    localStorage: MemoryStorage;
    sessionStorage: MemoryStorage;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
};

export type FakeDocument = EventTarget & {
    visibilityState: "visible" | "hidden";
    scriptSrc?: string;
    modelContext?: unknown;
    querySelector(selector: string): { src: string } | null;
};

/** A scripted WebSocket: the test opens it, feeds server frames, and reads what the client sent. */
export class FakeWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: FakeWebSocket[] = [];
    readonly url: string;
    readonly protocols: string | undefined;
    readyState = FakeWebSocket.CONNECTING;
    /** Every frame the client sent, parsed. */
    sent: Record<string, unknown>[] = [];
    closeCalls = 0;
    constructor(url: string | URL, protocols?: string) {
        super();
        this.url = String(url);
        this.protocols = protocols;
        FakeWebSocket.instances.push(this);
    }
    send(data: string): void {
        if (this.readyState !== FakeWebSocket.OPEN) throw new Error(`send() on a socket in state ${this.readyState}`);
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }
    close(): void {
        this.closeCalls += 1;
        this.readyState = FakeWebSocket.CLOSING;
    }
    // Test side.
    open(): void {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
    }
    receive(message: unknown): void {
        this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify(message) }));
    }
    serverClose(code = 1006): void {
        this.readyState = FakeWebSocket.CLOSED;
        this.dispatchEvent(Object.assign(new Event("close"), { code }));
    }
    ops(): unknown[] {
        return this.sent.map((frame) => frame.op);
    }
    static latest(): FakeWebSocket {
        const socket = FakeWebSocket.instances.at(-1);
        if (!socket) throw new Error("No WebSocket was opened.");
        return socket;
    }
}

function defineGlobal(name: string, value: unknown): void {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export type BrowserOptions = {
    url: string;
    auth?: Record<string, unknown>;
    basePath?: string;
    localStorage?: Record<string, string>;
    sessionStorage?: Record<string, string>;
    scriptSrc?: string;
    navigator?: Record<string, unknown>;
};

export type FakeBrowser = { window: FakeWindow; document: FakeDocument; location: FakeLocation };

/**
 * Installs `window`, `document`, `navigator` and `WebSocket`. Timers on
 * `window` are unref'd so a test process can exit while a 30 s reconnect
 * stability timer is still pending.
 */
export function installBrowser(options: BrowserOptions): FakeBrowser {
    const location = new FakeLocation(options.url);
    const entries: HistoryEntry[] = [];
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    for (const [key, value] of Object.entries(options.localStorage ?? {})) localStorage.setItem(key, value);
    for (const [key, value] of Object.entries(options.sessionStorage ?? {})) sessionStorage.setItem(key, value);
    const window = Object.assign(new EventTarget(), {
        __NOOK_AUTH__: options.auth,
        __NOOK_BASE_PATH__: options.basePath,
        location,
        history: {
            entries,
            pushState(_state: unknown, _title: string, url: string) {
                entries.push({ kind: "push", url });
                location.setUrl(url);
            },
            replaceState(_state: unknown, _title: string, url: string) {
                entries.push({ kind: "replace", url });
                location.setUrl(url);
            }
        },
        localStorage,
        sessionStorage,
        setTimeout: ((handler: () => void, ms?: number) => {
            const timer = globalThis.setTimeout(handler, ms);
            (timer as { unref?: () => void } | undefined)?.unref?.();
            return timer;
        }) as typeof setTimeout,
        clearTimeout: ((timer?: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(timer)) as typeof clearTimeout
    }) satisfies FakeWindow;
    const document: FakeDocument = Object.assign(new EventTarget(), {
        visibilityState: "visible" as "visible" | "hidden",
        scriptSrc: options.scriptSrc,
        querySelector(selector: string): { src: string } | null {
            return selector === 'script[src*="/client.js"]' && document.scriptSrc ? { src: document.scriptSrc } : null;
        }
    });
    defineGlobal("window", window);
    defineGlobal("document", document);
    defineGlobal("navigator", options.navigator ?? {});
    defineGlobal("WebSocket", FakeWebSocket);
    return { window, document, location };
}

export function dispatch(target: EventTarget, type: string, fields: Record<string, unknown> = {}): void {
    target.dispatchEvent(Object.assign(new Event(type), fields));
}

export type FetchCall = { method: string; url: URL; headers: Headers; body: string; init: RequestInit | undefined };
export type FetchHandler = (call: FetchCall) => Response | Promise<Response> | undefined;

/**
 * Routes fetch through `handler`, resolving relative URLs against the fake
 * page. Unhandled requests go to the guarded fetch, which refuses any
 * non-loopback host.
 */
export function installFetch(handler: FetchHandler): { calls: FetchCall[] } {
    const calls: FetchCall[] = [];
    globalThis.fetch = async (input, init) => {
        const base = (globalThis as unknown as { window?: FakeWindow }).window?.location.href;
        const url = new URL(input instanceof Request ? input.url : String(input), base);
        const request = new Request(url, init);
        const call: FetchCall = {
            method: request.method,
            url,
            headers: request.headers,
            body: request.body ? await request.text() : "",
            init
        };
        calls.push(call);
        const response = await handler(call);
        return response ?? guardedFetch(url, init);
    };
    return { calls };
}

export function json(body: unknown, init: ResponseInit = {}): Response {
    return new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json" } });
}

/** Lets pending promise callbacks and I/O callbacks run. */
export function settle(rounds = 3): Promise<void> {
    let chain = Promise.resolve();
    for (let index = 0; index < rounds; index += 1) chain = chain.then(() => new Promise((resolve) => setImmediate(resolve)));
    return chain;
}

/** Waits for work that finishes off the main thread, such as `crypto.subtle`, up to `rounds` event-loop turns. */
export async function until(condition: () => boolean, rounds = 500): Promise<void> {
    for (let index = 0; index < rounds && !condition(); index += 1) await new Promise((resolve) => setImmediate(resolve));
    if (!condition()) throw new Error(`Condition not met after ${rounds} event-loop turns.`);
}

function base64Url(value: string): string {
    return Buffer.from(value).toString("base64url");
}

/** An unsigned identity token with the claim shape the client accepts (the client never verifies signatures). */
export function identityToken(claims: Record<string, unknown>): string {
    return `${base64Url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64Url(JSON.stringify(claims))}.signature`;
}

// Not `local`, so client code that still hard-codes one provider fails these tests.
export const ACCOUNT = { provider: "example-idp", subject: "usr_aaaaaaaaaaaaaaaa", pairwiseSub: "pw-alice-123" };

/** An account token for ACCOUNT, valid for `lifetimeS` from `issuedAtMs`. */
export function accountToken({ jti = "t1", issuedAtMs = Date.now(), lifetimeS = 3600 }: { jti?: string; issuedAtMs?: number; lifetimeS?: number } = {}): string {
    const iat = Math.floor(issuedAtMs / 1000);
    return identityToken({
        identity_version: 2,
        nook_provider: ACCOUNT.provider,
        nook_sub: ACCOUNT.subject,
        pairwise_sub: ACCOUNT.pairwiseSub,
        sub: ACCOUNT.pairwiseSub,
        iat,
        exp: iat + lifetimeS,
        jti,
        sid: "sess_alice1",
        email: "alice@example.com",
        name: "Alice Doe"
    });
}

/** The signed-in auth payload a session route or the server sends for ACCOUNT. */
export const ACCOUNT_AUTH = {
    displayName: "Alice Doe",
    email: "alice@example.com",
    identityAliases: [`${ACCOUNT.provider}:${ACCOUNT.pairwiseSub}`],
    isAuthenticated: true,
    isGuest: false,
    isSignedIn: true,
    provider: ACCOUNT.provider,
    subject: `${ACCOUNT.provider}:${ACCOUNT.subject}`,
    userId: `${ACCOUNT.provider}:${ACCOUNT.subject}`
};

/** A local stand-in for the sign-in service. It says nothing about how a real one behaves. */
export const SIGN_IN = "http://127.0.0.1:5199";
export const REFRESH_TOKEN = "refresh_aaaaaaaaaaaaaaaaaaaaaaaa";

export const GUEST_AUTH = {
    displayName: "Alice",
    isAuthenticated: false,
    isGuest: true,
    isSignedIn: false,
    provider: "guest",
    userId: "guest:alice"
};
