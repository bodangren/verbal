// @vitest-environment node
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { constants } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import * as http from "./http";
import { SEQUENCE_BODY_LIMIT_BYTES } from "./sequence-api";
import { MAX_UPLOAD_BODY_BYTES } from "./take-api";

vi.mock("./registry", () => ({ getJobRegistry: async () => ({}) }));

const root = path.resolve(import.meta.dirname, "..");
const apiRoot = path.join(root, "pages/api");

/** Every form of route file that pages/api can hold, and the files that are not routes. */
const ROUTE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;
const NOT_A_ROUTE = /\.(test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;

function isRouteFile(file: string): boolean {
  return ROUTE_FILE.test(file) && !NOT_A_ROUTE.test(file);
}

function readRoute(relativePath: string): string {
  return readFileSync(path.join(apiRoot, relativePath), "utf8");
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

/** Calls a route with an unparsed body, as the server gives it with the parser off. */
async function callRoute(
  handler: (request: IncomingMessage, response: ServerResponse) => unknown,
  method: string,
  body: string,
  declaredLength: number,
  type: string | null = "application/json",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  Object.assign(request, {
    method,
    url: "/",
    headers: {
      host: "127.0.0.1",
      "content-length": String(declaredLength),
      ...(type === null ? {} : { "content-type": type }),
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
  return { status: response.statusCode, body: JSON.parse(text) as Record<string, unknown> };
}

describe("JSON route body limits (S2d)", () => {
  it("caps the default JSON body at the server limit (1,048,576 bytes)", () => {
    expect(http.MAX_JSON_BYTES).toBe(1_048_576);
  });

  it("takes that default from the limit that vinext applies", () => {
    const modulePath = path.resolve(
      import.meta.dirname,
      "../node_modules/vinext/dist/server/pages-body-parser-config.js",
    );
    const source = readFileSync(modulePath, "utf8");
    const declared = /DEFAULT_PAGES_API_BODY_SIZE_LIMIT\s*=\s*(\d+)/.exec(source)?.[1];
    expect(Number(declared), "vinext default body limit").toBe(http.MAX_JSON_BYTES);
  });

  it("switches the server parser off on two named routes only", () => {
    const disabled: string[] = [];
    for (const file of readdirRoutes(apiRoot)) {
      const route = path.relative(apiRoot, file).split(path.sep).join("/");
      if (!isRouteFile(route)) continue;
      if (/bodyParser\s*:\s*false/.test(readRoute(route))) disabled.push(route);
    }
    expect(disabled.sort(), "routes that read their own body").toEqual([
      "storyboard/index.ts",
      "takes.ts",
    ]);
  });

  it("gives each route that reads its own body an explicit readJsonBody limit", async () => {
    const storyboardLimit = (http as Record<string, unknown>).STORYBOARD_BODY_LIMIT_BYTES;
    expect(storyboardLimit).toBe(10 * 1024 * 1024);

    for (const [route, limitName] of [
      ["storyboard/index.ts", "STORYBOARD_BODY_LIMIT_BYTES"],
      ["takes.ts", "MAX_UPLOAD_BODY_BYTES"],
    ] as const) {
      const source = readRoute(route);
      const calls = [...source.matchAll(/readJsonBody\(([^)]*)\)/g)].map((m) => (m[1] ?? "").trim());
      expect(calls, `${route} readJsonBody calls`).toEqual([`request, ${limitName}`]);
    }

    const storyboard = await import("../pages/api/storyboard/index");
    const takes = await import("../pages/api/takes");
    expect(storyboard.config).toEqual({ api: { bodyParser: false } });
    expect(takes.config).toEqual({ api: { bodyParser: false } });
  });

  it("answers 413 in JSON one byte above the limit of those two routes, and not at it", async () => {
    const cases = [
      {
        route: "storyboard/index",
        method: "PUT",
        limit: http.STORYBOARD_BODY_LIMIT_BYTES,
        load: () => import("../pages/api/storyboard/index"),
        text: "The storyboard is too large to save.",
      },
      {
        route: "takes",
        method: "POST",
        limit: MAX_UPLOAD_BODY_BYTES,
        load: () => import("../pages/api/takes"),
        text: "The recording is too large to save.",
      },
    ] as const;

    for (const entry of cases) {
      const handler = (await entry.load()).default;
      // Node holds no longer text, so this is the most that a route can read.
      const limit = Math.min(entry.limit, constants.MAX_STRING_LENGTH);
      const above = await callRoute(handler, entry.method, "{}", limit + 1);
      expect(above.status, `${entry.route} above`).toBe(413);
      expect(String(above.body.error), `${entry.route} text`).toContain(entry.text);

      const at = await callRoute(handler, entry.method, "{}", limit);
      expect(at.status, `${entry.route} at the limit`).toBe(400);
    }
  });

  it("reads a JSON content type only on those two routes", async () => {
    const storyboard = (await import("../pages/api/storyboard/index")).default;
    const takes = (await import("../pages/api/takes")).default;

    for (const [handler, method] of [
      [storyboard, "PUT"],
      [takes, "POST"],
    ] as const) {
      for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
        const answer = await callRoute(handler, method, "{}", 2, type ?? null);
        expect(answer.status, `${method} ${type}`).toBe(400);
        expect(answer.body.error, `${method} ${type}`).toBe(
          "Send a JSON body with Content-Type: application/json.",
        );
      }
      const json = await callRoute(handler, method, "{}", 2, "Application/JSON; charset=utf-8");
      expect(String(json.body.error)).not.toContain("Content-Type");
    }
  });

  it("gives the sequence routes a config sizeLimit that matches readJsonBody", async () => {
    // sequence/edit.ts was added by master merge (agent CLI) and already follows
    // the same SEQUENCE_BODY_LIMIT_BYTES pattern as sequence/ops.ts.
    const cases = [
      {
        route: "sequence/ops.ts",
        load: () => import("../pages/api/sequence/ops"),
      },
      {
        route: "sequence/edit.ts",
        load: () => import("../pages/api/sequence/edit"),
      },
    ] as const;

    for (const entry of cases) {
      const mod = (await entry.load()) as { config?: { api?: { bodyParser?: { sizeLimit?: number } } } };
      expect(mod.config?.api?.bodyParser?.sizeLimit, `${entry.route} config`).toBe(
        SEQUENCE_BODY_LIMIT_BYTES,
      );
      expect(readRoute(entry.route), `${entry.route} readJsonBody`).toContain(
        "readJsonBody(request, SEQUENCE_BODY_LIMIT_BYTES)",
      );
    }
  });

  it("keeps every other JSON route on the default server limit", () => {
    const except = new Set([
      "storyboard/index.ts",
      "takes.ts",
      "sequence/ops.ts",
      "sequence/edit.ts",
    ]);
    const routeFiles = readdirRoutes(apiRoot)
      .map((file) => path.relative(apiRoot, file).split(path.sep).join("/"))
      .filter(isRouteFile)
      .sort();

    const checked: string[] = [];
    for (const route of routeFiles) {
      const source = readRoute(route);
      if (!source.includes("readJsonBody")) continue;
      if (except.has(route)) continue;
      checked.push(route);

      const calls = [...source.matchAll(/readJsonBody\(([^)]*)\)/g)].map((m) => (m[1] ?? "").trim());
      expect(calls.length, `${route} readJsonBody calls`).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call, `${route} readJsonBody arg`).toBe("request");
      }
      expect(source, `${route} must not export sizeLimit`).not.toMatch(/sizeLimit/);
    }

    expect(checked.length, "routes checked by case 3").toBeGreaterThan(0);
  });
});
