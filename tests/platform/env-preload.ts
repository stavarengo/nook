// Preloaded after tests/helpers/guard.ts into each `nook serve` child. The guard unsets every NOOK_* variable,
// so the settings travel in PLATFORM_TEST_ENV and are put back here, before the server reads its environment.
// On SIGUSR2 the child writes its live process.env to PLATFORM_TEST_ENV_DUMP, which lets a test see what the
// running server still holds.
import { writeFileSync } from "node:fs";

const settings = process.env.PLATFORM_TEST_ENV;
delete process.env.PLATFORM_TEST_ENV;
if (settings) {
    Object.assign(process.env, JSON.parse(settings) as Record<string, string>);
}
const dumpPath = process.env.PLATFORM_TEST_ENV_DUMP;
if (dumpPath) {
    process.on("SIGUSR2", () => writeFileSync(dumpPath, JSON.stringify(process.env)));
}
