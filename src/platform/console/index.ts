import type { PlatformModule } from "../module.js";
import { accessRoutes } from "./access.js";
import { appRoutes } from "./apps.js";
import { assetRoute } from "./assets.js";
import { createGuard } from "./guard.js";
import { peopleRoutes } from "./people.js";
import { notFoundPage } from "./shell.js";

/** The web console on the console origin: server-rendered pages over the stores, behind the browser session. It reads apps through `services.appReader`. */
export const consoleModule: PlatformModule = {
    name: "console",
    setup(services) {
        const guard = createGuard(services);
        return {
            routes: { console: [assetRoute, ...appRoutes(services, guard), ...accessRoutes(services, guard), ...peopleRoutes(services, guard)] },
            notFound: { console: notFoundPage }
        };
    }
};
