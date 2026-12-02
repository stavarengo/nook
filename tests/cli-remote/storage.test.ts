// `nook storage list|get|put|delete`: server targets against control API
// and app stand-ins, local targets against a dev-server stand-in on --port.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { API, APP_URL, authorization, json, requestLines, runNook, setAppBinding, workDir, writeSignInFile } from "./harness.ts";

const PUBLIC_KEY = "public/0123456789abcdef0123456789abcdef";
const PRIVATE_KEY = "private/fedcba9876543210fedcba9876543210";
const LOCAL = "http://localhost:4123";
const lookup = json({ appId: "app_1", url: APP_URL });
const listing = {
    objects: [
        { contentType: "image/png", key: PUBLIC_KEY, size: 2048, uploaderEmail: "ada@example.com" },
        { contentType: "text/plain", key: PRIVATE_KEY, size: 10, uploaderEmail: null }
    ],
    totalBytes: 2058,
    totalCount: 2,
    truncated: false
};
const failure = (run: { stderr: string }) => run.stderr.split("\n").slice(0, -1);

beforeEach(() => {
    setAppBinding("app_1");
    writeSignInFile({ [API]: "tok_dev" });
    rmSync(join(workDir, ".nook/auth.json"), { force: true });
});

test("storage list <app-id> reads the listing with the inspect credential and prints a table", async () => {
    const run = await runNook(["storage", "list", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/storage`]: json(listing)
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${API}/v1/apps/app_1`, `GET ${APP_URL}/__nook/storage`]);
    assert.equal(authorization(run.requests[0]), "Bearer tok_dev");
    assert.equal(authorization(run.requests[1]), "Bearer tok_dev");
    assert.equal(run.stdout, [
        "Key                                       Size     Type        Uploader",
        `${PUBLIC_KEY}   2.0 KiB  image/png   ada@example.com`,
        `${PRIVATE_KEY}  10 B     text/plain  -`,
        "",
        "2 files, 2.0 KiB",
        ""
    ].join("\n"));
});

test("storage list --prefix filters client-side and --json prints the filtered listing", async () => {
    const run = await runNook(["storage", "list", "app_1", "--api", API, "--prefix", "public/", "--json"], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/storage`]: json({ ...listing, truncated: true })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { objects: [listing.objects[0]], prefix: "public/", scanned: 2, totalBytes: 2048, totalCount: 1, truncated: true });

    const none = await runNook(["storage", "list", "app_1", "--api", API, "--prefix", "nope/"], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/storage`]: json({ ...listing, truncated: true })
    });
    assert.equal(none.stdout, "No files match that prefix in the newest 2 files.\nThe listing is truncated, so older files were not checked.\n");
});

test("storage list explains an empty or unavailable store", async () => {
    const routes = (body: unknown) => ({ [`GET ${API}/v1/apps/app_1`]: lookup, [`GET ${APP_URL}/__nook/storage`]: json(body) });
    const empty = await runNook(["storage", "list", "app_1", "--api", API], routes({ objects: [] }));
    assert.equal(empty.stdout, "No files stored.\n");
    const unconfigured = await runNook(["storage", "list", "app_1", "--api", API], routes({ configured: false, objects: [] }));
    assert.equal(unconfigured.stdout, "Storage is not available for this app, so it holds no files.\nRun nook inspect to check that this app is live.\n");
    const notListing = await runNook(["storage", "list", "app_1", "--api", API], routes({ files: [] }));
    assert.equal(notListing.exitCode, 1);
    assert.deepEqual(failure(notListing), ["Unable to list files for app_1: the server returned no file listing.", "Check that the target is a Nook app and not a proxy or a different server."]);
});

test("storage list without credentials reports the refusal as text or as --json on stdout", async () => {
    writeSignInFile({});
    const routes = {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/__nook/storage`]: json({ error: { code: "unauthorized", message: "Sign in first." } }, 401)
    };
    const text = await runNook(["storage", "list", "app_1", "--api", API], routes);
    assert.equal(text.exitCode, 1);
    assert.equal(authorization(text.requests[1]), null);
    assert.equal(text.stdout, "");
    assert.deepEqual(failure(text), [
        "Not authorized to list files for this app: Sign in first.",
        `File listing needs an owner's credential. Run nook auth login --api ${API}, or set NOOK_TOKEN.`
    ]);

    const asJson = await runNook(["storage", "list", "app_1", "--api", API, "--json"], routes);
    assert.equal(asJson.exitCode, 1);
    assert.equal(asJson.stderr, "");
    assert.deepEqual(JSON.parse(asJson.stdout), {
        error: "Not authorized to list files for this app: Sign in first.",
        hint: `File listing needs an owner's credential. Run nook auth login --api ${API}, or set NOOK_TOKEN.`
    });

    writeSignInFile({ [API]: "tok_bad" });
    const refused = await runNook(["storage", "list", "app_1", "--api", API], routes);
    assert.deepEqual(failure(refused), [
        "Not authorized to list files for this app: Sign in first.",
        `Run nook auth login --api ${API}.`
    ]);
});

