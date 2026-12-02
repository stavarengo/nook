import { html, type Markup } from "../accounts/html.js";
import type { Account } from "../stores.js";
import { ASSETS } from "./assets.js";

export type Place = "apps" | "access" | "people" | "account";

const PLACES: { place: Place; href: string; label: string; ownerOnly: boolean }[] = [
    { place: "apps", href: "/", label: "Apps", ownerOnly: true },
    { place: "access", href: "/access", label: "Access", ownerOnly: true },
    { place: "people", href: "/people", label: "People", ownerOnly: true },
    { place: "account", href: "/account", label: "You", ownerOnly: false }
];

/**
 * The policy of every page built here: nothing loads but this server's own stylesheet, script, fonts and icon,
 * no script or style is inline, and forms post only to this origin and `formTargets`.
 * `assetOrigin` is for a page served from another platform origin than the console's.
 * Without `script`, the page runs no script at all.
 */
function policy(assetOrigin: string, formTargets: string[], script: boolean): string {
    const assets = assetOrigin || "'self'";
    return [
        "default-src 'none'",
        `script-src ${script ? assets : "'none'"}`,
        `style-src ${assets}`,
        `font-src ${assets}`,
        `img-src ${assets}`,
        `form-action ${["'self'", ...formTargets].join(" ")}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "require-trusted-types-for 'script'"
    ].join("; ");
}

type PageOptions = { status?: number; formTargets?: string[]; headers?: Record<string, string>; assetOrigin?: string; script?: boolean };

function respond(document: Markup, options: PageOptions): Response {
    return new Response(document.value, {
        status: options.status ?? 200,
        headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": policy(options.assetOrigin ?? "", options.formTargets ?? [], options.script ?? true),
            // Under the platform's no-referrer a browser posts a page's own forms with Origin: null, which the same-origin check refuses.
            "referrer-policy": "same-origin",
            ...options.headers
        }
    });
}

function head(title: string, assetOrigin: string, script = true): Markup {
    return html`<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#171310">
<title>${title} · Nook</title>
<link rel="icon" type="image/svg+xml" href="${assetOrigin}${ASSETS.icon}">
<link rel="stylesheet" href="${assetOrigin}${ASSETS.stylesheet}">
${script ? html`<script type="module" src="${assetOrigin}${ASSETS.script}"></script>` : ""}`;
}

const wordmark = html`<a class="wordmark" href="/"><span class="niche up" aria-hidden="true"></span>nook</a>`;

/** A console page: the places a person may go, and `body` as the main content. */
export function consolePage(view: { title: string; place: Place; account: Account; server: string; body: Markup; status?: number; headers?: Record<string, string> }): Response {
    const places = PLACES.filter((entry) => !entry.ownerOnly || view.account.role === "owner");
    return respond(html`<!doctype html>
<html lang="en">
<head>
${head(view.title, "")}
</head>
<body class="console">
<a class="skip" href="#main">Skip to content</a>
<div class="rail">
<header class="masthead">
${wordmark}
<p class="server">${view.server}</p>
</header>
<nav class="places" aria-label="Console">
${places.map((entry) => html`<a href="${entry.href}"${entry.place === view.place ? html` aria-current="page"` : ""}>${entry.label}</a>`)}
</nav>
</div>
<main id="main">
${view.body}
</main>
</body>
</html>
`, view);
}

/**
 * One card in the middle of the page, for a page with no place in the console: a refusal, a sign-in form, an approval.
 * The sign-in pages use it with `script: false`, since they need no script.
 */
export function plainPage(title: string, body: Markup, options: PageOptions = {}): Response {
    return respond(html`<!doctype html>
<html lang="en">
<head>
${head(title, options.assetOrigin ?? "", options.script ?? true)}
</head>
<body class="plain">
<main>
${body}
</main>
</body>
</html>
`, options);
}

/** What a browser gets for a console address that leads nowhere. It reads no session, so it says the same to everyone. */
export function notFoundPage(): Response {
    return plainPage("Not found", html`<h1>No page here</h1>
<p>Nothing in this console has this address. It may be mistyped, or the link may be from another server.</p>
<p><a class="button" href="/">Go to the console</a></p>`, { status: 404 });
}

export function messagePage(title: string, message: string | Markup, status: number, options: PageOptions = {}): Response {
    return plainPage(title, html`<h1>${title}</h1><p>${message}</p>`, { ...options, status });
}
