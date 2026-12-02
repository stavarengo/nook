import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname } from "node:path";
import { Scanner } from "@tailwindcss/oxide";
import { compile } from "tailwindcss";
import type { SourceStoreLike } from "../source-store.js";
/** Compile only source files in the client import graph, without filesystem scanning. */
export async function compileClientStyles(sourceStore: SourceStoreLike, paths: string[]): Promise<string> {
    const scanner = new Scanner({ sources: [] });
    const candidates = scanner.scanFiles(await Promise.all(paths.map(async (path) => ({
        content: await sourceStore.readFile(path),
        extension: extname(path).slice(1) || "js"
    }))));
    const stylesheet = await readFile(createRequire(import.meta.url).resolve("tailwindcss/index.css"), "utf8");
    const compiler = await compile(stylesheet);
    return compiler.build(candidates);
}
