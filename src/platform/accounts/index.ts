import type { PlatformModule } from "../module.js";
import { controlRoutes } from "./control.js";
import { signInRoutes } from "./sign-in.js";
import { createSignInTokens } from "./tokens.js";

const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** People and their credentials: the sign-in service with its pages, and the account half of the control API. */
export const accountsModule: PlatformModule = {
    name: "accounts",
    setup(services) {
        const tokens = createSignInTokens(services);
        const control = controlRoutes(services);
        const prune = () => {
            try {
                const now = Date.now();
                const deleted = services.identity.deleteExpired(now) + services.platform.deleteExpiredCliSignIns(now);
                if (deleted > 0) {
                    services.log.info("deleted expired sessions, codes and CLI sign-ins", { deleted });
                }
            }
            catch (error) {
                services.log.error("deleting expired sign-in records failed", { error });
            }
        };
        prune();
        const timer = setInterval(prune, PRUNE_EVERY_MS);
        timer.unref();
        return {
            routes: { signIn: [...signInRoutes(services, tokens), ...control.signIn], api: control.api },
            signIn: tokens.service,
            close: () => clearInterval(timer)
        };
    }
};
