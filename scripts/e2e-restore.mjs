import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CookieJar } from "./e2e-http.mjs";

export function checkVolumeRecovery({ operations, http, origin, deploy, work, runServer, run, fillPlaceholders }) {
    const jar = new CookieJar();
    const files = [];
    const archive = join(deploy, "nook-backup.tar");
    const bin = join(work, "bin");
    const damaged = join(work, "damaged.tar");
    const docker = run("sh", ["-c", "command -v docker"]).stdout.trim();
    const scripts = new Map(operations.flatMap(block => [...block.options].map(tag => [tag, block.script])));
    let bindings;
    let cookie;

    async function command(tag, { fail = false, fault, values = bindings } = {}) {
        const script = fillPlaceholders(scripts.get(tag), values, tag);
        const env = fault ? { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAULT: fault, REAL_DOCKER: docker, DAMAGED: damaged } : process.env;
        const { code, output } = await runServer(script, env);
        assert.equal(code === 0, !fail, `${tag}: exit ${code}\n${output}`);
        if (fault) assert.match(output, /injected interruption/);
        return output;
    }

    async function waitForProxy() {
        for (let attempt = 0; attempt < 30; attempt++) {
            if ((await http.request(`${origin}/api/status`)).status === 200) return;
            await delay(500);
        }
        throw new Error("The proxy did not route to the restored app.");
    }

    async function todos(op, name, args) {
        const socket = await http.openWebSocket(`${origin.replace("https:", "wss:")}/__nook/ws`, { headers: { Cookie: cookie, Origin: origin } });
        try {
            await socket.waitFor(frame => frame.op === "auth.result", "guest session");
            socket.send({ id: 1, op, name, args });
            const answer = await socket.waitFor(frame => frame.id === 1 && frame.op.endsWith(".result"), name);
            assert.ok(answer.ok, JSON.stringify(answer));
            return answer.data;
        }
        finally {
            await socket.close();
        }
    }

    async function upload(label) {
        await waitForProxy();
        const bytes = Buffer.concat([Buffer.from(label), Buffer.from([0, 255, 13, 10])]);
        const response = await http.request(`${origin}/storage`, { method: "POST", headers: { Cookie: cookie, Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/octet-stream" }, body: bytes });
        assert.equal(response.status, 201, response.text);
        const { key } = response.json();
        await todos("mutation.run", "addTodo", [{ text: key }]);
        files.push({ key, bytes });
    }

    async function verify(count) {
        await waitForProxy();
        const rows = await todos("query.subscribe", "todos", []);
        assert.deepEqual(rows.map(row => row.text).sort(), files.slice(0, count).map(file => file.key).sort());
        for (const { key, bytes } of files.slice(0, count)) {
            const response = await http.request(`${origin}/storage/${key}`, { headers: { Cookie: cookie, Origin: origin, "Sec-Fetch-Site": "same-origin" } });
            assert.equal(response.status, 200, response.text);
            assert.deepEqual(response.bytes, bytes);
        }
    }

    function damageArchive() {
        const unpack = join(work, "damaged");
        mkdirSync(unpack);
        run("tar", ["-xf", archive, "-C", unpack]);
        const backup = join(unpack, "nook-backup");
        const entries = JSON.parse(readFileSync(join(backup, "manifest.json"))).entries;
        writeFileSync(join(backup, entries.find(entry => entry.path.startsWith("files/objects/")).path), "damaged upload");
        run("tar", ["-cf", damaged, "-C", unpack, "nook-backup"]);
    }

    async function backups(tag) {
        await command(tag);
        await verify(1);
        for (const fault of tag === "backup-stopped" ? ["stop-fails", "export-fails", "bad-tar", "bad-checksum"] : ["export-fails", "bad-tar", "bad-checksum"]) {
            const previous = readFileSync(archive);
            const output = await command(tag, { fail: true, fault });
            if (fault === "bad-checksum") assert.match(output, /checksum/);
            assert.deepEqual(readFileSync(archive), previous, "the previous archive must survive");
            if (fault === "stop-fails") await verify(1);
            await command(tag);
            await verify(1);
        }
    }

    async function prepareAgain() {
        const repeated = await command("restore-prepare");
        assert.ok(!repeated.includes(bindings["restored-volume"]));
        assert.match(repeated, /Ready\. Restore id:/);
        const before = readdirSync(deploy).filter(name => /^\.nook-restore-.*\.json$/.test(name));
        renameSync(archive, `${archive}.good`);
        try {
            copyFileSync(damaged, archive);
            assert.match(await command("restore-prepare", { fail: true }), /checksum/);
            assert.deepEqual(readdirSync(deploy).filter(name => /^\.nook-restore-.*\.json$/.test(name)), before);
            await verify(2);
        }
        finally {
            renameSync(`${archive}.good`, archive);
        }
        const again = await command("restore-prepare");
        assert.ok(!again.includes(bindings["restored-volume"]));
        assert.match(again, /Ready\. Restore id:/);
        await command("restore-retire", { fail: true });
        await command("restore-undo");
        await verify(2);
    }

    async function switches() {
        for (const fault of ["after-stop", "before-up"]) {
            for (const [tag, count] of [["restore-use", 1], ["restore-undo", 2]]) {
                await command(tag, { fail: true, fault });
                const model = JSON.parse(run(docker, ["compose", "config", "--format", "json"], { cwd: deploy }).stdout);
                const restoredSelected = (tag === "restore-use") === (fault === "before-up");
                assert.equal(model.volumes.nook_data.name, bindings[restoredSelected ? "restored-volume" : "original-volume"]);
                assert.equal(run(docker, ["compose", "ps", "-q", "--status", "running", "nook"], { cwd: deploy }).stdout.trim(), "");
                if (fault === "before-up") assert.equal(run(docker, ["compose", "ps", "-aq", "nook"], { cwd: deploy }).stdout.trim(), "");
                await command("restore-retire", { fail: true });
                await command(tag);
                await verify(count);
            }
        }
        await command("restore-use", { fail: true, fault: "before-up" });
        await command("restore-undo");
        await verify(2);
        await command("restore-use");
        await verify(1);
        await command("restore-retire", { fail: true, values: { ...bindings, "original-volume": bindings["restored-volume"] } });
    }

    function restoreId(output) {
        const match = /^Ready\. Restore id: ([a-f0-9]{32})$/m.exec(output);
        assert.ok(match, "prepare must print a restore id");
        return match[1];
    }

    async function restoreOnFreshHost(old) {
        const compose = (...args) => run(docker, ["compose", ...args], { cwd: deploy }).stdout.trim();
        compose("down");
        await command("backup-stopped");
        await command("backup-live");
        const offline = await command("restore-prepare");
        assert.ok(offline.includes(`Original volume: ${bindings["restored-volume"]}\n`));
        assert.equal(compose("ps", "-aq", "nook"), "");
        const offlineId = restoreId(offline);
        const offlineValues = { "restore-id": offlineId, "original-volume": bindings["restored-volume"] };
        await command("restore-use", { values: offlineValues });
        const record = JSON.parse(readFileSync(join(deploy, `.nook-restore-${offlineId}.json`)));
        await command("restore-retire", { values: offlineValues, fail: true, fault: "after-hold-removal" });
        for (const tag of ["restore-undo", "restore-retire"]) {
            const refused = await command(tag, { fail: true, values: offlineValues });
            assert.ok(refused.includes(`The reference container for ${record.original.Name} was removed`));
            assert.ok(refused.includes("docker compose up -d --wait nook"));
        }
        // The helper saved its intent before the interruption. Finish the volume removal and retry with that record still on disk.
        run(docker, ["volume", "rm", record.original.Name]);
        await command("restore-retire", { values: offlineValues });
        assert.match(await command("restore-retire", { values: offlineValues }), /Already retired/);
        compose("down");

        // The original was retired. Use the base configuration, as on a host with only the archive and image.
        renameSync(join(deploy, "compose.override.yml"), join(work, "previous.override.yml"));
        assert.notEqual(run(docker, ["volume", "inspect", old], { allowFailure: true }).status, 0);
        const prepared = await command("restore-prepare");
        assert.match(prepared, /^Original volume: \(none\)$/m);
        const fresh = { ...bindings, "restore-id": restoreId(prepared) };
        await command("restore-use", { values: fresh });
        compose("up", "-d", "--wait", "traefik");
        await verify(1);
        for (const tag of ["restore-undo", "restore-retire"]) {
            assert.match(await command(tag, { values: fresh, fail: true }), /no original volume/);
        }
        assert.notEqual(run(docker, ["volume", "inspect", old], { allowFailure: true }).status, 0);
    }

    return {
        async before(block) {
            if (block.options.has("restore-prepare")) {
                const override = join(deploy, "compose.override.yml");
                const custom = JSON.stringify({ services: { nook: { labels: { site: "local" } } } });
                writeFileSync(override, custom, { flag: "wx" });
                assert.match(await command("restore-prepare", { fail: true }), /Unrecognized compose.override.yml/);
                assert.equal(readFileSync(override, "utf8"), custom);
                renameSync(override, join(work, "custom.override.yml"));
            }
            if (!block.options.has("backup-stopped")) return;
            mkdirSync(bin);
            writeFileSync(join(bin, "docker"), `#!/bin/sh
case "$FAULT:$1:$2" in
  stop-fails:compose:stop|export-fails:compose:run) echo 'injected interruption' >&2; exit 29 ;;
  bad-checksum:compose:run) echo 'injected interruption' >&2; cat "$DAMAGED"; exit $? ;;
  bad-tar:compose:run) echo 'injected interruption' >&2; echo 'incomplete archive'; exit 0 ;;
  after-stop:compose:stop) "$REAL_DOCKER" "$@" || exit $?; echo 'injected interruption' >&2; kill -KILL "$PPID"; exit 1 ;;
  after-hold-removal:container:rm) "$REAL_DOCKER" "$@" || exit $?; echo 'injected interruption' >&2; kill -KILL "$PPID"; exit 1 ;;
  before-up:compose:up) "$REAL_DOCKER" compose rm -f nook || exit $?; echo 'injected interruption' >&2; kill -KILL "$PPID"; exit 1 ;;
esac
exec "$REAL_DOCKER" "$@"
`, { mode: 0o700 });
            const session = await http.request(`${origin}/__nook/auth/session`, { method: "POST", headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" } });
            assert.equal(session.status, 200, session.text);
            jar.storeFrom(origin, session.setCookies);
            cookie = jar.headerFor(origin);
            await upload("in backup");
        },
        async after(block, values) {
            bindings = values;
            if (block.options.has("backup-stopped")) {
                damageArchive();
                await backups("backup-stopped");
            }
            if (block.options.has("backup-live")) {
                await backups("backup-live");
                await upload("only on the original");
                const model = JSON.parse(run(docker, ["compose", "config", "--format", "json"], { cwd: deploy }).stdout);
                const missing = { "restore-id": "0".repeat(32), "original-volume": model.volumes.nook_data.name };
                for (const tag of ["restore-use", "restore-undo", "restore-retire"]) {
                    assert.match(await command(tag, { fail: true, values: missing }), /No successful restore/);
                    await verify(2);
                }
            }
            if (block.options.has("restore-prepare")) await prepareAgain();
            if (block.options.has("restore-use")) {
                await verify(1);
                await command("restore-use");
                await verify(1);
                const project = JSON.parse(run(docker, ["compose", "config", "--format", "json"], { cwd: deploy }).stdout).name;
                assert.equal(bindings["original-volume"], `${project}_nook_data`);
                const pinned = run(docker, ["volume", "rm", bindings["original-volume"]], { allowFailure: true });
                assert.notEqual(pinned.status, 0);
                assert.match(pinned.stderr, /in use/);
            }
            if (block.options.has("restore-undo")) {
                await verify(2);
                await command("restore-undo");
                await verify(2);
                await switches();
            }
            if (block.options.has("restore-retire")) {
                const old = bindings["original-volume"];
                assert.notEqual(run(docker, ["volume", "inspect", old], { allowFailure: true }).status, 0);
                const project = JSON.parse(run(docker, ["compose", "config", "--format", "json"], { cwd: deploy }).stdout).name;
                run(docker, ["volume", "create", "--label", `io.nook.restore.project=${project}`, old]);
                await command("restore-retire");
                await command("restore-undo", { fail: true });
                assert.equal(run(docker, ["volume", "inspect", old]).status, 0);
                await verify(1);
                run(docker, ["volume", "rm", old]);
                await restoreOnFreshHost(old);
                console.log("  Verified backup failures, damaged archive, repeated and interrupted switches, rollback, retirement, backup after compose down and fresh-host recovery with row and upload comparisons.");
            }
        }
    };
}

// The docs check supplies the running app, its rows and files, and the cleanup for this check.
if (import.meta.main) void import("./e2e-docs.mjs");
