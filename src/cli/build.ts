import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { DiagnosticsError, SERVER_ENV_FILE, validateServerEnvValues } from "../artifact/index.js";
import { forbiddenSourceDiagnostics, readSourceFiles } from "../artifact/source-scan.js";
import { cliCommand } from "../command.js";
import type { Diagnostic } from "../artifact/diagnostics.js";
import type { App, AppDefinition } from "../app-types.js";
import { resolveAppFavicon, type ResolvedAppFavicon } from "../favicon.js";
import { createMemorySourceStoreFromDirectory, sourcePathDirname, sourcePathJoin, type MemorySourceStore } from "../source-store.js";
import { serializeTools } from "../tools.js";
import { resolveAppDir, root } from "./args.js";
import { compileClientStyles } from "./styles.js";
import type { ToolIr } from "../_core/index.js";
export const packageDir: string = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageNodeModules = resolve(packageDir, "node_modules");
const sourceNamespace = "nook-source";
async function licenceNotices(names: string[]): Promise<string> {
    const notices = await Promise.all(names.map(async (name) => {
        const licence = new URL("LICENSE", import.meta.resolve(`${name}/package.json`));
        return `/*! ${name}\n${(await readFile(licence, "utf8")).trimEnd()}\n*/`;
    }));
    return notices.join("\n");
}

export function isBareSpecifier(path: string): boolean {
    return !path.startsWith(".") && !path.startsWith("/") && !/^[a-zA-Z]:/.test(path);
}
async function resolveSourceFile(sourceStore: MemorySourceStore, requestedPath: string): Promise<string> {
    const normalized = sourcePathJoin(requestedPath);
    const candidates = [
        normalized,
        `${normalized}.ts`,
        `${normalized}.tsx`,
        `${normalized}.js`,
        `${normalized}.jsx`,
        `${normalized}.json`,
        sourcePathJoin(normalized, "index.ts"),
        sourcePathJoin(normalized, "index.tsx"),
        sourcePathJoin(normalized, "index.js"),
        sourcePathJoin(normalized, "index.jsx")
    ];
    for (const candidate of candidates) {
        if (sourceStore.hasFile(candidate)) {
            return candidate;
        }
    }
    throw new Error(`Unable to resolve the import ${requestedPath}. Nothing in this app matches it, with or without a .ts, .tsx, .js, .jsx, .json, or /index extension. Create the file, or fix the path to point at one that exists.`);
}
function loaderForPath(path: string): esbuild.Loader {
    if (path.endsWith(".tsx")) {
        return "tsx";
    }
    if (path.endsWith(".ts")) {
        return "ts";
    }
    if (path.endsWith(".js")) {
        return "ts";
    }
    if (path.endsWith(".jsx")) {
        return "jsx";
    }
    if (path.endsWith(".json")) {
        return "json";
    }
    return "js";
}
function createSourcePlugin(sourceStore: MemorySourceStore, target: "server" | "client"): esbuild.Plugin {
    const allowedBare = new Set(target === "server"
        ? ["nook/server"]
        : ["nook/client", "preact", "preact/hooks", "preact/jsx-runtime", "preact/jsx-dev-runtime"]);
    return {
        name: "nook-source-store",
        setup(build) {
            build.onResolve({ filter: /.*/ }, async (args) => {
                if (args.kind === "entry-point") {
                    return {
                        path: await resolveSourceFile(sourceStore, args.path),
                        namespace: sourceNamespace
                    };
                }
                if (args.namespace !== sourceNamespace) {
                    return;
                }
                if (args.path.startsWith("node:") || isBuiltin(args.path)) {
                    return {
                        errors: [
                            {
                                text: `${args.path} is a Node built-in, and Nook ${target} modules do not run on Node. Remove the import and use the Nook ${target === "server" ? "server API from nook/server" : "client API from nook/client"} instead.`
                            }
                        ]
                    };
                }
                if (isBareSpecifier(args.path)) {
                    if (allowedBare.has(args.path) || (target === "client" && args.path.startsWith("preact/"))) {
                        if (target === "server" && args.path === "nook/server") {
                            return { path: join(packageDir, "dist/server.js") };
                        }
                        if (target === "server") {
                            return { path: args.path, external: true };
                        }
                        return build.resolve(args.path, {
                            kind: args.kind,
                            resolveDir: packageDir
                        });
                    }
                    return {
                        errors: [
                            {
                                text: `${args.path} is an npm package, and a Nook app cannot install one. Import a relative file from this app instead, or use ${[...allowedBare].sort().join(", ")}.`
                            }
                        ]
                    };
                }
                const basePath = args.path.startsWith("/") ? "" : sourcePathDirname(args.importer);
                return {
                    path: await resolveSourceFile(sourceStore, sourcePathJoin(basePath, args.path)),
                    namespace: sourceNamespace
                };
            });
            build.onLoad({ filter: /.*/, namespace: sourceNamespace }, async (args) => ({
                contents: await sourceStore.readFile(args.path),
                loader: loaderForPath(args.path),
                resolveDir: sourcePathDirname(args.path)
            }));
        }
    };
}
function unquoteServerEnvValue(value: string): string {
    if (value.length < 2) {
        return value;
    }
    const quote = value[0];
    if ((quote !== `"` && quote !== `'`) || value[value.length - 1] !== quote) {
        return value;
    }
    return value.slice(1, -1);
}
function parseServerEnvFile(contents: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [index, rawLine] of contents.split(/\r?\n/).entries()) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) {
            continue;
        }
        const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!match) {
            throw new Error(`${SERVER_ENV_FILE} line ${index + 1} is not a variable assignment. Write one KEY=value pair per line, or start the line with # to comment it out.`);
        }
        const [, key, rawValue] = match;
        env[key] = unquoteServerEnvValue(rawValue.trim());
    }
    return validateServerEnvValues(env, SERVER_ENV_FILE);
}
export async function readAppServerEnv(sourceStore: MemorySourceStore): Promise<Record<string, string>> {
    if (!sourceStore.hasFile(SERVER_ENV_FILE)) {
        return {};
    }
    return parseServerEnvFile(await sourceStore.readFile(SERVER_ENV_FILE));
}
// JSON that is safe inside a script: line separators would end a JS string.
function scriptJson(value: unknown): string {
    return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}
