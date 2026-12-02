// `nook serve` with one difference: it kills itself with SIGKILL right after the deploy step named by
// APPS_TEST_KILL_AFTER, the way a power cut or the OOM killer would stop it.
import { createAppsModule } from "../../dist/platform/apps/module.js";
import { parseConfig } from "../../dist/platform/config.js";
import { startPlatformServer } from "../../dist/platform/serve.js";

const killAfter = process.env.APPS_TEST_KILL_AFTER;

await startPlatformServer({
    config: parseConfig(process.env),
    modules: [createAppsModule({
        afterDeployStep(step) {
            if (step === killAfter) {
                process.kill(process.pid, "SIGKILL");
            }
        }
    })]
});
