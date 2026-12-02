// Node never frees an imported module, so a redeploy of code an app already runs, such as one that only changes the
// server environment, must reuse the loaded module instead of importing another copy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Browser, adminToken, makeApp, makeTempDir, nook, send, startServer, subscribe, type Running } from "./helpers.ts";

function stampServer(label: string): string {
    return `import { app, query, string, table } from "nook/server";

const loadedAt = Math.random();

export default app({
  name: "Stamp",
  schema: { marks: table({ text: string() }) },
  queries: {
    stamp: query(async (ctx) => ({ label: ${JSON.stringify(label)}, loadedAt, secret: ctx.env.SECRET ?? null }))
  }
});
`;
}

async function payload(appDir: string): Promise<Record<string, unknown>> {
    const out = join(appDir, "artifact.json");
    const run = await nook(["build", appDir, "--out", out], { port: 0 });
    assert.equal(run.code, 0, run.stderr);
    const envelope = JSON.parse(readFileSync(out, "utf8")) as { artifact: unknown; clientBundle: string };
    return { artifact: envelope.artifact, clientBundle: envelope.clientBundle, clientVersion: "test" };
}

let server: Running | undefined;
after(async () => {
    await server?.kill("SIGKILL");
});

test("a redeploy of the same code reuses the loaded module, and new code loads fresh", { timeout: 120_000 }, async () => {
    const dataDir = join(makeTempDir("redeploy-"), "data");
    server = await startServer(dataDir);
    const token = await adminToken(dataDir, server.port);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const [first, second] = await Promise.all([payload(makeApp(stampServer("one"))), payload(makeApp(stampServer("two")))]);
    const put = async (path: string, body: Record<string, unknown>, method = "PUT") => {
        const result = await send(server!.port, "nook.example.test", path, { method, headers, body: JSON.stringify(body) });
        assert.ok(result.status === 200 || result.status === 201, result.text);
        return JSON.parse(result.text) as { appId: string; url: string };
    };
    const newAppWithDeletions = await send(server.port, "nook.example.test", "/v1/apps", {
        method: "POST", headers, body: JSON.stringify({ ...first, deleteTables: [{ table: "marks", rowCount: 1 }] })
    });
    assert.equal(newAppWithDeletions.status, 400);
    assert.equal(JSON.parse(newAppWithDeletions.text).error, "deleteTables applies only when updating an existing app.");
    const { appId, url } = await put("/v1/apps", first, "POST");
    const stamp = async () => {
        const socket = await new Browser(server!.port, url).connect();
        const value = await subscribe(socket, 1, "stamp") as { label: string; loadedAt: number; secret: string | null };
        await socket.close();
        return value;
    };
    const original = await stamp();

    await put(`/v1/apps/${appId}`, { ...first, serverEnv: { mode: "replace", values: { SECRET: "new" } } });
    const sameCode = await stamp();
    assert.equal(sameCode.secret, "new", "the new environment is in use");
    assert.equal(sameCode.loadedAt, original.loadedAt, "the module was not imported again");

    await put(`/v1/apps/${appId}`, second);
    const newCode = await stamp();
    assert.equal(newCode.label, "two");
    assert.notEqual(newCode.loadedAt, original.loadedAt);
    await server.kill();
});
