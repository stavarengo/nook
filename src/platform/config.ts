import { resolve } from "node:path";
import { MAX_SUBSCRIPTIONS_PER_CONNECTION } from "../_core/index.js";

export type OriginName = "console" | "api" | "signIn";

export type PlatformLimits = {
    artifactBytes: number;
    fileBytes: number;
    storageBytesPerOwner: number;
    appRows: number;
    appBytes: number;
    transactionMs: number;
    requestBodyBytes: number;
    actionWorkers: number;
    connections: number;
    connectionsPerAddress: number;
    subscriptionsPerConnection: number;
};

export type PlatformConfig = {
    origins: Record<OriginName, string>;
    appUrlTemplate: AppUrlTemplate;
    dataDir: string;
    port: number;
    limits: PlatformLimits;
    /** Lets loopback origins sign people in, for `nook dev` on a laptop against this server. */
    allowLoopbackClients: boolean;
    /** Lets a guest session upload files. Off, an upload needs a signed-in person. */
    allowGuestUploads: boolean;
    /** The server sits behind exactly one trusted proxy, so the client address is the last X-Forwarded-For entry. Used for rate limits and logs only. */
    trustedProxy: boolean;
};

export const DEFAULT_LIMITS: PlatformLimits = {
    artifactBytes: 16 * 1024 * 1024,
    fileBytes: 25 * 1024 * 1024,
    storageBytesPerOwner: 10 * 1024 * 1024 * 1024,
    appRows: 1_000_000,
    appBytes: 1024 * 1024 * 1024,
    transactionMs: 5000,
    requestBodyBytes: 64 * 1024,
    actionWorkers: 8,
    connections: 1000,
    connectionsPerAddress: 100,
    subscriptionsPerConnection: MAX_SUBSCRIPTIONS_PER_CONNECTION
};

const limitVariables: Record<keyof PlatformLimits, string> = {
    artifactBytes: "NOOK_LIMIT_ARTIFACT_BYTES",
    fileBytes: "NOOK_LIMIT_FILE_BYTES",
    storageBytesPerOwner: "NOOK_LIMIT_STORAGE_BYTES_PER_OWNER",
    appRows: "NOOK_LIMIT_APP_ROWS",
    appBytes: "NOOK_LIMIT_APP_BYTES",
    transactionMs: "NOOK_LIMIT_TRANSACTION_MS",
    requestBodyBytes: "NOOK_LIMIT_REQUEST_BODY_BYTES",
    actionWorkers: "NOOK_LIMIT_ACTION_WORKERS",
    connections: "NOOK_LIMIT_CONNECTIONS",
    connectionsPerAddress: "NOOK_LIMIT_CONNECTIONS_PER_ADDRESS",
    subscriptionsPerConnection: "NOOK_LIMIT_SUBSCRIPTIONS_PER_CONNECTION"
};

/** A start-up refusal. `variable` names the setting the operator has to fix. */
export class ConfigError extends Error {
    readonly variable: string;
    constructor(variable: string, message: string) {
        super(`${variable} ${message}`);
        this.name = "ConfigError";
        this.variable = variable;
    }
}

const SLOT = "{app}";
// A label that cannot occur in a real template, so its position marks the slot after URL parsing.
const SLOT_MARKER = "nookappslot0";
export const APP_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export type AppUrlTemplate = {
    template: string;
    /** The app origin for a slug, for example `https://notes-nook.example.test`. */
    originFor(slug: string): string;
    /** The slug a request host belongs to, or null. `host` is a Host header value, port included. */
    slugFromHost(host: string): string | null;
};

