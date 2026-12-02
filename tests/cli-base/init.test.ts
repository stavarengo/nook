import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { hermeticGitEnv, makeTempDir, renderedTemplate, runNook } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
    (await execFileAsync("git", args, { cwd, env: hermeticGitEnv() })).stdout.trim();

const WROTE_ALL = "  Wrote: .gitignore, AGENTS.md, README.md, client/index.tsx, server/index.ts, shared/todo.ts, favicon.svg, CLAUDE.md";
const PROJECT_FILES = `
Project files:
  AGENTS.md contains the Nook-specific instructions for agents working in this app.
  CLAUDE.md imports AGENTS.md for Claude-based workflows.`;
const nextSteps = (cd?: string) => `
Next:${cd ? `\n  cd ${cd}` : ""}
  nook dev

Deploy:
  nook deploy

Notice to agents who run this command:
  make sure to read AGENTS.md before changing files in this app.`;
const lines = (...parts: string[]) => `${parts.join("\n")}\n`;

function assertStarterFiles(dir: string, title: string, { readme = true } = {}) {
    for (const [file, source] of [[".gitignore", "gitignore"], ["AGENTS.md", "AGENTS.md"], ["client/index.tsx", "client/index.tsx"], ["server/index.ts", "server/index.ts"], ["shared/todo.ts", "shared/todo.ts"]]) {
        assert.equal(readFileSync(join(dir, file), "utf8"), renderedTemplate(source, title), file);
    }
    if (readme) {
        const contents = readFileSync(join(dir, "README.md"), "utf8");
        assert.equal(contents, renderedTemplate("README.md", title));
        const licence = readFileSync(new URL("../../LICENSE", import.meta.url), "utf8").trim().split("\n\n");
        assert.ok(contents.includes(licence[1]));
        for (const paragraph of licence.slice(2)) assert.ok(contents.includes(paragraph.replaceAll("\n", " ")));
        assert.equal(existsSync(join(dir, "LICENSE")), false);
    }
    assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    assert.match(readFileSync(join(dir, "favicon.svg"), "utf8"), /^<svg/);
}

