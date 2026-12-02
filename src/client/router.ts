// Client-side router: navigate, Router/Routes/Route/Link, the location hooks,
// and the path-matching / base-path normalization helpers. Orthogonal to the
// transport and auth concerns.
import { createContext, h, toChildArray } from "preact";
import type { ComponentChildren, VNode } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";
import { basePath } from "./internal.js";
type RouterContextValue = {
    location: AppLocation;
    navigate: typeof navigate;
};
type RouteMatch = {
    params: Record<string, string>;
};
const RouterContext = createContext<RouterContextValue | null>(null);
const RouteContext = createContext<RouteMatch>({ params: {} });
function appPathnameFromBrowserPathname(pathname: string): string {
    const base = basePath();
    if (!base) {
        return pathname || "/";
    }
    if (pathname === base) {
        return "/";
    }
    if (pathname.startsWith(`${base}/`)) {
        return pathname.slice(base.length) || "/";
    }
    return pathname || "/";
}
function currentAppLocation(): AppLocation {
    if (typeof window === "undefined") {
        return { hash: "", href: "/", pathname: "/", search: "" };
    }
    const pathname = appPathnameFromBrowserPathname(window.location.pathname);
    const search = window.location.search;
    const hash = window.location.hash;
    return {
        hash,
        href: `${pathname}${search}${hash}`,
        pathname,
        search
    };
}
function isExternalHref(value: string): boolean {
    return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value) || value.startsWith("//");
}
function browserHrefForAppHref(appHref: string): string {
    const url = new URL(appHref, "http://nook.local/");
    const base = basePath();
    const pathname = base ? `${base}${url.pathname === "/" ? "/" : url.pathname}` : url.pathname;
    return `${pathname}${url.search}${url.hash}`;
}
function hrefForRoute(to: string, current: AppLocation = currentAppLocation()): string {
    const value = String(to ?? "");
    if (!value) {
        return browserHrefForAppHref(current.href);
    }
    if (isExternalHref(value)) {
        return value;
    }
    const resolved = new URL(value, `http://nook.local${current.href}`);
    return browserHrefForAppHref(`${resolved.pathname}${resolved.search}${resolved.hash}`);
}
function emitLocationChange() {
    window.dispatchEvent(new Event("nook:locationchange"));
}
export interface AppLocation {
    hash: string;
    href: string;
    pathname: string;
    search: string;
}
export function navigate(to: string, options: {
    replace?: boolean;
} = {}): void {
    const href = hrefForRoute(to);
    const parsed = new URL(href, window.location.href);
    if (parsed.origin !== window.location.origin) {
        window.location.assign(parsed.toString());
        return;
    }
    const next = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next === current) {
        return;
    }
    if (options.replace) {
        window.history.replaceState({}, "", next);
    }
    else {
        window.history.pushState({}, "", next);
    }
    emitLocationChange();
}
function useBrowserLocation() {
    const [location, setLocation] = useState(currentAppLocation);
    useEffect(() => {
        function updateLocation() {
            const next = currentAppLocation();
            setLocation((current) => (current.href === next.href ? current : next));
        }
        window.addEventListener("popstate", updateLocation);
        window.addEventListener("nook:locationchange", updateLocation);
        // A child layout effect can navigate before these listeners exist.
        updateLocation();
        return () => {
            window.removeEventListener("popstate", updateLocation);
            window.removeEventListener("nook:locationchange", updateLocation);
        };
    }, []);
    return location;
}
function normalizeMatchPath(path: string): string {
    const value = String(path ?? "/").trim();
    if (value === "*" || value === "/*") {
        return "*";
    }
    const withSlash = value.startsWith("/") ? value : `/${value}`;
    return withSlash.length > 1 ? withSlash.replace(/\/+$/g, "") : "/";
}
function pathSegments(path: string): string[] {
    const normalized = normalizeMatchPath(path);
    if (normalized === "*" || normalized === "/") {
        return [];
    }
    return normalized.replace(/^\/+|\/+$/g, "").split("/");
}
function decodeRouteSegment(value: string): string {
    try {
        return decodeURIComponent(value);
    }
    catch {
        return value;
    }
}
function matchRoutePath(pattern: string, pathname: string): RouteMatch | null {
    const normalizedPattern = normalizeMatchPath(pattern);
    if (normalizedPattern === "*") {
        return { params: {} };
    }
    const patternSegments = pathSegments(normalizedPattern);
    const pathnameSegments = pathSegments(pathname);
    const params: Record<string, string> = {};
    for (let index = 0; index < patternSegments.length; index += 1) {
        const patternSegment = patternSegments[index];
        const pathnameSegment = pathnameSegments[index];
        if (patternSegment === "*") {
            params["*"] = pathnameSegments.slice(index).map(decodeRouteSegment).join("/");
            return { params };
        }
        if (pathnameSegment === undefined) {
            return null;
        }
        if (patternSegment.startsWith(":")) {
            const name = patternSegment.slice(1);
            if (!name) {
                return null;
            }
            params[name] = decodeRouteSegment(pathnameSegment);
            continue;
        }
        if (patternSegment !== pathnameSegment) {
            return null;
        }
    }
    if (patternSegments.length !== pathnameSegments.length) {
        return null;
    }
    return { params };
}
function routeChildren(children: ComponentChildren): VNode<RouteProps>[] {
    const routes: VNode<RouteProps>[] = [];
    for (const child of toChildArray(children)) {
        if (!child || typeof child !== "object") {
            continue;
        }
        const vnode = child as VNode<RouteProps>;
        if (vnode.props?.path !== undefined) {
            routes.push(vnode);
            continue;
        }
        if (vnode.props?.children !== undefined) {
            routes.push(...routeChildren(vnode.props.children));
        }
    }
    return routes;
}
function shouldHandleLinkClick(event: MouseEvent, target: string | undefined): boolean {
    return (!event.defaultPrevented &&
        event.button === 0 &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (!target || target === "_self") &&
        !(event.currentTarget as Element | null)?.hasAttribute("download"));
}
export interface RouterProps {
    children?: ComponentChildren;
}
export interface RouteProps {
    path: string;
    element: ComponentChildren;
}
export interface LinkProps {
    children?: ComponentChildren;
    onClick?: (event: Event) => void;
    replace?: boolean;
    target?: string;
    to: string;
    [prop: string]: unknown;
}
export function Router({ children }: RouterProps = {}): VNode {
    const location = useBrowserLocation();
    // `h(...)` returns a `VNode<SpecificProps>`; widen to the prop-agnostic `VNode`
    // for the public signature (preact's `VNode<P>` is invariant on `P` via
    // `ComponentType<P>`, so a plain widening cast is required rather than `VNode<unknown>`).
    return h(RouterContext.Provider, { value: { location, navigate } }, children) as VNode;
}
export function Routes({ children }: RouterProps = {}): VNode | null {
    const location = useLocation();
    const routes = routeChildren(children);
    for (const route of routes) {
        const props = route.props;
        const match = matchRoutePath(props.path, location.pathname);
        if (!match) {
            continue;
        }
        return h(RouteContext.Provider, { value: match }, props.element ?? null) as VNode;
    }
    return null;
}
export function Route(_props: RouteProps): VNode | null {
    return null;
}
export function Link({ children, onClick, replace = false, target, to, ...props }: LinkProps = {} as LinkProps): VNode {
    const location = useLocation();
    const href = hrefForRoute(to, location);
    return h("a", {
        ...props,
        href,
        onClick: (event) => {
            onClick?.(event);
            if (!shouldHandleLinkClick(event, target)) {
                return;
            }
            const parsed = new URL(href, window.location.href);
            if (parsed.origin !== window.location.origin) {
                return;
            }
            event.preventDefault();
            navigate(to, { replace });
        },
        target
    }, children) as VNode;
}
export function useLocation(): AppLocation {
    const context = useContext(RouterContext);
    const fallback = useBrowserLocation();
    return context?.location ?? fallback;
}
export function useNavigate(): typeof navigate {
    const context = useContext(RouterContext);
    return context?.navigate ?? navigate;
}
export function useParams<TParams = Record<string, string | undefined>>(): TParams {
    return useContext(RouteContext).params as TParams;
}