test("storage list with no target reads the dev server without credentials", async () => {
    const run = await runNook(["storage", "list", "--port", "4123", "--json"], { [`GET ${LOCAL}/__nook/storage`]: json(listing) });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${LOCAL}/__nook/storage`]);
    assert.equal(authorization(run.requests[0]), null);
    assert.deepEqual(JSON.parse(run.stdout), listing);

    const down = await runNook(["storage", "list", "--port", "4123"], { [`GET ${LOCAL}/__nook/storage`]: () => { throw new TypeError("fetch failed"); } });
    assert.deepEqual(failure(down), [`Unable to reach the development server at ${LOCAL}.`, "Start it with nook dev, or pass an app id to use a deployed app."]);
    const html = await runNook(["storage", "list", "--port", "4123"], { [`GET ${LOCAL}/__nook/storage`]: () => new Response("<html>") });
    assert.deepEqual(failure(html), ["Unable to list files: the server did not return JSON.", "Check that the target is a Nook app and not a proxy or a different server."]);
});

test("storage get <key> <app-id> downloads from the app without sending any credential", async () => {
    const bytes = Buffer.from([0, 1, 2, 255]);
    const routes = {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/storage/${PUBLIC_KEY}`]: () => new Response(bytes, { headers: { "content-type": "image/png" } })
    };
    const raw = await runNook(["storage", "get", PUBLIC_KEY, "app_1", "--api", API], routes);
    assert.equal(raw.exitCode, 0, raw.stderr);
    assert.deepEqual(requestLines(raw.requests), [`GET ${API}/v1/apps/app_1`, `GET ${APP_URL}/storage/${PUBLIC_KEY}`]);
    assert.deepEqual(raw.requests.map(authorization), ["Bearer tok_dev", null]);
    assert.deepEqual(raw.rawStdout, bytes);
    assert.equal(raw.stdout, "");

    const out = join(workDir, "download.png");
    const saved = await runNook(["storage", "get", PUBLIC_KEY, "app_1", "--api", API, "--out", "download.png"], routes);
    assert.equal(saved.stdout, `Wrote 4 B to ${out} (image/png).\n`);
    assert.deepEqual(readFileSync(out), bytes);
    const savedJson = await runNook(["storage", "get", PUBLIC_KEY, "app_1", "--api", API, "--out", out, "--json"], routes);
    assert.deepEqual(JSON.parse(savedJson.stdout), { contentType: "image/png", key: PUBLIC_KEY, path: out, size: 4 });
});

test("storage get failures", async () => {
    const badKey = await runNook(["storage", "get", "nope"]);
    assert.equal(badKey.exitCode, 1);
    assert.deepEqual(badKey.requests, []);
    assert.deepEqual(failure(badKey), ["\"nope\" is not a storage key. Keys look like public/<32 hex characters> or private/<32 hex characters>.", "Run nook storage list to see the keys for this app."]);

    const jsonWithoutOut = await runNook(["storage", "get", PUBLIC_KEY, "--json"]);
    assert.deepEqual(JSON.parse(jsonWithoutOut.stdout), {
        error: "--json cannot be used without --out, because the file bytes would be mixed into the JSON output.",
        hint: `Run nook storage get ${PUBLIC_KEY} --out <file> --json.`
    });

    const missing = await runNook(["storage", "get", PUBLIC_KEY, "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/storage/${PUBLIC_KEY}`]: json({ error: "Not found." }, 404)
    });
    assert.deepEqual(failure(missing), [`No file at ${PUBLIC_KEY}.`, "Run nook storage list app_1 to see the keys that exist."]);

    const privateRefused = await runNook(["storage", "get", PRIVATE_KEY, "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`GET ${APP_URL}/storage/${PRIVATE_KEY}`]: () => new Response("", { status: 403 })
    });
    assert.deepEqual(failure(privateRefused), [`Unable to download ${PRIVATE_KEY}: Request failed with 403.`, "On a server, a private file downloads only for a visitor of the app, never with the CLI's credential, so open it from the app instead. Every file downloads against nook dev."]);

    const localRefused = await runNook(["storage", "get", PRIVATE_KEY, "--port", "4123"], {
        [`GET ${LOCAL}/storage/${PRIVATE_KEY}`]: json({ error: "Sign in required." }, 401)
    });
    assert.equal(localRefused.requests[0].url.href, `${LOCAL}/storage/${PRIVATE_KEY}?nook_guest=cli`);
    assert.deepEqual(failure(localRefused), [`Unable to download ${PRIVATE_KEY}: Sign in required.`, "nook dev refused the download for guest:cli. If the app sets auth.requireSignIn, private files need a signed-in app user, so open the file from the app instead."]);

    const usage = await runNook(["storage", "get"]);
    assert.equal(usage.stderr, "Expected a storage key: nook storage get <key>.\n");
});

