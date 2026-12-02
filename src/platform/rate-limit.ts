export type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number };

/**
 * A fixed-window counter per key, in memory. One server process means one counter.
 * It holds at most `maxKeys` windows (10,000 by default). Making room drops expired windows first and then the oldest live one, which forgets that key's count; never more work than the windows it drops.
 */
export class RateLimiter {
    // Every window has the same length and a restarted one moves to the end, so insertion order is expiry order.
    private readonly windows = new Map<string, { count: number; resetAt: number }>();
    private readonly maxKeys: number;

    constructor(private readonly options: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }) {
        this.maxKeys = options.maxKeys ?? 10_000;
    }

    take(key: string): RateLimitResult {
        const now = this.options.now?.() ?? Date.now();
        let window = this.windows.get(key);
        if (!window || window.resetAt <= now) {
            this.windows.delete(key);
            for (const [oldest, { resetAt }] of this.windows) {
                if (resetAt > now && this.windows.size < this.maxKeys) break;
                this.windows.delete(oldest);
            }
            window = { count: 0, resetAt: now + this.options.windowMs };
            this.windows.set(key, window);
        }
        window.count += 1;
        return { allowed: window.count <= this.options.limit, remaining: Math.max(0, this.options.limit - window.count), resetAt: window.resetAt };
    }

    /** Forgets a key, for example after a successful sign-in. */
    reset(key: string): void {
        this.windows.delete(key);
    }
}

/** Takes from each bucket in turn and returns the first refusal, or null. Buckets after a refusal are not touched. */
export function firstRefusal(...takes: (() => RateLimitResult)[]): RateLimitResult | null {
    for (const take of takes) {
        const result = take();
        if (!result.allowed) {
            return result;
        }
    }
    return null;
}

/** The 429 the CLI renders specially: `bucket` names the limit, `resetAt` says when to retry. */
export function rateLimitedResponse(result: RateLimitResult, bucket: string, message = "Too many attempts. Wait and try again."): Response {
    return new Response(JSON.stringify({ error: message, bucket, resetAt: new Date(result.resetAt).toISOString() }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": String(Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))) }
    });
}
