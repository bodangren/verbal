// @vitest-environment node
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import handler, { config } from "../pages/api/takes";

vi.mock("./registry", () => ({ getJobRegistry: async () => ({}) }));

describe("take upload route config", () => {
  it("leaves the body to the route, so that the guard runs before it is read", () => {
    expect(config).toEqual({ api: { bodyParser: false } });
  });

  it("allows a 3 MB upload to pass the limit of the route", async () => {
    const body = Buffer.from(JSON.stringify({ padding: "x".repeat(3 * 1024 * 1024) }));
    const request = Readable.from([body]) as unknown as IncomingMessage;
    Object.assign(request, {
      method: "POST",
      url: "/api/takes",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        "content-length": String(body.length),
      },
    });
    let text = "";
    const response = {
      statusCode: 0,
      setHeader: () => undefined,
      end(payload?: string) {
        text = payload ?? "";
      },
    };

    await handler(request, response as unknown as ServerResponse);

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(text)).toEqual({ error: "dataBase64 is required" });
  });
});