test("storage put uploads the file bytes to the dev server as the local guest", async () => {
    writeFileSync(join(workDir, "notes.txt"), "hello\n");
    const uploaded = { contentType: "text/plain", key: PUBLIC_KEY, size: 6, url: `${LOCAL}/storage/${PUBLIC_KEY}` };
    const run = await runNook(["storage", "put", "notes.txt", "--port", "4123", "--public"], { [`POST ${LOCAL}/storage`]: json(uploaded) });
    assert.equal(run.exitCode, 0, run.stderr);
    const [upload] = run.requests;
    assert.equal(upload.url.href, `${LOCAL}/storage?public=true&nook_guest=cli`);
    assert.equal(upload.headers.get("content-type"), "text/plain");
    assert.equal(authorization(upload), null);
    assert.equal(upload.body, "hello\n");
    assert.equal(run.stdout, `Key:  ${PUBLIC_KEY}\nURL:  ${LOCAL}/storage/${PUBLIC_KEY}\nSize: 6 B (text/plain)\n`);

    // `auth as` picks the guest the dev server sees, and --content-type overrides the extension.
    await runNook(["auth", "as", "alice"]);
    const asAlice = await runNook(["storage", "put", "notes.txt", "--port", "4123", "--content-type", "text/markdown", "--json"], { [`POST ${LOCAL}/storage`]: json(uploaded) });
    assert.equal(asAlice.requests[0].url.href, `${LOCAL}/storage?nook_guest=alice`);
    assert.equal(asAlice.requests[0].headers.get("content-type"), "text/markdown");
    assert.deepEqual(JSON.parse(asAlice.stdout), uploaded);
});

test("storage put to a deployed app sends no owner credential and explains the refusal", async () => {
    writeFileSync(join(workDir, "photo.png"), "png-bytes");
    const run = await runNook(["storage", "put", "photo.png", "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`POST ${APP_URL}/storage`]: json({ error: "Sign in required." }, 401)
    });
    assert.equal(run.exitCode, 1);
    assert.deepEqual(requestLines(run.requests), [`GET ${API}/v1/apps/app_1`, `POST ${APP_URL}/storage`]);
    assert.equal(authorization(run.requests[1]), null);
    assert.equal(run.requests[1].headers.get("content-type"), "image/png");
    assert.deepEqual(failure(run), ["Unable to upload photo.png: Sign in required.", "On a server, files are uploaded by visitors of the app, never with the CLI's credential. Upload against nook dev, or upload from the app with client.storage.upload."]);
});

test("storage put leaves upload size limits to the server", async () => {
    const large = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61);
    writeFileSync(join(workDir, "large.bin"), large);
    const run = await runNook(["storage", "put", "large.bin", "--port", "4123"], {
        [`POST ${LOCAL}/storage`]: json({ error: "File exceeds server limit." }, 413)
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.requests.length, 1);
    assert.deepEqual(failure(run), ["Unable to upload large.bin: File exceeds server limit."]);
});

test("storage put refuses --key and empty files before sending anything", async () => {
    writeFileSync(join(workDir, "empty.txt"), "");
    const withKey = await runNook(["storage", "put", "empty.txt", "--key", "x"]);
    assert.deepEqual(failure(withKey), ["Storage assigns the key, so --key is not accepted.", "Pass --public to store the file at a public key. The assigned key is printed when the upload finishes."]);
    const empty = await runNook(["storage", "put", "empty.txt"]);
    assert.deepEqual(failure(empty), [`${join(workDir, "empty.txt")} is empty.`, "Storage rejects empty uploads. Pass a file with bytes in it."]);
    for (const run of [withKey, empty]) {
        assert.equal(run.exitCode, 1);
        assert.deepEqual(run.requests, []);
    }
});

