// @vitest-environment node
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { checkLocalRequest, REFUSED_REQUEST, withLocalRequest } from "./local-request";

function req(
  headers: Record<string, string | string[] | undefined>,
  rawHeaders: string[] = [],
): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "POST";
  request.headers = headers;
  request.rawHeaders = rawHeaders;
  request.socket = { remoteAddress: "127.0.0.1" } as unknown as IncomingMessage["socket"];
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from("{}");
  };
  return request;
}

function res(): ServerResponse & { statusCode: number; body: unknown; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const response = {
    statusCode: 0,
    body: undefined as unknown,
    headers,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    end(payload?: string) {
      this.body = payload ? JSON.parse(payload) : undefined;
    },
  };
  return response as unknown as ServerResponse & {
    statusCode: number;
    body: unknown;
    headers: Record<string, string>;
  };
}

describe("checkLocalRequest", () => {
  const allowed: Array<{ name: string; headers: Record<string, string | string[] | undefined> }> = [
    { name: "127.0.0.1 host", headers: { host: "127.0.0.1" } },
    { name: "127.0.0.1 host with port", headers: { host: "127.0.0.1:3000" } },
    { name: "localhost host", headers: { host: "localhost" } },
    { name: "localhost host with port", headers: { host: "localhost:5173" } },
    { name: "localhost host with SSH tunnel port and matching origin", headers: { host: "localhost:3100", origin: "http://localhost:3100" } },
    { name: "localhost host with SSH tunnel port and no origin", headers: { host: "localhost:3100" } },
    { name: "LOCALHOST host is case-insensitive", headers: { host: "LOCALHOST:3000" } },
    { name: "[::1] host", headers: { host: "[::1]" } },
    { name: "[::1] host with port", headers: { host: "[::1]:3000" } },
    { name: "same-origin http://127.0.0.1:3000", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" } },
    { name: "same-origin http://[::1]:3000", headers: { host: "[::1]:3000", origin: "http://[::1]:3000" } },
    { name: "same-origin http://localhost with host localhost", headers: { host: "localhost", origin: "http://localhost" } },
    { name: "same-origin http://localhost with host localhost:80", headers: { host: "localhost:80", origin: "http://localhost" } },
    { name: "absent origin is allowed", headers: { host: "127.0.0.1:3000" } },
    { name: "sec-fetch-site same-origin is allowed", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" } },
    { name: "sec-fetch-site none is allowed", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "none" } },
    { name: "sec-fetch-site same-site is allowed by host/origin rules", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-site" } },
    { name: "localhost host on the highest port", headers: { host: "localhost:65535" } },
    { name: "https origin on the default port 443 gives host localhost:443", headers: { host: "localhost:443", origin: "https://localhost" } },
    { name: "host with no port takes the https default from an uppercase origin", headers: { host: "localhost", origin: "HTTPS://LOCALHOST:443" } },
    { name: "sec-fetch-site list with no cross-site value", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin, none" } },
  ];

  for (const entry of allowed) {
    it(`allows: ${entry.name}`, () => {
      expect(checkLocalRequest(req(entry.headers))).toBeNull();
    });
  }

  const denied: Array<{
    name: string;
    headers: Record<string, string | string[] | undefined>;
    rawHeaders?: string[];
  }> = [
    { name: "absent host", headers: {} },
    { name: "empty host", headers: { host: "" } },
    { name: "two Host values", headers: { host: ["127.0.0.1", "evil.example"] } },
    { name: "evil.example host", headers: { host: "evil.example" } },
    { name: "evil.example host with port", headers: { host: "evil.example:3000" } },
    { name: "localhost.evil.example host", headers: { host: "localhost.evil.example" } },
    { name: "127.0.0.1.evil.example host", headers: { host: "127.0.0.1.evil.example" } },
    { name: "127.0.0.1@evil.example host", headers: { host: "127.0.0.1@evil.example" } },
    { name: "0.0.0.0:3000 host", headers: { host: "0.0.0.0:3000" } },
    { name: "192.168.1.5:3000 host", headers: { host: "192.168.1.5:3000" } },
    { name: "127.0.0.2 host", headers: { host: "127.0.0.2" } },
    { name: "[::]:3000 host", headers: { host: "[::]:3000" } },
    { name: "[::ffff:127.0.0.1]:3000 host", headers: { host: "[::ffff:127.0.0.1]:3000" } },
    { name: "user@localhost host", headers: { host: "user@localhost" } },
    { name: "localhost:3000/x host", headers: { host: "localhost:3000/x" } },
    { name: "localhost:abc host", headers: { host: "localhost:abc" } },
    { name: "localhost, evil.example host", headers: { host: "localhost, evil.example" } },
    { name: "origin null", headers: { host: "127.0.0.1:3000", origin: "null" } },
    { name: "empty origin", headers: { host: "127.0.0.1:3000", origin: "" } },
    { name: "origin not a url", headers: { host: "127.0.0.1:3000", origin: "not a url" } },
    { name: "file origin", headers: { host: "127.0.0.1:3000", origin: "file:///etc/passwd" } },
    { name: "chrome-extension origin", headers: { host: "127.0.0.1:3000", origin: "chrome-extension://abc" } },
    { name: "cross-site evil origin", headers: { host: "127.0.0.1:3000", origin: "http://evil.example" } },
    { name: "origin with same hostname but different port", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:5173" } },
    { name: "origin localhost:3000 with different host port", headers: { host: "127.0.0.1:3000", origin: "http://localhost:3000" } },
    { name: "origin 127.0.0.1.evil.example", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1.evil.example:3000" } },
    { name: "sec-fetch-site cross-site even with allowed host and absent origin", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" } },
    {
      name: "two Host header lines as they arrived",
      headers: { host: "127.0.0.1" },
      rawHeaders: ["Host", "127.0.0.1", "Host", "evil.example"],
    },
    { name: "origin with a path", headers: { host: "localhost:3000", origin: "http://localhost:3000/" } },
    { name: "origin with a user", headers: { host: "localhost:3000", origin: "http://localhost:3000@evil.example" } },
    { name: "two Origin values", headers: { host: "127.0.0.1:3000", origin: ["http://127.0.0.1:3000", "http://evil.example"] } },
    { name: "https origin default port 443 against host port 80", headers: { host: "localhost:80", origin: "https://localhost" } },
    { name: "sec-fetch-site cross-site inside a list and in capitals", headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin, Cross-Site" } },
  ];

  for (const entry of denied) {
    it(`denies: ${entry.name}`, () => {
      const result = checkLocalRequest(req(entry.headers, entry.rawHeaders));
      expect(result, entry.name).toBe(REFUSED_REQUEST);
    });
  }

  it("denies host alias and malformed forms", () => {
    const malformed = [
      "localhost:99999",
      "localhost:",
      "localhost.",
      "127.1",
      "2130706433",
      "0x7f.0.0.1",
      "[0:0:0:0:0:0:0:1]",
      "localhost ",
      "localhost" + "a".repeat(5000),
    ];
    for (const host of malformed) {
      expect(checkLocalRequest(req({ host })), host).toBe(REFUSED_REQUEST);
    }
  });
});

describe("withLocalRequest", () => {
  it("calls the handler for an allowed local request", async () => {
    const handler = vi.fn(async (_request: IncomingMessage, response: ServerResponse) => {
      response.statusCode = 200;
      response.end(JSON.stringify({ ok: true }));
    });
    const wrapped = withLocalRequest(handler);
    const response = res();

    await wrapped(req({ host: "127.0.0.1:3000" }), response);

    expect(handler).toHaveBeenCalledOnce();
    expect(response.statusCode).toBe(200);
  });

  it("rejects a hostile host with 403 before calling the handler or reading the body", async () => {
    const handler = vi.fn(async () => undefined);
    const wrapped = withLocalRequest(handler);
    const request = req({ host: "evil.example:3000" });
    let bodyRead = false;
    (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
      bodyRead = true;
      yield Buffer.from("{}");
    };
    const response = res();

    await wrapped(request, response);

    expect(response.statusCode).toBe(403);
    expect(response.body).toMatchObject({ error: expect.any(String) });
    expect(handler).not.toHaveBeenCalled();
    expect(bodyRead).toBe(false);
  });

  it("rejects Origin: null with 403 before calling the handler", async () => {
    const handler = vi.fn(async () => undefined);
    const wrapped = withLocalRequest(handler);
    const response = res();

    await wrapped(req({ host: "127.0.0.1:3000", origin: "null" }), response);

    expect(response.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a cross-site request with 403 before calling the handler", async () => {
    const handler = vi.fn(async () => undefined);
    const wrapped = withLocalRequest(handler);
    const response = res();

    await wrapped(req({ host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" }), response);

    expect(response.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects an absent Host with 403 before calling the handler", async () => {
    const handler = vi.fn(async () => undefined);
    const wrapped = withLocalRequest(handler);
    const response = res();

    await wrapped(req({}), response);

    expect(response.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not touch a pre-parsed body of a refused request", async () => {
    const handler = vi.fn(async () => undefined);
    const request = req({ host: "evil.example:3000" });
    let bodyRead = false;
    Object.defineProperty(request, "body", {
      configurable: true,
      get() {
        bodyRead = true;
        return {};
      },
    });
    const response = res();

    await withLocalRequest(handler)(request, response);

    expect(response.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    expect(bodyRead).toBe(false);
  });

  it("answers a refused request while its body is still being sent", async () => {
    const handler = vi.fn(async () => undefined);
    const request = req({ host: "evil.example:3000" });
    (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = () => ({
      next: () => new Promise<IteratorResult<Buffer>>(() => {}),
    });
    const response = res();

    const outcome = await Promise.race([
      withLocalRequest(handler)(request, response).then(() => "answered"),
      new Promise((resolve) => setTimeout(() => resolve("waited"), 250)),
    ]);

    expect(outcome).toBe("answered");
    expect(response.statusCode).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("the body of a request that the route does not read", () => {
  it("reads nothing of a refused body and closes the connection", async () => {
    const request = req({ host: "evil.example:3000" });
    const resume = vi.fn();
    request.resume = resume as unknown as IncomingMessage["resume"];
    const response = res();

    await withLocalRequest(vi.fn())(request, response);

    expect(response.statusCode).toBe(403);
    expect(response.headers.connection).toBe("close");
    expect(resume).not.toHaveBeenCalled();
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("discards what an accepted request left unread, also when the handler fails", async () => {
    const request = req({ host: "127.0.0.1:3000" });
    const resume = vi.fn();
    request.resume = resume as unknown as IncomingMessage["resume"];
    const handler = vi.fn(async () => {
      expect(resume).not.toHaveBeenCalled();
      throw new Error("handler failed");
    });

    await expect(withLocalRequest(handler)(request, res())).rejects.toThrow("handler failed");
    expect(resume).toHaveBeenCalled();
  });
});
