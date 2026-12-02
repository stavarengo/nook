// router: base-path aware History API routing, rendered with preact into a fake DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Fragment, h, render } from "preact";
import { act } from "preact/test-utils";
import { dispatch, installBrowser } from "./browser.ts";
import { click, installDom } from "./dom.ts";

const page = installBrowser({ url: "https://app.example/app/todos/7?tab=open#top", basePath: "/app" });
const root = installDom(page.document);
const { Link, Route, Router, Routes, navigate, useLocation, useNavigate, useParams } = await import("../../dist/client/router.js");

let navigateFromHook: unknown;
function Show() {
    const location = useLocation();
    navigateFromHook = useNavigate();
    return h("p", null, `${location.pathname}${location.search}|${JSON.stringify(useParams())}`);
}
const shown = () => root.find("main").textContent;
const history = page.window.history.entries;

act(() => {
    render(h(Router, null,
        h("nav", null,
            h(Link, { to: "/todos/9", className: "nav" }, "Nine"),
            h(Link, { to: "https://example.com/docs" }, "Docs"),
            h(Link, { to: "/files/new", target: "_blank" }, "New tab"),
            h(Link, { to: "/todos/10", onClick: (event: Event) => event.preventDefault() }, "Ten")),
        h("main", null, h(Routes, null,
            h(Route, { path: "/todos/:id", element: h(Show, null) }),
            h(Fragment, null, h(Route, { path: "/files/*", element: h(Show, null) })),
            h(Route, { path: "/", element: "home" }),
            h(Route, { path: "*", element: "not found" })))), root as unknown as Element);
});
const links = () => root.find("nav").findAll("a");

test("matches the route under the base path and exposes :params", () => {
    assert.equal(shown(), '/todos/7?tab=open|{"id":"7"}');
    assert.equal(navigateFromHook, navigate);
});

test("navigate pushes a base-path URL and renders the new route; * captures the decoded rest", () => {
    act(() => navigate("/files/a/b%20c"));
    assert.deepEqual(history.at(-1), { kind: "push", url: "/app/files/a/b%20c" });
    assert.equal(shown(), '/files/a/b%20c|{"*":"a/b c"}');
});

test("replace, relative routes, a fallback route, and no history entry for the current URL", () => {
    act(() => navigate("/", { replace: true }));
    assert.deepEqual(history.at(-1), { kind: "replace", url: "/app/" });
    assert.equal(shown(), "home");
    act(() => navigate("/todos/7"));
    act(() => navigate("8"));
    assert.deepEqual(history.at(-1), { kind: "push", url: "/app/todos/8" });
    const count = history.length;
    act(() => navigate("/todos/8"));
    assert.equal(history.length, count);
    act(() => navigate("/nope/at/all"));
    assert.equal(shown(), "not found");
});

test("navigate leaves the app for another origin with location.assign", () => {
    const count = history.length;
    navigate("https://example.com/docs?x=1");
    assert.deepEqual(page.location.assigned, ["https://example.com/docs?x=1"]);
    assert.equal(history.length, count);
});

test("Link renders the browser href and routes a plain click in place", () => {
    const [nine] = links();
    assert.equal(nine.getAttribute("href"), "/app/todos/9");
    let event: Event | undefined;
    act(() => { event = click(nine); });
    assert.equal(event?.defaultPrevented, true);
    assert.deepEqual(history.at(-1), { kind: "push", url: "/app/todos/9" });
    assert.equal(shown(), '/todos/9|{"id":"9"}');
});

test("Link leaves modified clicks, other targets, other origins and app-cancelled clicks to the browser", () => {
    const [nine, docs, newTab, ten] = links();
    const count = history.length;
    assert.equal(click(nine, { metaKey: true }).defaultPrevented, false);
    assert.equal(click(nine, { ctrlKey: true }).defaultPrevented, false);
    assert.equal(docs.getAttribute("href"), "https://example.com/docs");
    assert.equal(click(docs).defaultPrevented, false);
    assert.equal(newTab.getAttribute("target"), "_blank");
    assert.equal(click(newTab).defaultPrevented, false);
    assert.equal(click(ten).defaultPrevented, true);
    assert.equal(history.length, count);
});

test("a browser back/forward (popstate) renders the new location", () => {
    page.location.setUrl("https://app.example/app/todos/3");
    act(() => dispatch(page.window, "popstate"));
    assert.equal(shown(), '/todos/3|{"id":"3"}');
});
