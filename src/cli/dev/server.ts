// Build and serve the app, then rebuild it when its files change.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { errorMessage } from "../../_core/index.js";
import { authBaseUrlFromEnv } from "../../auth.js";
import { MemoryStorageProvider } from "../../storage.js";
import { cliCommand } from "../../command.js";
import { DestructiveSchemaChangeError } from "../../database/schema-change.js";
import { DiagnosticsError } from "../../artifact/index.js";
import { LogBuffer, StateCell } from "../../runtime.js";
import { shouldSkipSourceEntry, type MemorySourceStore } from "../../source-store.js";
import { resolveAppDir } from "../args.js";
import { buildApp } from "../build.js";
import { readAuth } from "../auth-store.js";
import type { Diagnostic } from "../../artifact/diagnostics.js";
import { createAppRuntime } from "./app-runtime.js";
import { clientBundleHash } from "./inspect.js";
import { createDevStatusWriter } from "./status.js";
export { sendJson } from "./app-runtime.js";
async function appFileFingerprint(rootDir: string, dir: string = rootDir, entries: string[] = []): Promise<string> {
    const dirEntries = await readdir(dir, { withFileTypes: true });
    for (const entry of dirEntries) {
        if (shouldSkipSourceEntry(entry, dir === rootDir)) {
            continue;
        }
        const absolutePath = join(dir, entry.name);
        if (entry.isDirectory()) {
            await appFileFingerprint(rootDir, absolutePath, entries);
            continue;
        }
        if (!entry.isFile()) {
            continue;
        }
        const info = await stat(absolutePath);
        const path = relative(rootDir, absolutePath).split(sep).join("/");
        entries.push(`${path}:${info.size}:${info.mtimeMs}`);
    }
    return entries.sort().join("\n");
}
export async function startDevServer({ appDir, sourceStore, port = 3000,
host = "127.0.0.1", appId = "dev", quiet = false, authBaseUrl = authBaseUrlFromEnv() }: {
    appDir?: string;
    sourceStore?: MemorySourceStore;
    port?: number;
    host?: string;
    appId?: string;
    quiet?: boolean;
    authBaseUrl?: string;
} = {}): Promise<{
    readonly app: import("../../app-types.js").App<import("../../app-types.js").AppDefinition>;
    readonly buildDir: string;
    appDir: string;
    host: string;
    logs: LogBuffer;
    port: number;
    stateCell: StateCell;
    url: string;
    close(): Promise<void>;
}> {
    const resolvedAppDir = resolveAppDir(appDir);
    // A build plus both bundles read into memory. `buildApp` empties the
    // build directory before it writes, so requests serve the client bundle
    // from this copy and never read a file that a rebuild is replacing. The
    // server bundle is kept so a failed rebuild can put it back on disk, where
    // the action worker imports it from.
    async function loadBuild() {
        const build = await buildApp({ appDir: resolvedAppDir, sourceStore, appId, mode: "development" });
        const [clientBundle, serverBundle] = await Promise.all([readFile(build.clientOut), readFile(build.serverOut)]);
        return {
            ...build,
            builtAt: new Date().toISOString(),
            clientBundle,
            clientBundleHash: clientBundleHash(clientBundle),
            serverBundle
        };
    }
    type DevBuild = Awaited<ReturnType<typeof loadBuild>>;
    // The build whose schema is active, so a failed rebuild knows what to restore.
    let activeBuild: DevBuild = await loadBuild();
    const defaultAuth = await readAuth();
    const stateCell = new StateCell(activeBuild.app.schema, { appId: appId });
    const devStatus = createDevStatusWriter({ quiet });
    const logs = new LogBuffer({ beforeConsoleWrite: () => devStatus.finish() });
    // Code that works but reads whole tables. It deploys too, so it is a warning, not an error.
    const logBuildWarnings = (build: { warnings: Diagnostic[] }) => {
        for (const entry of build.warnings) {
            logs.append("warn", `build warning: ${entry.file}: ${entry.message}`);
        }
    };
    logBuildWarnings(activeBuild);
    let url = "";
    const runtime = createAppRuntime({
        allowGuestOverride: true,
        allowGuestUploads: true,
        authBaseUrl,
        build: activeBuild,
        defaultAuth,
        describe: () => ({ url }),
        exposeErrorDetail: true,
        // Anyone who can reach the dev server can inspect the app.
        inspection: () => ({ allowed: true }),
        logs,
        ownerId: "local",
        providers: ["local"],
        stateCell,
        storage: new MemoryStorageProvider()
    });
    let fileFingerprint = sourceStore ? "" : await appFileFingerprint(resolvedAppDir);
    let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
    let rebuildPromise = Promise.resolve();
    // Every build writes the same `serverOut` path and the action worker
    // imports it from disk. After a failed rebuild, put the active build's
    // bundle back so actions keep running the code that matches the schema.
    async function restoreServerBundle() {
        await mkdir(dirname(activeBuild.serverOut), { recursive: true });
        await writeFile(activeBuild.serverOut, activeBuild.serverBundle);
    }
    async function rebuild() {
        try {
            let nextBuild: DevBuild;
            try {
                nextBuild = await loadBuild();
            }
            catch (error) {
                // `buildApp` empties the build directory before it writes, so a
                // build error (a typo in server/index.ts) leaves no server.mjs.
                await restoreServerBundle();
                throw error;
            }
            try {
                await runtime.replaceBuild(nextBuild);
                activeBuild = nextBuild;
            }
            catch (error) {
                await restoreServerBundle();
                if (error instanceof DestructiveSchemaChangeError) {
                    const tables = error.tables.map(({ table, rowCount }) => `${table}: ${rowCount} rows`).join(", ");
                    throw new Error(`Local schema change rejected. Omitted populated tables: ${tables}. The previous build and data remain active. Keep the old tables while migrating, then delete their rows explicitly before removing the tables. To discard all local database and file data, restart ${cliCommand} dev.`);
                }
                throw error;
            }
            logBuildWarnings(nextBuild);
            devStatus.update();
            runtime.broadcastRefresh();
        }
        catch (error) {
            const detail = error instanceof DiagnosticsError
                ? error.diagnostics.map((entry) => `${entry.file}: ${entry.message}`).join("\n")
                : errorMessage(error);
            logs.append("error", "dev server rebuild failed", { error: detail });
        }
    }
    function scheduleRebuild() {
        if (rebuildTimer) {
            clearTimeout(rebuildTimer);
        }
        rebuildTimer = setTimeout(() => {
            rebuildTimer = null;
            rebuildPromise = rebuildPromise.then(rebuild, rebuild);
        }, 100);
    }
    let closing = false;
    const server = createServer((req, res) => {
        void runtime.request(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
        if (closing) {
            socket.destroy();
            return;
        }
        runtime.upgrade(req, socket, head);
    });
    const bound = await new Promise<AddressInfo>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(port, host, () => {
            server.off("error", rejectListen);
            const address = server.address() as AddressInfo;
            url = `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
            resolveListen(address);
        });
    });
    if (!quiet) {
        console.log(`Nook app running at ${url}`);
        console.log(`App: ${resolvedAppDir}`);
        console.log(`Auth: ${defaultAuth.userId ?? "protected browser sessions"}`);
        console.log(`Inspect: ${url}/__nook/manifest (no token, bound to ${bound.address})`);
    }
    const watchInterval = sourceStore
        ? null
        : setInterval(async () => {
            try {
                const nextFingerprint = await appFileFingerprint(resolvedAppDir);
                if (nextFingerprint === fileFingerprint) {
                    return;
                }
                fileFingerprint = nextFingerprint;
                scheduleRebuild();
            }
            catch (error) {
                logs.append("error", "dev server file watch failed", { error: errorMessage(error) });
            }
        }, 300);
    return {
        get app() {
            return runtime.build.app;
        },
        get buildDir() {
            return activeBuild.buildDir;
        },
        appDir: resolvedAppDir,
        host: bound.address,
        logs,
        port: bound.port,
        stateCell,
        url,
        async close() {
            closing = true;
            const serverClosed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
            if (watchInterval) {
                clearInterval(watchInterval);
            }
            if (rebuildTimer) {
                clearTimeout(rebuildTimer);
            }
            const runtimeClosed = runtime.close();
            await rebuildPromise.catch(() => { });
            devStatus.close();
            await runtimeClosed;
            await serverClosed;
        }
    };
}