function parseBareHttpsOrigin(variable: string, value: string, example: string): URL {
    let url: URL;
    try {
        url = new URL(value);
    }
    catch {
        throw new ConfigError(variable, `is not a URL: ${JSON.stringify(value)}. Set it to a bare https origin, for example ${example}.`);
    }
    if (url.protocol !== "https:") {
        throw new ConfigError(variable, `must use https, got ${JSON.stringify(value)}. The proxy in front of nook terminates TLS; set the public address, for example ${example}.`);
    }
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || /[?#]/.test(value)) {
        throw new ConfigError(variable, `must be a bare origin with no path, query, fragment or credentials, got ${JSON.stringify(value)}. For example ${example}.`);
    }
    return url;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseAppUrlTemplate(variable: string, value: string): AppUrlTemplate {
    const example = "https://{app}-nook.example.test";
    if (value.split(SLOT).length !== 2) {
        throw new ConfigError(variable, `must contain ${SLOT} exactly once, got ${JSON.stringify(value)}. For example ${example}.`);
    }
    const url = parseBareHttpsOrigin(variable, value.replace(SLOT, SLOT_MARKER), example);
    const [firstLabel, ...rest] = url.hostname.split(".");
    if (!firstLabel.includes(SLOT_MARKER) || rest.join(".").includes(SLOT_MARKER) || rest.length < 1) {
        throw new ConfigError(variable, `must put ${SLOT} in the first label of the host name, so one wildcard certificate covers every app, got ${JSON.stringify(value)}. For example ${example}.`);
    }
    const [prefix, suffix] = url.host.split(SLOT_MARKER);
    const hostPattern = new RegExp(`^${escapeRegExp(prefix)}([a-z0-9-]+)${escapeRegExp(suffix)}$`);
    return {
        template: `https://${prefix}${SLOT}${suffix}`,
        originFor(slug) {
            if (!APP_SLUG_PATTERN.test(slug)) {
                throw new Error(`Invalid app slug ${JSON.stringify(slug)}.`);
            }
            return `https://${prefix}${slug}${suffix}`;
        },
        slugFromHost(host) {
            const slug = hostPattern.exec(host.toLowerCase())?.[1];
            return slug && APP_SLUG_PATTERN.test(slug) ? slug : null;
        }
    };
}

function readOrigin(env: NodeJS.ProcessEnv, variable: string, fallback?: string): string {
    const value = env[variable]?.trim() || fallback;
    if (!value) {
        throw new ConfigError(variable, "is required. Set it to the public https origin of the nook console, for example https://nook.example.test.");
    }
    return parseBareHttpsOrigin(variable, value, "https://nook.example.test").origin;
}

function readWholeNumber(env: NodeJS.ProcessEnv, variable: string, fallback: number, minimum: number, maximum: number): number {
    const raw = env[variable]?.trim();
    if (!raw) {
        return fallback;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new ConfigError(variable, `must be a whole number from ${minimum} through ${maximum}, got ${JSON.stringify(raw)}.`);
    }
    return value;
}

function readFlag(env: NodeJS.ProcessEnv, variable: string): boolean {
    const raw = env[variable]?.trim().toLowerCase();
    if (!raw || raw === "false" || raw === "0") {
        return false;
    }
    if (raw === "true" || raw === "1") {
        return true;
    }
    throw new ConfigError(variable, `must be true or false, got ${JSON.stringify(env[variable])}.`);
}

/** Reads every setting `nook serve` takes, or throws a ConfigError naming the first bad one. Touches nothing on disk. */
export function parseConfig(env: NodeJS.ProcessEnv): PlatformConfig {
    const consoleOrigin = readOrigin(env, "NOOK_PUBLIC_URL");
    const origins: Record<OriginName, string> = {
        console: consoleOrigin,
        api: readOrigin(env, "NOOK_CONTROL_API_URL", consoleOrigin),
        signIn: readOrigin(env, "NOOK_SIGN_IN_URL", consoleOrigin)
    };
    const rawTemplate = env.NOOK_APP_URL_TEMPLATE?.trim();
    if (!rawTemplate) {
        throw new ConfigError("NOOK_APP_URL_TEMPLATE", "is required. Set it to the app address with {app} in the first label, for example https://{app}-nook.example.test.");
    }
    const appUrlTemplate = parseAppUrlTemplate("NOOK_APP_URL_TEMPLATE", rawTemplate);
    const originVariables: Record<OriginName, string> = { console: "NOOK_PUBLIC_URL", api: "NOOK_CONTROL_API_URL", signIn: "NOOK_SIGN_IN_URL" };
    for (const name of ["console", "api", "signIn"] as const) {
        const slug = appUrlTemplate.slugFromHost(new URL(origins[name]).host);
        if (slug !== null) {
            throw new ConfigError("NOOK_APP_URL_TEMPLATE", `can produce the platform origin ${origins[name]} (from ${originVariables[name]}) for an app named ${JSON.stringify(slug)}. Choose a template whose addresses can never equal a platform address, for example https://{app}-nook.example.test.`);
        }
    }
    const limits = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(limitVariables) as (keyof PlatformLimits)[]) {
        limits[key] = readWholeNumber(env, limitVariables[key], DEFAULT_LIMITS[key], 1, Number.MAX_SAFE_INTEGER);
    }
    return {
        origins,
        appUrlTemplate,
        dataDir: resolve(env.NOOK_DATA_DIR?.trim() || "/data"),
        port: readWholeNumber(env, "NOOK_PORT", 8080, 0, 65535),
        limits,
        allowLoopbackClients: readFlag(env, "NOOK_ALLOW_LOOPBACK_CLIENTS"),
        allowGuestUploads: readFlag(env, "NOOK_ALLOW_GUEST_UPLOADS"),
        trustedProxy: readFlag(env, "NOOK_TRUSTED_PROXY")
    };
}
