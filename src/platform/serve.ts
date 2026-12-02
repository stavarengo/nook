import type { AddressInfo } from "node:net";
import { format } from "node:util";
import { ensureOwner, takeOwnerBootstrap } from "./bootstrap.js";
import { parseConfig, type OriginName, type PlatformConfig } from "./config.js";
import { lockDataDir, prepareDataDir, tightenDataDir } from "./data-dir.js";
import { createFront, type RouteTable } from "./http.js";
import { createLogger, type Logger } from "./log.js";
import { SqliteAppStore } from "../database/sqlite-store.js";
import { DiskStorageProvider } from "../disk-storage.js";
import { ArtifactStore } from "./apps/artifacts.js";
import { APP_DATABASE_OPTIONS } from "./apps/host.js";
import { AppLogStore } from "./apps/logs.js";
import type { AppHost, AppStorage, ModuleParts, PlatformModule, PlatformServices } from "./module.js";
import { platformModules } from "./modules.js";
import { loadPlatformSecrets } from "./secrets.js";
import { openPlatformDatabase } from "./sqlite-stores.js";
import { startWatchdog, watchdogMs } from "./watchdog.js";

/** Docker waits 10 seconds after SIGTERM; in-flight requests get most of it, closing the modules and databases the rest. */
export const STOP_GRACE_MS = 8000;
const STOP_CLOSE_MS = 1000;

function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        timer.unref();
        const settled = () => {
            clearTimeout(timer);
            resolve(true);
        };
        promise.then(settled, settled);
    });
}

const PROVIDED = ["signIn", "appReader", "setAppStatus"] as const;
type Provided = { [Name in (typeof PROVIDED)[number]]?: { value: PlatformServices[Name]; module: string } };

export type RunningPlatform = {
    port: number;
    services: PlatformServices;
    stop(): Promise<void>;
};

export type StartOptions = {
    config: PlatformConfig;
    /** Read for the first-owner settings, which are removed from it. Defaults to process.env. */
    env?: NodeJS.ProcessEnv;
    modules?: readonly PlatformModule[];
    log?: Logger;
    stopGraceMs?: number;
};

/**
 * Starts the self-hosted server: the composition root, the one place that picks SQLite and local disk for every port.
 * The order matters: settings are checked before the disk is touched, and the data directory is locked before anything is written.
 */
export async function startPlatformServer(options: StartOptions): Promise<RunningPlatform> {
    const { config } = options;
    const log = options.log ?? createLogger();
    const bootstrap = takeOwnerBootstrap(options.env ?? process.env);
    const paths = prepareDataDir(config.dataDir);
    const lock = lockDataDir(paths);
    tightenDataDir(paths.root);
    // Run last to first. Module cleanups run before the listener's close completes, because upgraded sockets hold it open.
    const cleanups: (() => void | Promise<void>)[] = [() => lock.release()];
    const moduleCleanups: (() => void | Promise<void>)[] = [];
    const runAll = async (steps: (() => void | Promise<void>)[]) => {
        for (const step of steps.splice(0).reverse()) {
            try {
                await step();
            }
            catch (error) {
                log.error("stop step failed", { error });
            }
        }
    };
    const cleanUp = async () => {
        await runAll(moduleCleanups);
        await runAll(cleanups);
    };
    try {
        const { platform, identity, close } = openPlatformDatabase(paths);
        cleanups.push(close);
        const apps: AppStorage = {
            databases: new SqliteAppStore(paths.appDatabases, APP_DATABASE_OPTIONS),
            // One provider per root, so every write to the files directory goes through the same per-key locks.
            files: new DiskStorageProvider(paths.files),
            artifacts: new ArtifactStore(paths.artifacts),
            logs: new AppLogStore(paths.logs)
        };
        cleanups.push(() => apps.databases.close(), () => apps.logs.close());
        const created = await ensureOwner(identity, bootstrap);
        if (created) {
            log.info("created the first owner", { login: created.login });
        }
        else if (bootstrap) {
            log.info("an owner exists, so NOOK_OWNER_LOGIN and its password were ignored");
        }
        const provided: Provided = {};
        const read = <Name extends (typeof PROVIDED)[number]>(name: Name): PlatformServices[Name] => {
            const slot = provided[name];
            if (!slot) {
                throw new Error(`No module provides ${name}.`);
            }
            return slot.value;
        };
        const services: PlatformServices = {
            config,
            paths,
            platform,
            identity,
            apps,
            secrets: loadPlatformSecrets(platform),
            log,
            get signIn() {
                return read("signIn");
            },
            get appReader() {
                return read("appReader");
            },
            get setAppStatus() {
                return read("setAppStatus");
            }
        };

        const tables: RouteTable[] = [];
        let appHost: AppHost | null = null;
        for (const module of options.modules ?? platformModules) {
            const parts: ModuleParts = await module.setup(services);
            if (parts.close) {
                moduleCleanups.push(parts.close.bind(parts));
            }
            for (const [origin, routes] of Object.entries(parts.routes ?? {})) {
                tables.push({ module: module.name, origin: origin as OriginName, routes: routes ?? [] });
            }
            for (const [origin, page] of Object.entries(parts.notFound ?? {})) {
                tables.push({ module: module.name, origin: origin as OriginName, routes: [], notFound: page });
            }
            for (const name of PROVIDED) {
                const value = parts[name];
                if (value === undefined) {
                    continue;
                }
                if (provided[name]) {
                    throw new Error(`Module ${module.name} provides ${name}, but ${provided[name].module} already does.`);
                }
                (provided as Record<string, unknown>)[name] = { value, module: module.name };
            }
            if (parts.appHost) {
                if (appHost) {
                    throw new Error(`Module ${module.name} provides an app host, but another module already does.`);
                }
                appHost = parts.appHost;
                const host = appHost;
                moduleCleanups.push(() => host.close());
            }
        }
        const front = createFront(services, tables, appHost);
        await new Promise<void>((resolve, reject) => {
            front.server.once("error", reject);
            front.server.listen(config.port, () => {
                front.server.off("error", reject);
                resolve();
            });
        });
        const port = (front.server.address() as AddressInfo).port;
        log.info("nook server listening", { port, origins: config.origins, appUrlTemplate: config.appUrlTemplate.template, dataDir: paths.root, signingKeyId: services.secrets.signingKey.kid });

        let stopping: Promise<void> | null = null;
        const stop = () => {
            stopping ??= (async () => {
                log.info("stopping");
                const closed = new Promise<void>((resolve) => front.server.close(() => resolve()));
                await front.drain(options.stopGraceMs ?? STOP_GRACE_MS);
                front.server.closeAllConnections();
                // Whatever a module leaves open, the databases still get checkpointed and closed before Docker's SIGKILL.
                if (!await settlesWithin(runAll(moduleCleanups).then(() => closed), STOP_CLOSE_MS)) {
                    log.warn("connections still open after the modules closed; closing the databases anyway");
                }
                await runAll(cleanups);
                log.info("stopped");
            })();
            return stopping;
        };
        return { port, services, stop };
    }
    catch (error) {
        await cleanUp();
        throw error;
    }
}

