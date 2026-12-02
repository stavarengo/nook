import assert from "node:assert/strict";
import { test } from "node:test";
import { cliCommand } from "../../dist/command.js";

test("the command name", () => {
    assert.equal(cliCommand, "nook");
});

test("app-types emits no runtime exports", async () => {
    assert.deepEqual(Object.keys(await import("../../dist/app-types.js")), []);
});
