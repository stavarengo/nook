import assert from "node:assert/strict";
import { test } from "node:test";
import { readBoundedResponseText, type TextResponse } from "../../dist/response-body.js";

function chunked(chunks: number[][], onCancel?: (reason: unknown) => void): ReadableStream<Uint8Array> {
    let index = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = chunks[index];
            index += 1;
            if (chunk) controller.enqueue(new Uint8Array(chunk));
            else controller.close();
        },
        cancel(reason) { onCancel?.(reason); }
    });
}

function structural(options: { body?: ReadableStream<Uint8Array>; text?: string; contentLength?: string }): TextResponse & { textCalls: number } {
    const response = {
        ok: true,
        status: 200,
        textCalls: 0,
        body: options.body ?? null,
        headers: new Headers(options.contentLength === undefined ? {} : { "content-length": options.contentLength }),
        async text() {
            response.textCalls += 1;
            return options.text ?? "";
        }
    };
    return response;
}

test("a real Response is read through its stream", async () => {
    assert.equal(await readBoundedResponseText(new Response("hello"), 5), "hello");
    await assert.rejects(readBoundedResponseText(new Response("hello!"), 5), { message: "Response exceeds 5 bytes." });
});

test("a content-length above the cap fails before the body is read", async () => {
    const response = structural({ text: "12345", contentLength: "5" });
    await assert.rejects(readBoundedResponseText(response, 4, "Manifest"), { message: "Manifest exceeds 4 bytes." });
    assert.equal(response.textCalls, 0);
    const unparsable = structural({ text: "ok", contentLength: "lots" });
    assert.equal(await readBoundedResponseText(unparsable, 4), "ok");
});

test("a response without a body stream is capped by UTF-8 bytes of its text", async () => {
    assert.equal(await readBoundedResponseText(structural({ text: "héllo" }), 6), "héllo");
    await assert.rejects(readBoundedResponseText(structural({ text: "héllo" }), 5), { message: "Response exceeds 5 bytes." });
    assert.equal(await readBoundedResponseText({ ok: true, status: 200, text: async () => "no headers" }, 10), "no headers");
});

test("a stream over the cap is cancelled and its lock released", async () => {
    let reason: unknown;
    const body = chunked([[1, 2], [3, 4], [5]], (value) => { reason = value; });
    await assert.rejects(readBoundedResponseText(structural({ body }), 4, "Upload"), { message: "Upload exceeds 4 bytes." });
    assert.equal(reason, "response too large");
    assert.equal(body.locked, false);
});

test("a stream at the cap decodes characters split across chunks", async () => {
    const body = chunked([[0x61, 0xc3], [0xa9, 0x62]]);
    assert.equal(await readBoundedResponseText(structural({ body }), 4), "aéb");
    assert.equal(body.locked, false);
});

test("invalid UTF-8 in a stream throws a TypeError", async () => {
    await assert.rejects(readBoundedResponseText(structural({ body: chunked([[0xff]]) }), 4), TypeError);
});
