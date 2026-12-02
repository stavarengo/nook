// `nook dev` entry point. The server and its helpers live in ./dev/.
import { positionals, readArg, readNumberArg, resolveAppDir } from "./args.js";
import { startDevServer } from "./dev/server.js";
export { sendJson, startDevServer } from "./dev/server.js";
export { createEndpointRequest, endpointStatus, headersFromNodeRequest, headersToObject, normalizeEndpointResponse, readRequestBody, sanitizeEndpointResponseHeaders, sendEndpointResponse } from "./dev/http-adapters.js";
export { html, isClientShellRequest, isReservedClientShellPath, wantsHtml } from "./dev/shell.js";
export async function dev(args: string[]): Promise<void> {
    const [appArg] = positionals(args);
    const port = readNumberArg(args, "--port", 3000, { allowZero: true });
    const host = readArg(args, "--host");
    // The id names the build directory, so two servers that can run at once
    // must not share it. Port 0 means "any free port". A custom host can
    // share a port with a server on another address.
    const appId = port === 0 ? `dev-pid-${process.pid}` : host ? `dev-${host.replace(/[^a-z0-9]/gi, "_")}-${port}` : `dev-${port}`;
    await startDevServer({
        appDir: resolveAppDir(appArg),
        host,
        port,
        appId
    });
}
