// `nook check-proxy` against a local TLS server that plays a Nook server behind a proxy, over HTTP/2 and HTTP/1.1.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from "node:http2";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempRoot } from "../helpers/guard.ts";

const BIN = fileURLToPath(new URL("../../bin/nook.js", import.meta.url));
const SENT = { "content-security-policy": "default-src 'none'; sandbox", "x-frame-options": "DENY" };
let port = 0;
/** What the proxy in front does to a response, given its protocol. */
let proxy: (headers: Record<string, string | string[]>, version: string) => void = () => {};
let reachesNook = true;

const certFile = join(tempRoot, "check-proxy-cert.pem");
const keyFile = join(tempRoot, "check-proxy-key.pem");
const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyFile, "-out", certFile], { encoding: "utf8" });
assert.equal(made.status, 0, made.stderr);

const server = createSecureServer({ key: readFileSync(keyFile), cert: readFileSync(certFile), allowHTTP1: true }, (req: Http2ServerRequest, res: Http2ServerResponse) => {
    const platform = req.headers[":authority"] === `localhost:${port}` || req.headers.host === `localhost:${port}`;
    const body = JSON.stringify({ headers: SENT, ...(platform ? { appCheck: `https://127.0.0.1:${port}/__nook/proxy-check` } : {}) });
    const headers: Record<string, string | string[]> = { ...SENT, "content-type": "application/json", ...(reachesNook ? { "x-request-id": "r-1" } : {}) };
    proxy(headers, req.httpVersion);
    res.writeHead(reachesNook ? 200 : 404, headers);
    res.end(body);
});

before(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { port = (server.address() as AddressInfo).port; resolve(); })));
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function checkProxy(): Promise<{ code: number; stdout: string }> {
    return new Promise((resolve) => {
        execFile(process.execPath, [BIN, "check-proxy", "--api", `https://localhost:${port}`], { env: { ...process.env, NODE_EXTRA_CA_CERTS: certFile } }, (error, stdout) => {
            resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout });
        });
    });
}

test("passes when every header arrives as sent, on both addresses and both protocols", async () => {
    proxy = () => {};
    reachesNook = true;
    assert.deepEqual(await checkProxy(), {
        code: 0,
        stdout: [
            `ok    https://localhost:${port} over HTTP/2: 2 headers as sent`,
            `ok    https://localhost:${port} over HTTP/1.1: 2 headers as sent`,
            `ok    https://127.0.0.1:${port} over HTTP/2: 2 headers as sent`,
            `ok    https://127.0.0.1:${port} over HTTP/1.1: 2 headers as sent`,
            "Every header arrived as Nook sent it.",
            ""
        ].join("\n")
    });
});

test("fails naming each header a proxy dropped, replaced or sent twice, per protocol", async () => {
    proxy = (headers, version) => {
        if (version === "2.0") {
            delete headers["content-security-policy"];
        }
        else {
            headers["content-security-policy"] = [SENT["content-security-policy"], "default-src 'self'"];
        }
        delete headers["x-frame-options"];
    };
    reachesNook = true;
    const { code, stdout } = await checkProxy();
    assert.equal(code, 1);
    assert.deepEqual(stdout.split("\n").slice(0, 7), [
        `FAIL  https://localhost:${port} over HTTP/2`,
        `        content-security-policy: missing. Nook sent "default-src 'none'; sandbox"`,
        `        x-frame-options: missing. Nook sent "DENY"`,
        `FAIL  https://localhost:${port} over HTTP/1.1`,
        `        content-security-policy: arrived as "default-src 'none'; sandbox, default-src 'self'". Nook sent "default-src 'none'; sandbox"`,
        `        x-frame-options: missing. Nook sent "DENY"`,
        `FAIL  https://127.0.0.1:${port} over HTTP/2`
    ]);
    assert.equal(stdout.trimEnd().split("\n").at(-1), "4 of 4 checks failed. Your proxy must pass these headers through unchanged; nook docs self-hosting says why.");
});

test("fails when the address does not reach a Nook server", async () => {
    proxy = () => {};
    reachesNook = false;
    const { code, stdout } = await checkProxy();
    assert.equal(code, 1);
    assert.match(stdout, new RegExp(`^FAIL  https://localhost:${port} over HTTP/2\n        https://localhost:${port}/__nook/proxy-check answered HTTP 404 without the probe's answer`));
});
