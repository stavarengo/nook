// Client-side file storage: upload/delete user files over the server's built-in
// `/storage` HTTP endpoints. A PUBLIC object's `url` is a plain capability URL that
// drops straight into `<img src>` for any visitor; a PRIVATE object's URL must carry
// the viewer's `?nook_token=` to read, so this module only covers writes.
import { accountTokenNeedsRefresh, ensureAuthInitialized, refreshAccountTokenIfNeeded } from "./auth.js";
import { basePath, canAccessApp, currentGuestName, getAuth, storedAuthToken } from "./internal.js";
function storageRequestUrl(path: string, params: Record<string, string> = {}) {
    const url = new URL(`${window.location.origin}${basePath()}${path}`);
    for (const [name, value] of Object.entries(params)) {
        url.searchParams.set(name, value);
    }
    const guestName = currentGuestName();
    if (guestName !== null) {
        url.searchParams.set("nook_guest", guestName);
    }
    return url.toString();
}
async function storageAuth() {
    await ensureAuthInitialized();
    if (accountTokenNeedsRefresh()) {
        const userId = getAuth().userId;
        // Waits only when the token has expired.
        await refreshAccountTokenIfNeeded();
        // Another tab can switch accounts while the refresh runs.
        if (getAuth().userId !== userId) {
            throw new Error("The session changed. Try the storage request again.");
        }
    }
    const auth = getAuth();
    if (!canAccessApp() || auth.userId === null) {
        throw new Error(getAuth().error ?? "Sign in before using this app.");
    }
    const token = storedAuthToken();
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    return { headers, userId: auth.userId };
}
function assertStorageIdentity(userId: string) {
    if (!canAccessApp() || getAuth().userId !== userId) {
        throw new Error("The session changed. Try the storage request again.");
    }
}
async function failStorage(response: Response): Promise<never> {
    let code = "unavailable";
    let message = `Storage request failed (${response.status}).`;
    try {
        const body = (await response.json()) as {
            error?: {
                code?: unknown;
                message?: unknown;
            };
        };
        if (body.error) {
            code = typeof body.error.code === "string" ? body.error.code : code;
            message = typeof body.error.message === "string" ? body.error.message : message;
        }
    }
    catch {
        // Non-JSON error body; keep the status-based defaults.
    }
    throw Object.assign(new Error(message), { code, status: response.status });
}
export type UploadedObject = {
    contentType: string;
    key: string;
    size: number;
    url: string;
};
export type StorageClient = {
    upload(file: Blob, options?: {
        public?: boolean;
    }): Promise<UploadedObject>;
    delete(key: string): Promise<void>;
};
export const storage: StorageClient = {
    async upload(file, options = {}) {
        const { headers, userId } = await storageAuth();
        assertStorageIdentity(userId);
        const response = await fetch(storageRequestUrl("/storage", options.public ? { public: "true" } : {}), {
            body: file,
            credentials: "same-origin",
            headers: { ...headers, ...(file.type ? { "Content-Type": file.type } : {}) },
            method: "POST"
        });
        assertStorageIdentity(userId);
        if (!response.ok) {
            return failStorage(response);
        }
        const object = (await response.json()) as UploadedObject;
        assertStorageIdentity(userId);
        return object;
    },
    async delete(key) {
        if (typeof key !== "string" || !/^(?:public|private)\/[0-9a-f]{32}$/u.test(key)) {
            throw new Error("Invalid storage key. Use the key returned by storage.upload().");
        }
        const { headers, userId } = await storageAuth();
        assertStorageIdentity(userId);
        const response = await fetch(storageRequestUrl(`/storage/${key}`), {
            credentials: "same-origin",
            headers,
            method: "DELETE"
        });
        assertStorageIdentity(userId);
        if (!response.ok && response.status !== 404) {
            await failStorage(response);
        }
    }
};
