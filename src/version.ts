import manifest from "../package.json" with { type: "json" };

export const NOOK_VERSION: string = manifest.version;