test("storage delete <key> <app-id> uses the owner route with the owner token", async () => {
    const run = await runNook(["storage", "delete", PUBLIC_KEY, "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`DELETE ${API}/v1/me/apps/app_1/storage/${PUBLIC_KEY}`]: () => new Response(null, { status: 204 })
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(requestLines(run.requests), [`GET ${API}/v1/apps/app_1`, `DELETE ${API}/v1/me/apps/app_1/storage/${PUBLIC_KEY}`]);
    assert.equal(authorization(run.requests[1]), "Bearer tok_dev");
    assert.equal(run.stdout, `Deleted ${PUBLIC_KEY}.\n`);

    const asJson = await runNook(["storage", "delete", PUBLIC_KEY, "app_1", "--api", API, "--json"], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`DELETE ${API}/v1/me/apps/app_1/storage/${PUBLIC_KEY}`]: () => new Response(null, { status: 204 })
    });
    assert.deepEqual(JSON.parse(asJson.stdout), { deleted: true, appId: "app_1", key: PUBLIC_KEY });
});

test("storage delete failures", async () => {
    writeSignInFile({});
    const signedOut = await runNook(["storage", "delete", PUBLIC_KEY, "app_1", "--api", API], { [`GET ${API}/v1/apps/app_1`]: lookup });
    assert.deepEqual(requestLines(signedOut.requests), [`GET ${API}/v1/apps/app_1`]);
    assert.deepEqual(failure(signedOut), ["Deleting a file on a server needs an owner's credential.", "Run nook auth login, or set NOOK_TOKEN, then run this command again."]);

    writeSignInFile({ [API]: "tok_dev" });
    const notOwner = await runNook(["storage", "delete", PUBLIC_KEY, "app_1", "--api", API], {
        [`GET ${API}/v1/apps/app_1`]: lookup,
        [`DELETE ${API}/v1/me/apps/app_1/storage/${PUBLIC_KEY}`]: json({ error: "Not found." }, 404)
    });
    assert.deepEqual(failure(notOwner), [`Unable to delete ${PUBLIC_KEY}: Not found.`, "Only the app's owner can delete its files. Check that you are signed in as the owner."]);

    const elsewhere = "https://elsewhere.stand-in.invalid";
    const unknownUrl = await runNook(["storage", "delete", PUBLIC_KEY, elsewhere, "--api", API], { [`GET ${API}/v1/apps/app_1`]: lookup });
    assert.deepEqual(failure(unknownUrl), [`Unable to identify the app behind ${elsewhere}.`, "Pass the app id instead of the URL: nook storage delete <key> <app-id>. nook apps list shows your app ids."]);
    assert.ok(unknownUrl.requests.every((request) => request.method === "GET"));

    for (const run of [signedOut, notOwner, unknownUrl]) {
        assert.equal(run.exitCode, 1);
    }
});

test("storage delete with no target deletes through the dev server as the local guest", async () => {
    const run = await runNook(["storage", "delete", PUBLIC_KEY, "--port", "4123"], {
        [`DELETE ${LOCAL}/storage/${PUBLIC_KEY}`]: json({ error: "Only the uploader can delete this file." }, 403)
    });
    assert.equal(run.exitCode, 1);
    assert.equal(run.requests[0].url.href, `${LOCAL}/storage/${PUBLIC_KEY}?nook_guest=cli`);
    assert.deepEqual(failure(run), [
        `Unable to delete ${PUBLIC_KEY}: Only the uploader can delete this file.`,
        "nook dev only lets the uploader delete a file, and the CLI acts as guest:cli. Run nook auth as <name> to act as the uploader, or delete from the app."
    ]);

    const ok = await runNook(["storage", "delete", PUBLIC_KEY, "--port", "4123", "--json"], {
        [`DELETE ${LOCAL}/storage/${PUBLIC_KEY}`]: () => new Response(null, { status: 204 })
    });
    assert.deepEqual(JSON.parse(ok.stdout), { deleted: true, key: PUBLIC_KEY });

    const unknown = await runNook(["storage", "move"]);
    assert.equal(unknown.stderr, "Unknown storage subcommand: move. Expected list, get, put, or delete.\n");
});
