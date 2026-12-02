import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createMemorySourceStoreFromDirectory, MemorySourceStore, shouldSkipSourceEntry, sourcePathDirname, sourcePathJoin } from "../../dist/source-store.js";

const entry = (name: string, directory = false) => ({ isDirectory: () => directory, name });

describe("MemorySourceStore", () => {
    test("normalizes paths on write and read", async () => {
        const store = new MemorySourceStore();
        await store.writeFile("\\src\\\\app.ts", "export {};");
        assert.equal(store.hasFile("src/app.ts"), true);
        assert.equal(store.hasFile("//src//app.ts"), true);
        assert.equal(await store.readFile("/src/app.ts"), "export {};");
        assert.deepEqual(await store.listFiles(), ["src/app.ts"]);
    });

    test("reports missing files with the normalized path", async () => {
        const store = new MemorySourceStore();
        await assert.rejects(store.readFile("\\missing.ts"), { message: "Source file not found: missing.ts" });
        await assert.rejects(store.readFileBytes("/missing.bin"), { message: "Source file not found: missing.bin" });
    });

    test("keeps text and bytes in step", async () => {
        const store = new MemorySourceStore();
        await store.writeFile("a.txt", "é");
        assert.deepEqual(Array.from(await store.readFileBytes("a.txt")), [0xc3, 0xa9]);
        await store.writeFileBytes("b.bin", Uint8Array.from([0x68, 0x69]));
        assert.equal(await store.readFile("b.bin"), "hi");
    });

    test("returns byte copies", async () => {
        const store = new MemorySourceStore();
        const original = Uint8Array.from([1, 2, 3]);
        await store.writeFileBytes("x.bin", original);
        original[0] = 9;
        const read = await store.readFileBytes("x.bin");
        read[1] = 9;
        assert.deepEqual(Array.from(await store.readFileBytes("x.bin")), [1, 2, 3]);
    });

    test("encodes text-only files on byte reads", async () => {
        const store = new MemorySourceStore(new Map([["a.txt", "hi"]]));
        assert.deepEqual(Array.from(await store.readFileBytes("a.txt")), [0x68, 0x69]);
    });

    test("the constructor mirrors bytes into text, but clone does not resurrect removed text", async () => {
        const store = new MemorySourceStore(new Map(), new Map(), new Map([["b.bin", Uint8Array.from([0x6f, 0x6b])]]));
        assert.equal(await store.readFile("b.bin"), "ok");
        store.files.delete("b.bin");
        const copy = store.clone();
        assert.equal(copy.hasFile("b.bin"), false);
        assert.deepEqual(Array.from(await copy.readFileBytes("b.bin")), [0x6f, 0x6b]);
    });

    test("lists files under a root, sorted, without matching sibling prefixes", async () => {
        const store = new MemorySourceStore();
        for (const path of ["src/b.ts", "src/a.ts", "srcx/c.ts", "README.md", "src/nested/d.ts"]) {
            await store.writeFile(path, "");
        }
        assert.deepEqual(await store.listFiles("src"), ["src/a.ts", "src/b.ts", "src/nested/d.ts"]);
        assert.deepEqual(await store.listFiles("/src/"), []);
        assert.deepEqual(await store.listFiles(), ["README.md", "src/a.ts", "src/b.ts", "src/nested/d.ts", "srcx/c.ts"]);
        assert.deepEqual(await store.listFiles("README.md"), ["README.md"]);
    });

    test("snapshots and forks keep the files as they were", async () => {
        const store = new MemorySourceStore();
        await store.writeFile("a.txt", "v1");
        const id = await store.snapshot("first");
        assert.match(id, /^[0-9a-f-]{36}$/);
        assert.equal(store.snapshots.get(id)?.message, "first");
        await store.writeFile("a.txt", "v2");
        await store.writeFile("b.txt", "new");
        const fork = await store.fork(id);
        assert.equal(await fork.readFile("a.txt"), "v1");
        assert.equal(fork.hasFile("b.txt"), false);
        assert.equal(fork.snapshots.has(id), true);
        await fork.writeFile("a.txt", "fork");
        assert.equal(await store.readFile("a.txt"), "v2");
        await assert.rejects(store.fork("nope"), { message: "Unknown source snapshot: nope" });
    });

    test("an archived store refuses writes, and its clone is writable", async () => {
        const store = new MemorySourceStore();
        await store.archive();
        await assert.rejects(store.writeFile("a.txt", "x"), { message: "Cannot write to an archived source store." });
        await assert.rejects(store.writeFileBytes("a.bin", new Uint8Array()), { message: "Cannot write to an archived source store." });
        const copy = store.clone();
        assert.equal(copy.archived, false);
        await copy.writeFile("a.txt", "x");
    });
});