export async function buildApp({ appDir, sourceStore, appId = "dev", mode = "production" }: {
    appDir?: string;
    sourceStore?: MemorySourceStore;
    appId?: string;
    mode?: "development" | "production";
} = {}): Promise<{
    app: App<AppDefinition>;
    buildDir: string;
    clientOut: string;
    clientStyles: "bundled";
    env: Record<string, string>;
    favicon: ResolvedAppFavicon | null;
    serverInputs: string[];
    serverOut: string;
    sourceStore: MemorySourceStore;
    tools: Record<string, ToolIr>;
    warnings: Diagnostic[];
}> {
    const resolvedAppDir = resolveAppDir(appDir);
    const originalStore = sourceStore ?? (await createMemorySourceStoreFromDirectory(resolvedAppDir));
    const workingStore = originalStore.clone();
    const buildDir = resolve(root, ".nook/build", appId);
    await rm(buildDir, { recursive: true, force: true });
    await mkdir(buildDir, { recursive: true });
    const serverEntry = workingStore.hasFile("server/index.ts") ? "server/index.ts" : "server/index.js";
    if (!workingStore.hasFile(serverEntry)) {
        throw new Error(`Missing the app server entry. Create server/index.ts that default-exports app({ name, schema, queries, mutations }) from "nook/server". To start from the starter app in an empty directory, run ${cliCommand} init.`);
    }
    if (!workingStore.hasFile("client/index.tsx")) {
        throw new Error("Missing the app client entry. Create client/index.tsx that exports a component named App.");
    }
    const serverOut = join(buildDir, "server.mjs");
    const clientOut = join(buildDir, "client.js");
    await workingStore.writeFile("__nook/client-entry.tsx", `import { h, render } from "preact";\nimport { ErrorBoundary } from "nook/client";\nimport { App } from "../client/index.tsx";\n\nrender(h(ErrorBoundary, {}, h(App, {})), document.getElementById("app"));\n`);
    // The server bundle stays in memory until the source checks below pass, so
    // code they refuse is never on disk for an import or an action worker to run.
    const serverBuild = await esbuild.build({
        entryPoints: [serverEntry],
        outfile: serverOut,
        footer: mode === "production" ? { js: await licenceNotices(["nook"]) } : undefined,
        bundle: true,
        platform: "node",
        format: "esm",
        metafile: true,
        write: false,
        sourcemap: "inline",
        jsx: "automatic",
        jsxImportSource: "preact",
        plugins: [createSourcePlugin(workingStore, "server")]
    });
    const serverInputs = Object.keys(serverBuild.metafile.inputs)
        .filter((path) => path.startsWith(`${sourceNamespace}:`))
        .map((path) => path.slice(sourceNamespace.length + 1))
        .sort();
    // Every build fails like a deploy, before it imports the server bundle
    // below, so banned top-level code never runs locally either. These checks
    // are the ones the deploy runs; they are not a sandbox, and a build still
    // runs the app's server code. The unindexed database calls deploy too,
    // because they only throw when they run, so they are warnings in development.
    const sourceFiles = await readSourceFiles(workingStore);
    const errors = forbiddenSourceDiagnostics(sourceFiles, { serverInputs });
    if (errors.length > 0) {
        throw new DiagnosticsError(errors);
    }
    // No other errors remain, so the stricter scan reports only the unindexed calls.
    const warnings: Diagnostic[] = mode === "development" ? forbiddenSourceDiagnostics(sourceFiles, { reportUnindexedCalls: true, serverInputs }) : [];
    const serverOutput = serverBuild.outputFiles?.find((file) => file.path === serverOut);
    if (!serverOutput) {
        throw new Error("The server build did not produce server.mjs.");
    }
    await writeFile(serverOut, serverOutput.contents);
    const clientBuild = await esbuild.build({
        entryPoints: ["__nook/client-entry.tsx"],
        outfile: clientOut,
        bundle: true,
        platform: "browser",
        format: "esm",
        metafile: true,
        write: false,
        minify: mode === "production",
        footer: mode === "production" ? { js: await licenceNotices(["nook", "preact", "tailwindcss"]) } : undefined,
        sourcemap: mode === "development" ? "external" : false,
        jsx: "automatic",
        jsxImportSource: "preact",
        nodePaths: [packageNodeModules],
        plugins: [createSourcePlugin(workingStore, "client")]
    });
    const clientInputs = Object.keys(clientBuild.metafile.inputs)
        .filter((path) => path.startsWith(`${sourceNamespace}:`))
        .map((path) => path.slice(sourceNamespace.length + 1))
        .filter((path) => !path.startsWith("__nook/"))
        .sort();
    const css = await compileClientStyles(workingStore, clientInputs);
    const clientOutput = clientBuild.outputFiles.find((file) => file.path === clientOut);
    if (!clientOutput) {
        throw new Error("The client build did not produce client.js.");
    }
    const appModule: { default?: { __nookCreateDb?: unknown } | null } = await import(`${pathToFileURL(serverOut).href}?t=${Date.now()}-${Math.random()}`);
    const appExport = appModule.default;
    if (!appExport ||
        typeof appExport !== "object" ||
        typeof appExport.__nookCreateDb !== "function") {
        throw new Error(`${serverEntry} does not default-export an app. Change its default export to app({ name, schema, queries, mutations }) imported from "nook/server".`);
    }
    const app = appExport as App<AppDefinition>;
    const tools = serializeTools(app);
    // WebMCP tools for client/webmcp.ts. Set before any app code runs.
    const toolsCode = Object.keys(tools).length > 0 ? `globalThis.__NOOK_TOOLS__=${scriptJson(tools)};` : "";
    // One line keeps the development sourcemap offset fixed. Install before any app code runs.
    let clientCode = `${toolsCode}{const style=document.createElement("style");style.textContent=${scriptJson(css)};document.head.appendChild(style);}\n${clientOutput.text}`;
    const sourceMap = clientBuild.outputFiles.find((file) => file.path === `${clientOut}.map`);
    if (sourceMap) {
        const map = {
            version: 3,
            sections: [{ offset: { line: 1, column: 0 }, map: JSON.parse(sourceMap.text) as unknown }]
        };
        clientCode += `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}\n`;
    }
    await writeFile(clientOut, clientCode);
    return {
        app,
        buildDir,
        clientOut,
        clientStyles: "bundled",
        env: await readAppServerEnv(workingStore),
        favicon: await resolveAppFavicon(app, workingStore),
        serverInputs,
        serverOut,
        sourceStore: workingStore,
        tools,
        warnings
    };
}
