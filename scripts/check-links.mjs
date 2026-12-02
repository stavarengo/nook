// Resolve relative links beside each page and GitHub main-branch file links against the checkout.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { documentationFiles, lines, report, root } from "./doc-files.mjs";

/** The anchors GitHub gives the headings of a Markdown file. */
function anchors(text) {
    const seen = new Map();
    const result = new Set();
    for (const { line, fence, marker } of lines(text)) {
        const heading = fence === null && !marker ? /^#{1,6} (.+)$/.exec(line) : null;
        if (!heading) continue;
        const base = heading[1].trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        result.add(count === 0 ? base : `${base}-${count}`);
    }
    return result;
}

const repositoryFile = /^https:\/\/(?:github\.com\/stavarengo\/nook\/(?:blob|tree|raw)|raw\.githubusercontent\.com\/stavarengo\/nook)\/(?:refs\/heads\/)?main(?:\/|(?=[?#]|$))/;
const directory = resolve(process.argv[2] ?? root);
const failures = [];
let checked = 0;
for (const { path, text } of documentationFiles(directory)) {
    for (const { number, line, fence, marker } of lines(text)) {
        if (fence !== null || marker) continue;
        const outsideCode = line.replace(/`[^`]*`/g, "");
        const targets = [
            ...Array.from(outsideCode.matchAll(/\]\(<?([^)>\s]+)>?(?:\s+["'][^)]*["'])?\)/g), match => match[1]),
            ...Array.from(outsideCode.matchAll(/^\s*\[[^\]]+\]:\s+<?([^>\s]+)/g), match => match[1]),
            ...Array.from(outsideCode.matchAll(/\b(?:src|href)=["']([^"']+)["']/gi), match => match[1]),
            ...Array.from(outsideCode.matchAll(/(?:^|[\s<])(https?:\/\/[^\s<>)"]+)/g), match => match[1].replace(/[.,;:!?]+$/, "")),
            ...Array.from(outsideCode.matchAll(/\bsrcset=["']([^"']+)["']/gi), match => match[1].split(",").map(candidate => candidate.trim().split(/\s+/)[0])).flat()
        ];
        for (const target of new Set(targets)) {
            const onGitHub = repositoryFile.test(target);
            if (!onGitHub && /^(?:https?:\/\/|mailto:)/i.test(target)) continue;
            checked += 1;
            const [fileWithQuery, anchor] = target.replace(repositoryFile, "").split("#");
            const file = decodeURIComponent(fileWithQuery.split("?")[0]);
            const base = onGitHub ? root : directory;
            const resolved = onGitHub ? resolve(root, file) : resolve(directory, dirname(path), file || basename(path));
            const shown = relative(base, resolved);
            if (shown === ".." || shown.startsWith(`..${sep}`)) {
                failures.push(`${path}:${number}: ${target} points outside the documentation tree.`);
                continue;
            }
            if (!existsSync(resolved)) {
                failures.push(`${path}:${number}: ${target} points at ${shown}, which does not exist.`);
                continue;
            }
            if (anchor !== undefined && (statSync(resolved).isDirectory() || !anchors(readFileSync(resolved, "utf8")).has(anchor))) {
                failures.push(`${path}:${number}: ${target} names the anchor #${anchor}, which ${shown} does not have.`);
            }
        }
    }
}
report(failures, `All ${checked} local and repository links in the docs resolve.`);