export const SERVE_USAGE = `Usage: nook serve

Runs the self-hosted nook server on one port, in plain HTTP behind a proxy that terminates TLS.

Settings, from the environment:
  NOOK_PUBLIC_URL              public https origin of the console, for example https://nook.example.test (required)
  NOOK_APP_URL_TEMPLATE        app origin with {app} in the first label, for example https://{app}-nook.example.test (required)
  NOOK_DATA_DIR                data directory (default /data)
  NOOK_PORT                    port to listen on (default 8080)
  NOOK_CONTROL_API_URL         origin of the control API (default NOOK_PUBLIC_URL)
  NOOK_SIGN_IN_URL             origin of the sign-in service (default NOOK_PUBLIC_URL)
  NOOK_ALLOW_LOOPBACK_CLIENTS  true lets http://localhost and other loopback origins sign people in, for nook dev against this server (default false)
  NOOK_ALLOW_GUEST_UPLOADS     true lets visitors who are not signed in upload files to apps (default false)
  NOOK_TRUSTED_PROXY           true when exactly one proxy that appends to X-Forwarded-For sits in front, as Traefik does; rate limits and logs then use the address it adds (default false)
  NOOK_LIMIT_*                 limits: ARTIFACT_BYTES, FILE_BYTES, STORAGE_BYTES_PER_OWNER, APP_ROWS, APP_BYTES, TRANSACTION_MS, REQUEST_BODY_BYTES, ACTION_WORKERS (actions running at once on the whole server, default 8)
  NOOK_WATCHDOG_MS             how long app code may block the server before it is ended to restart (default 60000)

First start only, while no owner account exists:
  NOOK_OWNER_LOGIN             login of the first owner
  NOOK_OWNER_PASSWORD          its password, or NOOK_OWNER_PASSWORD_FILE with a file holding it
`;

/** `nook serve`: runs until SIGTERM or SIGINT, then stops cleanly. */
export async function serveCommand(args: string[]): Promise<void> {
    if (args.includes("--help") || args.includes("-h")) {
        console.log(SERVE_USAGE);
        return;
    }
    if (args.length > 0) {
        throw new Error(`nook serve takes no arguments, got ${args.join(" ")}. It reads its settings from the environment; run nook serve --help to list them.`);
    }
    const stallMs = watchdogMs(process.env);
    const log = createLogger();
    // Warnings written by the server's own code and its dependencies, such as a stored file that cannot be read, belong in the JSON log.
    console.warn = (...args: unknown[]) => log.warn("warning", { detail: format(...args) });
    const running = await startPlatformServer({ config: parseConfig(process.env), log });
    startWatchdog({ stallMs, appName: (appId) => running.services.platform.getApp(appId)?.slug });
    const onSignal = (signal: NodeJS.Signals) => {
        running.services.log.info("received signal", { signal });
        running.stop().then(() => process.exit(0), (error: unknown) => {
            running.services.log.error("stop failed", { error });
            process.exit(1);
        });
    };
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
}
