export type TextResponse = Pick<Response, "ok" | "status" | "text"> & {
    body?: ReadableStream<Uint8Array> | null;
    headers?: Pick<Headers, "get">;
};
// Read a fetch-style response body with a byte cap so a misbehaving server
// cannot exhaust memory. Works on a real Response and on the structural
// response the CLI builds from node:http.
export async function readBoundedResponseText(response: TextResponse, maxBytes: number, what: string = "Response"): Promise<string> {
    const tooLarge = () => new Error(`${what} exceeds ${maxBytes} bytes.`);
    const contentLength = Number(response.headers?.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw tooLarge();
    }
    if (!response.body) {
        const body = await response.text();
        if (Buffer.byteLength(body, "utf8") > maxBytes) {
            throw tooLarge();
        }
        return body;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            size += value.byteLength;
            if (size > maxBytes) {
                await reader.cancel("response too large").catch(() => undefined);
                throw tooLarge();
            }
            chunks.push(value);
        }
    }
    finally {
        reader.releaseLock();
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}
