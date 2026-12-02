// Building and checking the deploy artifact, the default app limits, and the
// file names an app directory reserves.
import { NOOK_VERSION } from "../version.js";
export { ARTIFACT_FORMAT, ARTIFACT_MEDIA_TYPE, DEFAULT_APP_LIMITS, SERVER_ENV_LIMITS, byteLength, sha256 } from "./shared.js";
export { NOOK_VERSION };
export { MAX_STABLE_JSON_DEPTH, stableStringify } from "../_core/index.js";
export type { ArtifactFavicon, AppArtifact, AppSchema, MutationDefinition, QueryDefinition, ServerAuth, ServerIr } from "../_core/index.js";
export { NOOK_CONFIG_FILE, SERVER_ENV_FILE } from "./source-scan.js";
export { validateServerEnvPayload, validateServerEnvValues } from "./shared.js";
export { DiagnosticsError, createArtifact, validateDeployPayload } from "./artifact.js";
export { validateArtifact } from "./validate.js";
