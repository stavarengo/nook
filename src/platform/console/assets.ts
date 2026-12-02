import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Route } from "../module.js";

const TYPES: Record<string, string> = {
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    svg: "image/svg+xml",
    woff2: "font/woff2"
};

type Asset = { body: Buffer; contentType: string };

const served = new Map<string, Asset>();

/** Registers a file under a name that carries its content hash, so browsers may keep it for good. */
function add(name: string, body: Buffer): string {
    const dot = name.lastIndexOf(".");
    const hashed = `${name.slice(0, dot)}.${createHash("sha256").update(body).digest("hex").slice(0, 12)}${name.slice(dot)}`;
    served.set(hashed, { body, contentType: TYPES[name.slice(dot + 1)] });
    return hashed;
}

const read = (path: string) => readFileSync(new URL(path, import.meta.url));

const fonts = ["bricolage-grotesque.woff2", "m-plus-code.woff2"].map((name) => ({ name, hashed: add(name, read(`./assets/${name}`)) }));
const stylesheet = add("console.css", Buffer.from(fonts.reduce((css, font) => css.replace(`url(${font.name})`, `url(${font.hashed})`), read("./assets/console.css").toString("utf8"))));

export const ASSETS_PATH = "/assets";

/** Paths of the files a page links, relative to the console origin. */
export const ASSETS = {
    stylesheet: `${ASSETS_PATH}/${stylesheet}`,
    script: `${ASSETS_PATH}/${add("client.js", read("./client.js"))}`,
    icon: `${ASSETS_PATH}/${add("favicon.svg", read("./assets/favicon.svg"))}`,
    fonts: fonts.map((font) => `${ASSETS_PATH}/${font.hashed}`)
};

/** The stylesheet, script, fonts and icon. Public and the same for everyone, so they are served without a session and may be loaded from another platform origin. */
export const assetRoute: Route = {
    method: "GET",
    path: `${ASSETS_PATH}/{file}`,
    handler: ({ params }) => {
        const asset = served.get(params.file);
        if (!asset) {
            return new Response("Not found.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
        }
        return new Response(new Uint8Array(asset.body), {
            headers: {
                "content-type": asset.contentType,
                "cache-control": "public, max-age=31536000, immutable",
                "cross-origin-resource-policy": "cross-origin",
                "access-control-allow-origin": "*"
            }
        });
    }
};
