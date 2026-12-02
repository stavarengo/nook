import { html, readForm, type Markup } from "../accounts/html.js";
import { safeReturn } from "../accounts/sign-in.js";
import { readBrowserSession } from "../browser-session.js";
import { isSameOriginRequest } from "../cookies.js";
import { HttpError } from "../http.js";
import type { PlatformServices, Route, RouteContext } from "../module.js";
import type { Account, AppRecord } from "../stores.js";
import { consolePage, messagePage, plainPage, type Place } from "./shell.js";

export type Access = "owner" | "anyone";

/** A request from a signed-in person that passed the checks of its route. */
export type Signed = RouteContext & { account: Account; now: number };

/** What a handler throws to answer with a console page that says what is wrong. */
export class PageProblem extends Error {
    constructor(readonly status: number, readonly title: string, message: string) {
        super(message);
    }
}

export function redirect(location: string, headers: Record<string, string> = {}): Response {
    return new Response(null, { status: 303, headers: { location, ...headers } });
}

/** The wrappers every console route is built with, so no route can skip the session, the same-origin check or the role. */
export function createGuard(services: PlatformServices) {
    const { identity, log, config } = services;
    const server = new URL(config.origins.console).host;
    const sameHostSignIn = config.origins.signIn === config.origins.console;

    function signInAddress(returnTo: string): string | null {
        return sameHostSignIn ? `/sign-in?${new URLSearchParams({ return: returnTo })}` : null;
    }

    function splitOrigins(): Response {
        return messagePage("The console cannot sign you in", html`The console is at <strong>${config.origins.console}</strong> and the sign-in service at <strong>${config.origins.signIn}</strong>. A sign-in at one address does not count at the other, so the console needs both on one address: start the server without NOOK_SIGN_IN_URL.`, 503);
    }

    function ownerOnly(account: Account): Response {
        return page({ title: "For the owner", place: "account", account, status: 403, body: html`
<h1>This page is for the owner</h1>
<p class="quiet">You are signed in as <strong>${account.login}</strong>, a member. Members sign in to apps on this server; the owner looks after the apps, tokens and accounts.</p>
<p><a class="button" href="/account">Go to your account</a></p>` });
    }

    function page(view: { title: string; place: Place; account: Account; body: Markup; status?: number; headers?: Record<string, string> }): Response {
        return consolePage({ ...view, server });
    }

    async function answer(signed: Signed, place: Place, run: (signed: Signed) => Response | Promise<Response>): Promise<Response> {
        try {
            return await run(signed);
        }
        catch (error) {
            const problem = error instanceof PageProblem ? error
                : error instanceof HttpError ? new PageProblem(error.status, "That did not work", error.message)
                : null;
            if (!problem) {
                log.error("console request failed", { requestId: signed.requestId, path: signed.url.pathname, error });
            }
            const shown = problem ?? new PageProblem(500, "The server could not answer", `Something failed while the server put this page together. Its log has the details under request ${signed.requestId}.`);
            return page({ title: shown.title, place, account: signed.account, status: shown.status, body: html`
<h1>${shown.title}</h1>
<p class="problem" role="alert">${shown.message}</p>
<p><a class="button" href="${place === "account" ? "/account" : "/"}">Back to the console</a></p>` });
        }
    }

    /**
     * A page. Signed out, the browser is sent to sign in and back. A signed-in browser that was sent here by another site,
     * an app on a sibling subdomain included, gets a refusal with a link instead of the page: typing the address, a bookmark
     * and every link inside the console still open it.
     */
    function view(path: string, place: Place, access: Access, render: (signed: Signed) => Response | Promise<Response>): Route {
        return {
            method: "GET",
            path,
            handler: async (context) => {
                const current = readBrowserSession(identity, context.request);
                if (!current) {
                    const address = signInAddress(`${context.url.pathname}${context.url.search}`);
                    return address ? redirect(address) : splitOrigins();
                }
                const site = context.request.headers.get("sec-fetch-site");
                if (site !== "none" && !isSameOriginRequest(context.request, context.origin)) {
                    const here = safeReturn(`${context.url.pathname}${context.url.search}`, context.origin) ?? "/";
                    return plainPage("Opened from another site", html`
<h1>Opened from another site</h1>
<p>Another site sent your browser to this console page. Nook opens console pages only from the console itself, so a page elsewhere cannot steer it.</p>
<p><a class="button" href="${here}">Open the page</a></p>`, { status: 403 });
                }
                if (access === "owner" && current.account.role !== "owner") {
                    return ownerOnly(current.account);
                }
                return answer({ ...context, account: current.account, now: Date.now() }, place, render);
            }
        };
    }

    /** A form post that changes something: same origin first, then the session, then the role. */
    function action(path: string, place: Place, access: Access, run: (signed: Signed, form: URLSearchParams) => Response | Promise<Response>): Route {
        return {
            method: "POST",
            path,
            handler: async (context) => {
                if (!isSameOriginRequest(context.request, context.origin)) {
                    return messagePage("Request refused", "This form must be sent from its own page. Reload the page and try again.", 403);
                }
                const current = readBrowserSession(identity, context.request);
                if (!current) {
                    const address = signInAddress("/");
                    return address
                        ? messagePage("Signed out", html`Your sign-in ended before this was done, so nothing changed. <a href="${address}">Sign in</a> and try again.`, 401)
                        : splitOrigins();
                }
                if (access === "owner" && current.account.role !== "owner") {
                    return ownerOnly(current.account);
                }
                const form = await readForm(context.request);
                return answer({ ...context, account: current.account, now: Date.now() }, place, (signed) => run(signed, form));
            }
        };
    }

    /** The app with this id when it belongs to `account`; otherwise the same refusal as for an id that does not exist. */
    function ownedApp(account: Account, id: string): AppRecord {
        const app = services.platform.getApp(id);
        if (!app || app.ownerId !== account.id) {
            throw new PageProblem(404, "No such app", "No app with this address belongs to your account. It may have been removed, or the link is from another server.");
        }
        return app;
    }

    return { view, action, page, ownedApp };
}

export type Guard = ReturnType<typeof createGuard>;