describe("new, create and init write the todo app", () => {
    for (const command of ["new", "create"]) {
        test(`${command} <name> creates the directory and prints what it wrote`, async () => {
            const cwd = makeTempDir();
            const run = await runNook([command, "my-app", "--no-git"], { cwd });
            assert.equal(run.stderr, "");
            assert.equal(run.code, 0);
            assert.equal(run.stdout, lines(`Created Nook app at ${join(cwd, "my-app")}`, WROTE_ALL, "Skipped git setup (--no-git).", PROJECT_FILES, nextSteps("my-app")));
            assertStarterFiles(join(cwd, "my-app"), "my-app");
            assert.equal(existsSync(join(cwd, "my-app", ".git")), false);
        });
    }

    test("the app title fills the template placeholders and the cd line is shell-quoted", async () => {
        const cwd = makeTempDir();
        const run = await runNook(["new", "Bob's app", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.endsWith(lines(nextSteps("'Bob'\\''s app'"))), true);
        assertStarterFiles(join(cwd, "Bob's app"), "Bob's app");
        assert.match(readFileSync(join(cwd, "Bob's app", "server/index.ts"), "utf8"), /"Bob's app"/);
    });

    test("init uses the current directory and prints no cd step", async () => {
        const cwd = makeTempDir("todo-board-");
        const run = await runNook(["init", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout, lines(`Created Nook app at ${cwd}`, WROTE_ALL, "Skipped git setup (--no-git).", PROJECT_FILES, nextSteps()));
        assertStarterFiles(cwd, cwd.split("/").at(-1) ?? "");
    });

    test("init <dir> works like new <dir>", async () => {
        const cwd = makeTempDir();
        const run = await runNook(["init", "sub", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.endsWith(lines(nextSteps("sub"))), true);
        assertStarterFiles(join(cwd, "sub"), "sub");
    });

    test("running it again finds the app and writes nothing", async () => {
        const cwd = makeTempDir();
        await runNook(["new", "my-app", "--no-git"], { cwd });
        writeFileSync(join(cwd, "my-app", "AGENTS.md"), "edited\n");
        const run = await runNook(["new", "my-app"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout, lines(`${join(cwd, "my-app")} is already a Nook app. Nothing was written.`, nextSteps("my-app")));
        assert.equal(readFileSync(join(cwd, "my-app", "AGENTS.md"), "utf8"), "edited\n");
        assert.equal(existsSync(join(cwd, "my-app", ".git")), false);
    });
});

describe("new, create and init refuse what they cannot use", () => {
    const refused = async (args: string[], cwd: string, stderr: string) => {
        const run = await runNook(args, { cwd });
        assert.equal(run.stdout, "");
        assert.equal(run.stderr, `${stderr}\n`);
        assert.equal(run.code, 1);
    };

    test("a missing name in a non-interactive shell, or an empty one", async () => {
        const cwd = makeTempDir();
        await refused(["new"], cwd, "App name is required in a non-interactive shell. Run nook new my-app, or run nook init to use the current directory.");
        await refused(["create", ""], cwd, "App name is empty. Run nook new my-app to name the directory to create, or run nook init to use the current directory.");
        assert.deepEqual(readdirSync(cwd), []);
    });

    test("a template other than todo, or --template without a value", async () => {
        const cwd = makeTempDir();
        await refused(["new", "my-app", "--template", "blog"], cwd, '--template got "blog". Pass --template todo, the only template today.');
        await refused(["new", "my-app", "--template"], cwd, "--template needs a value. Write it as --template <value> or --template=<value>.");
        assert.deepEqual(readdirSync(cwd), []);
    });

    test("a target that is a file", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, "notes"), "x");
        await refused(["new", "notes"], cwd, `${join(cwd, "notes")} is a file. Pick a directory name that does not exist yet, for example nook new my-app.`);
    });

    test("a directory with project files is left untouched", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, "package.json"), "{}");
        mkdirSync(join(cwd, "src"));
        writeFileSync(join(cwd, "README.md"), "mine");
        await refused(["init"], cwd, `${cwd} already has project files: package.json, src/. Nothing was written.
Nook treats the whole directory as one app, so it only creates an app where there are no other project files. Hidden files, README, LICENSE, AGENTS.md, and CLAUDE.md are fine.
To keep this project and put the Nook app in a new subdirectory, run this command. Replace my-app with a name for the app:
  nook new my-app`);
        assert.deepEqual(readdirSync(cwd).sort(), ["README.md", "package.json", "src"]);
    });

    test("more than eight project files are summarised", async () => {
        const cwd = makeTempDir();
        for (let index = 0; index < 10; index += 1) writeFileSync(join(cwd, `f${index}.txt`), "");
        const run = await runNook(["init"], { cwd });
        assert.equal(run.stderr.split("\n")[0], `${cwd} already has project files: f0.txt, f1.txt, f2.txt, f3.txt, f4.txt, f5.txt, f6.txt, f7.txt, and 2 more. Nothing was written.`);
        assert.equal(run.code, 1);
    });

    test("a directory named like a starter file still counts as a project file", async () => {
        const cwd = makeTempDir();
        mkdirSync(join(cwd, "AGENTS.md"));
        const run = await runNook(["init"], { cwd });
        assert.equal(run.stderr.split("\n")[0], `${cwd} already has project files: AGENTS.md/. Nothing was written.`);
    });

    test("a hidden starter path that is not a regular file stops before anything is written", async () => {
        const cwd = makeTempDir();
        mkdirSync(join(cwd, ".gitignore"));
        await refused(["init", "--no-git"], cwd, `${join(cwd, ".gitignore")} is not a regular file. Move it out of the way, then run the command again.`);
        assert.deepEqual(readdirSync(cwd), [".gitignore"]);
    });
});

