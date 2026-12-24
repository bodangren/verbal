// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { REFUSED_REQUEST } from "./local-request";

const apiRoot = path.resolve(import.meta.dirname, "../pages/api");

/** Every form of route file that pages/api can hold, and the files that are not routes. */
const ROUTE_EXTENSIONS = [".ts", ".tsx", ".js", ".mjs", ".cjs"] as const;
const NOT_A_ROUTE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;

function isRouteFile(file: string): boolean {
  const name = path.basename(file);
  if (NOT_A_ROUTE.test(name)) return false;
  return ROUTE_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function readdirRoutes(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...readdirRoutes(full));
    else out.push(full);
  }
  return out;
}

function hostileRequest(): IncomingMessage {
  const request = new EventEmitter() as IncomingMessage;
  request.method = "POST";
  request.headers = { host: "evil.example" };
  request.socket = { remoteAddress: "203.0.113.1" } as unknown as IncomingMessage["socket"];
  (request as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    throw new Error("body must not be read for a hostile request");
  };
  return request;
}

function mockResponse(): ServerResponse & { statusCode: number; body: unknown; ended: boolean } {
  const response = {
    statusCode: 0,
    body: undefined as unknown,
    ended: false,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(payload?: string) {
      this.ended = true;
      this.body = payload ? JSON.parse(payload) : undefined;
    },
  };
  return response as unknown as ServerResponse & { statusCode: number; body: unknown; ended: boolean };
}

describe("local request guard covers every API route (S5a)", () => {
  const routeFiles = readdirRoutes(apiRoot).filter(isRouteFile).sort();

  it("finds API route files (not an empty list)", () => {
    expect(routeFiles.length).toBeGreaterThan(0);
  });

  it("treats every route file form as a route, not only .ts", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "verbal-routes-adv-"));
    try {
      mkdirSync(path.join(dir, "nested"));
      for (const name of [
        "route.ts",
        "route.tsx",
        "route.js",
        "route.mjs",
        "route.test.ts",
        "route.spec.tsx",
        "route.d.ts",
        "notes.md",
        "nested/inner.ts",
      ]) {
        writeFileSync(path.join(dir, name), "export default () => undefined;\n");
      }
      const found = readdirRoutes(dir)
        .filter(isRouteFile)
        .map((file) => path.relative(dir, file).split(path.sep).join("/"))
        .sort();
      expect(found).toEqual(["nested/inner.ts", "route.js", "route.mjs", "route.ts", "route.tsx"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a hostile Host on every route before the body is read", async () => {
    const unwrapped: string[] = [];

    for (const file of routeFiles) {
      const route = path.relative(apiRoot, file).split(path.sep).join("/");
      try {
        const mod = (await import(file)) as { default?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void };
        const handler = mod.default;
        if (typeof handler !== "function") {
          unwrapped.push(`${route} (no default function export)`);
          continue;
        }

        const response = mockResponse();
        await handler(hostileRequest(), response);
        const body = response.body as { error?: unknown } | undefined;
        if (response.statusCode !== 403) {
          unwrapped.push(`${route} (status ${response.statusCode || "none"})`);
        } else if (body?.error !== REFUSED_REQUEST) {
          unwrapped.push(`${route} (403 without the local request message)`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        unwrapped.push(`${route} (threw: ${message.slice(0, 120)})`);
      }
    }

    expect(unwrapped, `routes not wrapped by the local request guard (total ${routeFiles.length})`).toEqual([]);
  });
});
