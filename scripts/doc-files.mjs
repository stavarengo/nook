// The documentation the checks read: what a person or an agent can open without reading code.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));

export function documentationFiles(directory = root) {
    function pagesIn(folder) {
        return readdirSync(join(directory, folder), { withFileTypes: true }).flatMap(entry => {
            const path = `${folder}/${entry.name}`;
            if (entry.isDirectory()) return pagesIn(path);
            return entry.isFile() && path.endsWith(".md") ? [path] : [];
        });
    }
    const pages = ["README.md", "STATUS.md", "SECURITY.md", ...["docs", "templates", "skills"].flatMap(pagesIn)];
    return pages.filter(path => existsSync(join(directory, path)))
        .map(path => ({ path, text: readFileSync(join(directory, path), "utf8").replaceAll("{{NOOK_CLI_COMMAND}}", "nook") }));
}

/** Each line with its number and whether it sits inside a fenced code block, and that block's info string. */
export function lines(text) {
    let fence = null;
    return text.split("\n").map((line, index) => {
        const opener = /^```(\S*)/.exec(line);
        if (opener && fence === null) {
            fence = opener[1];
            return { number: index + 1, line, fence: null, marker: true };
        }
        if (line === "```" && fence !== null) {
            fence = null;
            return { number: index + 1, line, fence: null, marker: true };
        }
        return { number: index + 1, line, fence, marker: false };
    });
}

/** Prints the failures and exits 1, or prints the success line. */
export function report(failures, success) {
    if (failures.length > 0) {
        for (const failure of failures) console.error(failure);
        process.exit(1);
    }
    console.log(success);
}
