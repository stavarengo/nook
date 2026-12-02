import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isLocalHostname } from "./control-api.js";
const execFileAsync = promisify(execFile);
function browserOpenInvocation(url: string): { command: string; args: string[] } {
    if (process.platform === "darwin") {
        return { command: "open", args: [url] };
    }
    if (process.platform === "win32") {
        return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
    }
    return { command: "xdg-open", args: [url] };
}
/** Whether `url` is an address the CLI hands to the system's opener: https, or http on this machine, with no credentials. Anything else could start another program or open a local file. */
export function isBrowsableUrl(url: string): boolean {
    const parsed = URL.parse(url);
    return parsed !== null && !parsed.username && !parsed.password
        && (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLocalHostname(parsed.hostname)));
}
export async function openUrlInBrowser(url: string): Promise<void> {
    if (!isBrowsableUrl(url)) {
        throw new Error("nook opens only https addresses, or http addresses on this machine, with no credentials in them.");
    }
    const invocation = browserOpenInvocation(url);
    await execFileAsync(invocation.command, invocation.args, { windowsHide: true });
}
