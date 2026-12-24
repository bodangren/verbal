// @vitest-environment node
import { constants } from "node:buffer";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { PayloadTooLargeError, readJsonBody, sendJson } from "./http";

function bodyRequest(chunks: Buffer[], headers: Record<string, string> = {}) {
  const request = Readable.from(chunks) as unknown as IncomingMessage;
  Object.assign(request, { headers });
  return request;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

describe("readJsonBody", () => {
  it("parses a body within the limit", async () => {
    const request = bodyRequest([Buffer.from('{"a":'), Buffer.from("1}")]);

    expect(await readJsonBody(request, 1024)).toEqual({ a: 1 });
  });

  it("accepts a streamed body exactly at the limit", async () => {
    const chunk = Buffer.from(`{"text":"${"x".repeat(20)}"}`);
    const request = bodyRequest([chunk]);

    expect(await readJsonBody(request, chunk.length)).toEqual({ text: "x".repeat(20) });
  });

  it("accepts a declared body exactly at the limit", async () => {
    const chunk = Buffer.from('{"a":1}');
    const request = bodyRequest([chunk], { "content-length": String(chunk.length) });

    expect(await readJsonBody(request, chunk.length)).toEqual({ a: 1 });
  });

  it("rejects a declared body one byte above the limit without reading it", async () => {
    let read = false;
    const request = new Readable({
      read() {
        read = true;
        this.push(null);
      },
    }) as unknown as IncomingMessage;
    Object.assign(request, { headers: { "content-length": "11" } });

    await expect(readJsonBody(request, 10)).rejects.toMatchObject({ status: 413 });
    expect(read).toBe(false);
  });

  it("accepts a pre-parsed body exactly at the limit", async () => {
    const request = bodyRequest([]);
    Object.assign(request, { body: "a".repeat(1024) });

    expect(await readJsonBody(request, 1024)).toBe("a".repeat(1024));
  });

  it("rejects a streamed body above the limit before it reads the whole body", async () => {
    let pulled = 0;
    const chunks = Array.from({ length: 10 }, () => Buffer.alloc(1024, 0x20));
    const request = Readable.from(
      (async function* () {
        for (const chunk of chunks) {
          pulled += 1;
          yield chunk;
        }
      })(),
    ) as unknown as IncomingMessage;
    Object.assign(request, { headers: {} });

    await expect(readJsonBody(request, 4 * 1024)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(pulled).toBeLessThan(chunks.length);
  });

  it("rejects a declared content-length above the limit without reading the body", async () => {
    let read = false;
    const request = new Readable({
      read() {
        read = true;
        this.push(null);
      },
    }) as unknown as IncomingMessage;
    Object.assign(request, { headers: { "content-length": "99999" } });

    await expect(readJsonBody(request, 1024)).rejects.toMatchObject({ status: 413 });
    expect(read).toBe(false);
  });

  it("returns a pre-parsed object body within the limit", async () => {
    const request = bodyRequest([]);
    Object.assign(request, { body: { a: 1 } });

    expect(await readJsonBody(request, 1024)).toEqual({ a: 1 });
  });

  it("rejects a pre-parsed object body above the limit", async () => {
    const request = bodyRequest([]);
    Object.assign(request, { body: { text: "x".repeat(2048) } });

    await expect(readJsonBody(request, 1024)).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it("measures a pre-parsed string body in bytes", async () => {
    const within = bodyRequest([]);
    Object.assign(within, { body: "é".repeat(100) });
    const above = bodyRequest([]);
    Object.assign(above, { body: "é".repeat(600) });

    expect(await readJsonBody(within, 256)).toBe("é".repeat(100));
    await expect(readJsonBody(above, 1024)).rejects.toMatchObject({ status: 413 });
  });

  it("measures a pre-parsed Buffer body in bytes", async () => {
    const within = bodyRequest([]);
    Object.assign(within, { body: Buffer.alloc(100, 0x61) });
    const above = bodyRequest([]);
    Object.assign(above, { body: Buffer.alloc(2048, 0x61) });

    expect(Buffer.isBuffer(await readJsonBody(within, 256))).toBe(true);
    await expect(readJsonBody(above, 1024)).rejects.toMatchObject({ status: 413 });
  });

  it("answers 413 to a real chunked request above the limit and keeps the connection", async () => {
    const server = createServer(async (request, response) => {
      try {
        sendJson(response, { status: 200, body: await readJsonBody(request, 16) });
      } catch (error) {
        sendJson(response, { status: 413, body: { error: (error as Error).message } });
        request.resume();
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;

    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({
        pull(controller) {
          if (sent === 4) return controller.close();
          sent += 1;
          controller.enqueue(chunk);
        },
      }),
      duplex: "half",
    } as RequestInit);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "request body exceeds 16 bytes" });
  });

  it("refuses a body that is longer than the largest text, whatever the limit", async () => {
    const request = bodyRequest([], {
      "content-length": String(constants.MAX_STRING_LENGTH + 1),
    });

    await expect(readJsonBody(request, Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({
      status: 413,
    });
  });

  it("answers 413 to a real request above the limit", async () => {
    const server = createServer(async (request, response) => {
      try {
        sendJson(response, { status: 200, body: await readJsonBody(request, 16) });
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendJson(response, { status: 413, body: { error: error.message } });
          return;
        }
        throw error;
      }
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(200) }),
    });

    expect(response.status).toBe(413);
  });
});
