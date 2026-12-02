import { basePath } from "./internal.js";
// Reloads the page after a new deploy or dev rebuild. Pages with an open app
// WebSocket also get a `refresh` frame from the server (see transport.ts), but
// the socket only opens on the first query, mutation, action, or `useAuth()`.
// An app that uses none of them never connects, so it needs this check.
//
// When the page becomes visible or gets focus, fetch the app shell and compare
// its `client.js?v=` hash with the bundle this page runs. It holds no
// connection, runs at most once per CHECK_GAP_MS, and sends nothing while the
// tab stays hidden or idle.
const CHECK_GAP_MS = 10_000;
// The shell's script tag: `<script type="module" src="{basePath}/client.js?v={hash}">`.
// Match the tag, not the bare path: the shell escapes the app title, so only
// the real tag can contain `<script`.
const SHELL_BUNDLE_HASH = /<script type="module" src="[^"]*\/client\.js\?v=([^"&]+)"/;
// `bundleUrl` is the URL this client bundle loaded from. A bundle URL without
// a `v` hash skips the check.
export function watchForNewVersion(bundleUrl: string | undefined): void {
    const loaded = bundleUrl ? new URL(bundleUrl).searchParams.get("v") : null;
    if (!loaded || typeof window === "undefined" || typeof window.addEventListener !== "function") {
        return;
    }
    let lastCheck = Number.NEGATIVE_INFINITY;
    let checking = false;
    async function check() {
        if (checking || document.visibilityState === "hidden" || Date.now() - lastCheck < CHECK_GAP_MS) {
            return;
        }
        checking = true;
        lastCheck = Date.now();
        try {
            const response = await fetch(`${basePath()}/`, {
                cache: "no-store",
                credentials: "same-origin",
                headers: { Accept: "text/html" }
            });
            if (!response.ok) {
                return;
            }
            const current = (await response.text()).match(SHELL_BUNDLE_HASH)?.[1];
            if (current && decodeURIComponent(current) !== loaded) {
                window.location.reload();
            }
        }
        catch {
            // Offline or blocked. The next focus tries again.
        }
        finally {
            checking = false;
        }
    }
    window.addEventListener("focus", () => void check());
    document.addEventListener("visibilitychange", () => void check());
    // A page restored from the back/forward cache can be any age.
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            void check();
        }
    });
}
// Read the page's script tag, not `import.meta.url`, so the bundle still
// parses as a classic script (tests evaluate it that way).
if (typeof document !== "undefined" && typeof document.querySelector === "function") {
    watchForNewVersion(document.querySelector<HTMLScriptElement>('script[src*="/client.js"]')?.src);
}
