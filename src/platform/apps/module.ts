import type { PlatformModule } from "../module.js";
import { whenStuck } from "../watchdog.js";
import { AppHostService, type DeployStep } from "./host.js";
import { createAppReader } from "./reader.js";
import { appRoutes } from "./routes.js";

/** Deployed apps: the app host on every app hostname, and the app half of the control API, over the storage in `services.apps`. */
/** `providers` are the sign-in providers whose tokens apps accept, `local` unless given. */
export function createAppsModule(options: { afterDeployStep?: (step: DeployStep) => void; providers?: readonly string[] } = {}): PlatformModule {
    return {
        name: "apps",
        async setup(services) {
            const { databases: store, files, artifacts, logs: appLogs } = services.apps;
            const host = new AppHostService({ services, store, files, artifacts, appLogs, providers: options.providers ?? ["local"], afterDeployStep: options.afterDeployStep });
            // Written on the stuck thread just before the watchdog ends the process, so the reason is in the app's log after the restart.
            const forgetStuck = whenStuck((report) => {
                if (report.appId) {
                    appLogs.append(report.appId, {
                        at: new Date().toISOString(),
                        level: "error",
                        message: `The server was restarted because ${report.handler ?? "this app's code"} ran for ${Math.round(report.stalledMs / 1000)} s without returning.`,
                        data: { handler: report.handler, stalledMs: report.stalledMs }
                    });
                }
            });
            // App code that leaves a database call un-awaited gets a rejection after its handler ends.
            // Without a handler, Node would end the whole server for it.
            const onRejection = (reason: unknown) => services.log.error("unhandled rejection in app code", { error: reason });
            process.on("unhandledRejection", onRejection);
            try {
                await host.start();
            }
            catch (error) {
                process.off("unhandledRejection", onRejection);
                forgetStuck();
                await host.close();
                throw error;
            }
            return {
                appHost: host,
                routes: { api: appRoutes(services, host, files) },
                appReader: createAppReader({ host, store, files, logsDir: services.paths.logs }),
                // The host's own check runs again on a principal that stands for the signed-in owner, with no credential behind it.
                setAppStatus: (owner, appId, action) => host.setStatus({ accountId: owner.id, login: owner.login, role: owner.role, credentialId: "", kind: "session", appId: null }, appId, action),
                close() {
                    process.off("unhandledRejection", onRejection);
                    forgetStuck();
                }
            };
        }
    };
}

export const appsModule: PlatformModule = createAppsModule();
