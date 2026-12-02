import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommand } from "../command.js";
import { positionals, usageError } from "./args.js";

// The pages ship in the package next to dist/, the same way the app templates do.
export const docsRoot: string = resolve(dirname(fileURLToPath(import.meta.url)), "../../docs");

function pages(): { name: string; title: string }[] {
    if (!existsSync(docsRoot)) {
        throw new Error(`This copy of ${cliCommand} has no documentation at ${docsRoot}. Read the docs/ directory of the Nook repository instead.`);
    }
    return readdirSync(docsRoot)
        .filter((file) => file.endsWith(".md"))
        .sort()
        .map((file) => {
            const heading = /^# (.+)$/m.exec(readFileSync(join(docsRoot, file), "utf8"));
            return { name: file.slice(0, -".md".length), title: heading?.[1] ?? "" };
        });
}

/** `nook docs [page]`: lists the documentation pages, or prints one as Markdown. */
export async function docsCommand(args: string[]): Promise<void> {
    const [page, unexpected] = positionals(args);
    if (unexpected) {
        usageError(`${cliCommand} docs takes at most one page name, got ${positionals(args).join(" ")}.`);
    }
    const available = pages();
    if (page === undefined) {
        const width = Math.max(...available.map(({ name }) => name.length));
        console.log(`Nook documentation. Print a page with ${cliCommand} docs <page>.\n`);
        for (const { name, title } of available) {
            console.log(`  ${name.padEnd(width)}  ${title}`);
        }
        console.log(`\nThe same pages as files: ${docsRoot}`);
        return;
    }
    const name = page.replace(/\.md$/, "");
    if (!available.some((entry) => entry.name === name)) {
        throw new Error(`No documentation page ${JSON.stringify(page)}. Pages: ${available.map((entry) => entry.name).join(", ")}.`);
    }
    process.stdout.write(readFileSync(join(docsRoot, `${name}.md`), "utf8"));
}