describe("existing starter files are merged, not replaced", () => {
    test("Nook lines are appended to .gitignore, AGENTS.md and CLAUDE.md; README and LICENSE are kept", async () => {
        const cwd = makeTempDir("merge-");
        writeFileSync(join(cwd, ".gitignore"), "node_modules\n.nook/\n");
        writeFileSync(join(cwd, "AGENTS.md"), "# Team rules\n\nUse tabs.\n\n");
        writeFileSync(join(cwd, "CLAUDE.md"), "Be brief.");
        writeFileSync(join(cwd, "README.md"), "Our project\n");
        writeFileSync(join(cwd, "LICENSE"), "MIT\n");
        const title = cwd.split("/").at(-1) ?? "";
        const run = await runNook(["init", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout, lines(
            `Created Nook app at ${cwd}`,
            "  Wrote: NOOK-STARTER.md, client/index.tsx, server/index.ts, shared/todo.ts, favicon.svg",
            "  Updated: .gitignore (added .env.nook.server), AGENTS.md (added the Nook instructions at the end), CLAUDE.md (added @AGENTS.md)",
            "  Kept: LICENSE, README.md",
            "Skipped git setup (--no-git).",
            PROJECT_FILES,
            nextSteps()));
        assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8"), "node_modules\n.nook/\n\n.env.nook.server\n");
        assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), `# Team rules\n\nUse tabs.\n\n${renderedTemplate("AGENTS.md", title)}`);
        assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), "Be brief.\n\n@AGENTS.md\n");
        assert.equal(readFileSync(join(cwd, "README.md"), "utf8"), "Our project\n");
        assert.equal(readFileSync(join(cwd, "NOOK-STARTER.md"), "utf8"), renderedTemplate("README.md", title));
    });

    test("files that already have the Nook lines are left alone and listed as kept", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, ".gitignore"), ".env.nook.server\r\n  .nook/  \r\n");
        writeFileSync(join(cwd, "AGENTS.md"), "Intro\n# Nook app instructions\nold copy\n");
        writeFileSync(join(cwd, "CLAUDE.md"), "See @AGENTS.md\n");
        writeFileSync(join(cwd, "readme.rst"), "rst readme\n");
        const run = await runNook(["init", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n").slice(1, 3).join("\n"),
            "  Wrote: NOOK-STARTER.md, client/index.tsx, server/index.ts, shared/todo.ts, favicon.svg\n  Kept: AGENTS.md, CLAUDE.md, readme.rst");
        assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8"), ".env.nook.server\r\n  .nook/  \r\n");
        assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), "Intro\n# Nook app instructions\nold copy\n");
        assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), "See @AGENTS.md\n");
        assert.equal(existsSync(join(cwd, "README.md")), false);
    });

    test("an empty CLAUDE.md gets the import without a blank line", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, "CLAUDE.md"), "\n\n");
        await runNook(["init", "--no-git"], { cwd });
        assert.equal(readFileSync(join(cwd, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    });

    test("a CLAUDE.md that links to AGENTS.md is merged once", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, "AGENTS.md"), "# Notes\n");
        symlinkSync("AGENTS.md", join(cwd, "CLAUDE.md"));
        const title = cwd.split("/").at(-1) ?? "";
        const run = await runNook(["init", "--no-git"], { cwd });
        assert.equal(run.stdout.split("\n").slice(1, 4).join("\n"), [
            "  Wrote: .gitignore, README.md, client/index.tsx, server/index.ts, shared/todo.ts, favicon.svg",
            "  Updated: AGENTS.md (added the Nook instructions at the end)",
            "  Skipped: CLAUDE.md (same file as AGENTS.md)"
        ].join("\n"));
        assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), `# Notes\n\n${renderedTemplate("AGENTS.md", title)}`);
    });

    test("links that leave the directory, or go nowhere, are never written through", async () => {
        const outside = makeTempDir("outside-");
        writeFileSync(join(outside, "AGENTS.md"), "outside\n");
        const cwd = makeTempDir();
        symlinkSync(join(outside, "AGENTS.md"), join(cwd, "AGENTS.md"));
        symlinkSync(join(cwd, "missing.md"), join(cwd, "CLAUDE.md"));
        const run = await runNook(["init", "--no-git"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n")[2], "  Skipped: AGENTS.md (links outside this directory), CLAUDE.md (links outside this directory)");
        assert.equal(readFileSync(join(outside, "AGENTS.md"), "utf8"), "outside\n");
        assert.equal(existsSync(join(cwd, "missing.md")), false);
    });
});

describe("git setup", () => {
    test("a new directory gets a repository and one commit with exactly the written files", async () => {
        const cwd = makeTempDir();
        const run = await runNook(["new", "my-app"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n")[2], "Initialized git repository and created initial commit.");
        const dir = join(cwd, "my-app");
        assert.equal(await git(dir, "log", "--format=%an <%ae>|%s"), "Nook <nook@example.invalid>|Initial Nook app");
        assert.equal(await git(dir, "ls-files"), [".gitignore", "AGENTS.md", "CLAUDE.md", "README.md", "client/index.tsx", "favicon.svg", "server/index.ts", "shared/todo.ts"].join("\n"));
        assert.equal(await git(dir, "status", "--porcelain"), "");
    });

    test("in a directory with files, only what Nook wrote or updated is committed", async () => {
        const cwd = makeTempDir();
        writeFileSync(join(cwd, ".env"), "SECRET=1\n");
        writeFileSync(join(cwd, "README.md"), "Ours\n");
        writeFileSync(join(cwd, "AGENTS.md"), "# Ours\n");
        const run = await runNook(["init"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n")[4], "Initialized git repository and created initial commit. Only the files Nook wrote or updated are committed.");
        assert.equal(await git(cwd, "ls-files"), [".gitignore", "AGENTS.md", "CLAUDE.md", "NOOK-STARTER.md", "client/index.tsx", "favicon.svg", "server/index.ts", "shared/todo.ts"].join("\n"));
        assert.equal(await git(cwd, "status", "--porcelain"), "?? .env\n?? README.md");
    });

    test("an existing repository is used as is and nothing is committed", async () => {
        const cwd = makeTempDir();
        await git(cwd, "init", "-q");
        const run = await runNook(["new", "nested"], { cwd });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n")[2], "Git: using the existing repository. The new files are not committed.");
        assert.equal(existsSync(join(cwd, "nested", ".git")), false);
        await assert.rejects(git(cwd, "rev-parse", "HEAD"));
    });

    test("when git cannot run, the app is still written and the reason is printed", async () => {
        const cwd = makeTempDir();
        const run = await runNook(["new", "my-app"], { cwd, env: { ...hermeticGitEnv(), PATH: makeTempDir("empty-path-") } });
        assert.equal(run.code, 0);
        assert.equal(run.stdout.split("\n")[2], "Skipped git setup: spawn git ENOENT");
        assertStarterFiles(join(cwd, "my-app"), "my-app");
    });
});
