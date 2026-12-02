import { boolean, number, serializeSchema, string, table, userId } from "../../dist/database/index.js";
import type { DatabaseManifest, Row, Schema } from "../../dist/database/index.js";

export function tasksSchema(): Schema {
    return {
        tasks: table({
            title: string(),
            priority: number(),
            done: boolean().default(false),
            owner: userId().optional()
        })
            .index("by_priority", ["priority"])
            .index("by_done_priority", ["done", "priority"])
            .index("by_owner", ["owner"])
    };
}

export function manifestOf(schema: Schema, schemaHash: string = "sha256:test"): DatabaseManifest {
    return { apiVersion: 1, indexCodecVersion: 1, schema: serializeSchema(schema), schemaHash };
}

export function priorities(rows: Row[]): unknown[] {
    return rows.map((row) => row.priority);
}

export async function rejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
    let caught: unknown;
    try {
        await promise;
    }
    catch (error) {
        caught = error;
    }
    if (!(caught instanceof Error)) {
        throw new Error(`Expected a rejection with "${message}", got ${caught === undefined ? "a resolution" : String(caught)}.`);
    }
    if (caught.message !== message) {
        throw new Error(`Expected "${message}", got "${caught.message}".`);
    }
}
