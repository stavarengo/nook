import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stableStringify, type AppArtifact } from "../../_core/index.js";
import { unknownArtifactField } from "../../artifact/validate.js";
import { sha256 } from "../../artifact/shared.js";

/** One deployed version on disk: `<root>/<app id>/<content hash>/`. */
export type StoredArtifact = {
    /** The artifact's content hash, `sha256:<hex>`. */
    version: string;
    artifact: AppArtifact;
    clientBundle: Buffer;
    /** The server bundle as a module file, for import and for the action worker. */
    serverPath: string;
};

/** A version written to a staging directory and not yet placed under its app. */
export type StagedArtifact = {
    version: string;
    artifact: AppArtifact;
    clientBundle: Buffer;
    serverPath: string;
    dir: string;
};

const ARTIFACT_FILE = "artifact.json";
const CLIENT_FILE = "client.js";
const SERVER_FILE = "server.mjs";
const STAGING_DIR = ".staging";

function syncPath(path: string): void {
    const fd = openSync(path, "r");
    try {
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
}

function writeDurably(path: string, data: string | Buffer): void {
    writeFileSync(path, data, { mode: 0o600 });
    syncPath(path);
}

function hexOf(version: string): string {
    const match = /^sha256:([0-9a-f]{64})$/.exec(version);
    if (!match) {
        throw new Error(`Not an artifact version: ${JSON.stringify(version)}.`);
    }
    return match[1];
}

/**
 * Deployed artifacts, content-addressed per app. A version is written whole to a
 * staging directory, synced, and renamed into place, so a crash leaves either no
 * version or a complete one.
 */
export class ArtifactStore {
    constructor(readonly root: string) {}

    /** Removes staging directories a crash left behind. Call before the first `stage`. */
    clearStaging(): void {
        rmSync(join(this.root, STAGING_DIR), { force: true, recursive: true });
    }

    stage(input: { artifact: AppArtifact; artifactHash: string; clientBundle: Buffer }): StagedArtifact {
        const staging = join(this.root, STAGING_DIR);
        mkdirSync(staging, { recursive: true, mode: 0o700 });
        const dir = join(staging, randomBytes(12).toString("hex"));
        mkdirSync(dir, { mode: 0o700 });
        try {
            const server = Buffer.from(input.artifact.server.source.bundle, "base64");
            writeDurably(join(dir, ARTIFACT_FILE), stableStringify(input.artifact) ?? "");
            writeDurably(join(dir, CLIENT_FILE), input.clientBundle);
            writeDurably(join(dir, SERVER_FILE), server);
            syncPath(dir);
        }
        catch (error) {
            rmSync(dir, { force: true, recursive: true });
            throw error;
        }
        return { version: input.artifactHash, artifact: input.artifact, clientBundle: input.clientBundle, serverPath: join(dir, SERVER_FILE), dir };
    }

    discard(staged: StagedArtifact): void {
        rmSync(staged.dir, { force: true, recursive: true });
    }

    /** Moves a staged version under its app, or drops it when that version is already there. Durable on return. */
    place(appId: string, staged: StagedArtifact): StoredArtifact {
        const appDir = join(this.root, appId);
        const created = !existsSync(appDir);
        mkdirSync(appDir, { recursive: true, mode: 0o700 });
        if (created) {
            syncPath(this.root);
        }
        const target = join(appDir, hexOf(staged.version));
        if (existsSync(target)) {
            this.discard(staged);
        }
        else {
            renameSync(staged.dir, target);
            syncPath(appDir);
            syncPath(join(this.root, STAGING_DIR));
        }
        return { version: staged.version, artifact: staged.artifact, clientBundle: staged.clientBundle, serverPath: join(target, SERVER_FILE) };
    }

    /** Reads a placed version back and checks that it, its client bundle and the server file the runtime imports are the ones its hash names. */
    get(appId: string, version: string): StoredArtifact {
        const dir = join(this.root, appId, hexOf(version));
        const text = readFileSync(join(dir, ARTIFACT_FILE), "utf8");
        const artifact = JSON.parse(text) as AppArtifact;
        const unknown = unknownArtifactField(artifact);
        if (unknown !== undefined) {
            throw new Error(`Unknown artifact field: ${JSON.stringify(unknown)}. Deploy the app again.`);
        }
        const clientBundle = readFileSync(join(dir, CLIENT_FILE));
        if (sha256(text) !== version || sha256(clientBundle) !== artifact.client.bundleHash || sha256(readFileSync(join(dir, SERVER_FILE))) !== artifact.server.source.bundleHash) {
            throw new Error(`The stored artifact ${version} of app ${appId} does not match its hash. Deploy the app again.`);
        }
        return { version, artifact, clientBundle, serverPath: join(dir, SERVER_FILE) };
    }
}
