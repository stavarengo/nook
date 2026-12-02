import { deleteStorageObject, appStorageObjectKey, type StorageProvider } from "../../storage.js";
import { authenticateBearer, noPrincipalReason, type Principal } from "../credentials.js";
import { HttpError, json, readJson } from "../http.js";
import type { PlatformServices, Route, RouteContext } from "../module.js";
import type { AppRecord } from "../stores.js";
import type { AppHostService } from "./host.js";

/** Who is calling, refused unless an owner holds the credential. Never reads a cookie. */
export function ownerPrincipal(services: PlatformServices, context: RouteContext): Principal {
    const authorization = context.request.headers.get("authorization");
    const principal = authenticateBearer(services, authorization);
    if (!principal) {
        throw new HttpError(401, noPrincipalReason(services.platform, authorization));
    }
    if (principal.role !== "owner") {
        throw new HttpError(403, "Only an owner account can manage apps.");
    }
    return principal;
}

export function appView(services: PlatformServices, app: AppRecord): Record<string, unknown> {
    return {
        appId: app.id,
        name: app.name,
        slug: app.slug,
        status: app.status,
        url: services.config.appUrlTemplate.originFor(app.slug),
        artifactHash: app.activeVersion,
        createdAt: new Date(app.createdAt).toISOString(),
        updatedAt: new Date(app.updatedAt).toISOString()
    };
}

/** The app half of the control API, on the API origin. */
export function appRoutes(services: PlatformServices, host: AppHostService, files: StorageProvider): Route[] {
    const template = services.config.appUrlTemplate;
    // An extra hostname must fit the app URL template, so it is another slug in the {app} slot.
    const aliasSlug = (hostname: unknown): string => {
        const slug = typeof hostname === "string" ? template.slugFromHost(hostname.trim().toLowerCase().replace(/\.$/, "")) : null;
        if (slug === null) {
            throw new HttpError(400, `${JSON.stringify(hostname)} is not a hostname this server can serve. App hostnames follow ${template.template}, for example ${new URL(template.originFor("notes")).host}.`);
        }
        return slug;
    };
    // An artifact carries the server bundle in base64, and the client bundle travels beside it.
    const deployBodyBytes = services.config.limits.artifactBytes * 2 + 1024 * 1024;
    // Who may send the deploy is settled from the headers, before up to deployBodyBytes are read.
    const admitDeploy = (context: RouteContext, appId: string | null) => {
        host.deployableApp(ownerPrincipal(services, context), appId);
    };
    const deployed = async (context: RouteContext, appId: string | null) => {
        const principal = ownerPrincipal(services, context);
        const { app } = await host.deploy(principal, appId, await readJson(context.request));
        return json(appView(services, app), { status: appId === null ? 201 : 200 });
    };
    const status = (action: "archive" | "restore" | "terminate"): Route => ({
        method: "POST",
        path: `/v1/me/apps/{id}/${action}`,
        async handler(context) {
            const app = await host.setStatus(ownerPrincipal(services, context), context.params.id, action);
            return json({ appId: app.id, status: app.status });
        }
    });
    return [
        { method: "POST", path: "/v1/apps", maxBodyBytes: deployBodyBytes, admit: (context) => admitDeploy(context, null), handler: (context) => deployed(context, null) },
        { method: "PUT", path: "/v1/apps/{id}", maxBodyBytes: deployBodyBytes, admit: (context) => admitDeploy(context, context.params.id), handler: (context) => deployed(context, context.params.id) },
        {
            method: "GET",
            path: "/v1/apps/{id}",
            handler(context) {
                return json(appView(services, host.manageableApp(ownerPrincipal(services, context), context.params.id)));
            }
        },
        {
            method: "GET",
            path: "/v1/me/apps",
            handler(context) {
                const principal = ownerPrincipal(services, context);
                const apps = services.platform.listApps(principal.accountId).filter((app) => principal.appId === null || principal.appId === app.id);
                return json({ apps: apps.map((app) => appView(services, app)) });
            }
        },
        status("archive"),
        status("restore"),
        status("terminate"),
        {
            method: "DELETE",
            path: "/v1/me/apps/{id}/storage/{visibility}/{objectId}",
            async handler(context) {
                const app = host.manageableApp(ownerPrincipal(services, context), context.params.id);
                const { visibility, objectId } = context.params;
                if ((visibility !== "public" && visibility !== "private") || !/^[0-9a-f]{32}$/.test(objectId)) {
                    throw new HttpError(400, "A storage key looks like public/<32 hex characters> or private/<32 hex characters>.");
                }
                const key = appStorageObjectKey(app.ownerId, app.id, visibility, objectId);
                const head = await files.head(key);
                if (!head) {
                    throw new HttpError(404, `No file ${visibility}/${objectId} in app ${app.id}.`);
                }
                await deleteStorageObject(files, key);
                return json({ deleted: true, appId: app.id, key: `${visibility}/${objectId}` });
            }
        },
        {
            method: "GET",
            path: "/v1/apps/{id}/domains",
            handler(context) {
                const app = host.manageableApp(ownerPrincipal(services, context), context.params.id);
                return json({ appId: app.id, domains: host.domains(app) });
            }
        },
        {
            method: "POST",
            path: "/v1/apps/{id}/domains",
            async handler(context) {
                const app = host.manageableApp(ownerPrincipal(services, context), context.params.id);
                const body = await readJson(context.request) as { hostname?: unknown } | null;
                const slug = aliasSlug(body?.hostname);
                if (app.status === "terminated") {
                    throw new HttpError(409, `App ${app.id} was terminated, so it takes no new hostnames.`);
                }
                if (!services.platform.addAppAlias(app.id, slug)) {
                    throw new HttpError(409, `${new URL(template.originFor(slug)).host} already serves an app.`, { suggestion: "Pick another name for the {app} part of the hostname." });
                }
                const url = template.originFor(slug);
                return json({ appId: app.id, hostname: new URL(url).host, url }, { status: 201 });
            }
        },
        {
            method: "DELETE",
            path: "/v1/apps/{id}/domains/{hostname}",
            handler(context) {
                const app = host.manageableApp(ownerPrincipal(services, context), context.params.id);
                const slug = aliasSlug(context.params.hostname);
                if (slug === app.slug) {
                    throw new HttpError(409, "That is the app's own address, which stays while the app exists.");
                }
                if (!services.platform.removeAppAlias(app.id, slug)) {
                    throw new HttpError(404, `App ${app.id} has no hostname ${context.params.hostname}.`);
                }
                return json({ appId: app.id, hostname: new URL(template.originFor(slug)).host });
            }
        }
    ];
}
