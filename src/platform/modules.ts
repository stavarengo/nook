import { accountsModule } from "./accounts/index.js";
import { appsModule } from "./apps/module.js";
import { consoleModule } from "./console/index.js";
import type { PlatformModule } from "./module.js";

// Every unit that adds routes or serves apps registers its module here, one entry each.
export const platformModules: PlatformModule[] = [
    accountsModule,
    appsModule,
    consoleModule
];