describe("shouldSkipSourceEntry", () => {
    test("skips dependencies, VCS data, build output, the app binding and secret env files", () => {
        const cases: Array<[ReturnType<typeof entry>, boolean, boolean]> = [
            [entry("node_modules", true), false, true],
            [entry(".git"), false, true],
            [entry(".nook", true), false, true],
            [entry(".DS_Store"), false, true],
            [entry("dist", true), false, true],
            [entry("coverage", true), false, true],
            [entry(".vite", true), false, true],
            [entry("dist"), false, false],
            [entry("nook.json"), true, true],
            [entry("nook.json"), false, false],
            [entry(".env"), false, true],
            [entry(".env.local"), false, true],
            [entry(".envrc"), false, true],
            [entry(".env.example"), false, false],
            [entry(".env.sample"), true, false],
            [entry(".env.nook.server"), true, false],
            [entry(".env.nook.server"), false, true],
            [entry("src", true), true, false],
            [entry("environment.ts"), true, false]
        ];
        for (const [value, isRoot, expected] of cases) {
            assert.equal(shouldSkipSourceEntry(value, isRoot), expected, `${value.name} root=${isRoot}`);
        }
    });
});

describe("createMemorySourceStoreFromDirectory", () => {
    test("reads source files and skips what the rules exclude", async () => {
        const root = mkdtempSync(join(tmpdir(), "source-store-test-"));
        const files: Record<string, string | Uint8Array> = {
            "src/app.ts": "export const a = 1;",
            "src/nook.json": "nested binding stays",
            "src/.env.nook.server": "nested server env is skipped",
            "src/dist": "a file named dist stays",
            "nook.json": "root binding is skipped",
            ".env": "SECRET=1",
            ".env.example": "SECRET=",
            ".env.nook.server": "KEY=1",
            "node_modules/x/index.js": "",
            "dist/out.js": "",
            ".git/HEAD": "",
            "assets/logo.bin": Uint8Array.from([0, 255, 1])
        };
        for (const [path, contents] of Object.entries(files)) {
            mkdirSync(join(root, path, ".."), { recursive: true });
            writeFileSync(join(root, path), contents);
        }
        symlinkSync(join(root, "src", "app.ts"), join(root, "link.ts"));
        const store = await createMemorySourceStoreFromDirectory(root);
        assert.deepEqual(await store.listFiles(), [
            ".env.example",
            ".env.nook.server",
            "assets/logo.bin",
            "src/app.ts",
            "src/dist",
            "src/nook.json"
        ]);
        assert.equal(await store.readFile("src/app.ts"), "export const a = 1;");
        assert.deepEqual(Array.from(await store.readFileBytes("assets/logo.bin")), [0, 255, 1]);
        assert.deepEqual(store.snapshots.size, 0);
    });
});

describe("source path helpers", () => {
    test("join and dirname in normalized POSIX form", () => {
        assert.equal(sourcePathJoin("src", "lib", "a.ts"), "src/lib/a.ts");
        assert.equal(sourcePathJoin("/src/", "../lib", "a.ts"), "lib/a.ts");
        assert.equal(sourcePathJoin("a", "./b"), "a/b");
        assert.equal(sourcePathDirname("src/lib/a.ts"), "src/lib");
        assert.equal(sourcePathDirname("a.ts"), ".");
        assert.equal(sourcePathDirname("\\src\\a.ts"), "src");
    });
});
