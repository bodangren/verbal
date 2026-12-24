/**
 * `parseRequest`, the shared field checks, and the order of the answers of the
 * two export routes when a body has two faults.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { JobRegistry, ProjectError, createMemoryJobStore } from "@verbal/core";
import plainExport from "../pages/api/export";
import storyboardExport from "../pages/api/storyboard/export";
import { statusFor } from "./api-errors";
import { MAX_JSON_BYTES, PayloadTooLargeError } from "./http";
import { setJobRegistry } from "./registry";
import { parseRequest } from "./request-schema";
import { absolutePath, jobId, projectRoot, requiredText, revision } from "./schemas";

/** The fault of a parse, or a test failure when the input passes. */
function faultOf(schema: z.ZodType, input: unknown): ProjectError {
  try {
    parseRequest(schema, input, "test request");
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectError);
    return error as ProjectError;
  }
  throw new Error("the input passed");
}

describe("parseRequest", () => {
  const schema = z.looseObject({ first: requiredText("first"), second: requiredText("second") });

  it("returns the checked values and keeps an unknown key", () => {
    expect(parseRequest(schema, { first: " a ", second: "b", other: 1 }, "test request")).toEqual({
      first: "a",
      second: "b",
      other: 1,
    });
  });

  it("throws invalid-document, which maps to 400", () => {
    const fault = faultOf(schema, {});
    expect(fault.code).toBe("invalid-document");
    expect(statusFor(fault)).toBe(400);
  });

  it("gives the first fault in the order of the schema, not of the body", () => {
    expect(faultOf(schema, { second: 1, first: 2 }).message).toBe("first is required");
    expect(faultOf(schema, { first: "a" }).message).toBe("second is required");
  });

  it.each([undefined, null, 42, "text", ["a"]])("reads the body %j as an empty object", (body) => {
    expect(faultOf(schema, body).message).toBe("first is required");
  });

  it("names the field in place of a Zod message", () => {
    const nested = z.looseObject({ outer: z.looseObject({ inner: z.number() }) });
    expect(faultOf(nested, { outer: { inner: "1" } }).message).toBe("outer.inner is not valid");

    const refined = z.looseObject({ title: z.string().refine(() => false) });
    expect(faultOf(refined, { title: "a" }).message).toBe("title is not valid");
  });

  it("names the request when a fault has no field", () => {
    const whole = z.looseObject({}).refine(() => false);
    expect(faultOf(whole, {}).message).toBe("test request is not valid");
  });
});

describe("shared field checks", () => {
  const value = (field: z.ZodType, input: unknown): unknown =>
    (parseRequest(z.looseObject({ value: field }), { value: input }, "test request") as {
      value: unknown;
    }).value;

  it("normalizes a path and trims a text", () => {
    expect(value(absolutePath("outputPath"), "/a/b/../c")).toBe("/a/c");
    expect(value(projectRoot("root"), "/a//b")).toBe("/a/b");
    expect(value(requiredText("sequenceId"), " seq-1 ")).toBe("seq-1");
    expect(value(jobId, " job-1 ")).toBe("job-1");
    expect(value(revision, 0)).toBe(0);
  });

  it("gives the sentence of the rule", () => {
    const fault = (field: z.ZodType, input: unknown): string =>
      faultOf(z.looseObject({ value: field }), { value: input }).message;

    expect(fault(absolutePath("outputPath"), "a")).toBe("outputPath must be an absolute path");
    expect(fault(projectRoot("projectRoot"), null)).toBe("projectRoot is required");
    expect(fault(jobId, " ")).toBe("jobId is required");
    expect(fault(revision, null)).toBe("revision must be a non-negative integer");
    expect(fault(revision, Number.NaN)).toBe("revision must be a non-negative integer");
  });
});

type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

/** A path that no check reaches, because each body stops before a read. */
const ROOT = "/tmp/opencode/verbal-request-schema-project";

function request(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const incoming = new EventEmitter() as IncomingMessage;
  incoming.method = "POST";
  incoming.headers = { host: "127.0.0.1", ...headers };
  (incoming as unknown as AsyncIterable<Buffer>)[Symbol.asyncIterator] = async function* () {
    yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  };
  return incoming;
}

async function call(handler: Handler, incoming: IncomingMessage) {
  const result: { status?: number; body?: unknown } = {};
  const response = {
    set statusCode(status: number) {
      result.status = status;
    },
    setHeader() {},
    end(text: string) {
      result.body = JSON.parse(text);
    },
  };
  await handler(incoming, response as unknown as ServerResponse);
  return result;
}

const PLAIN = {
  projectRoot: ROOT,
  outputPath: `${ROOT}/exports/out.mp4`,
  sequenceId: "seq-1",
  revision: 0,
};

const STORYBOARD = {
  root: ROOT,
  outputPath: `${ROOT}/exports/out.mp4`,
  sequenceId: "seq-1",
  revision: 0,
  preset: "web-h264",
  includeBrand: false,
  brand: {
    title: { text: "Export" },
    outro: { text: "" },
    contact: { name: "" },
    lowerThird: { name: "" },
    loudnessLufs: -16,
  },
};

/** A context that lacks the storyboard version that it read. */
const CONTEXT_WITHOUT_VERSION = {
  kind: "recording",
  sourceId: "src-1",
  sequenceId: "seq-1",
  revision: 0,
  transcriptVersion: 0,
  scriptRevision: "script-1",
};

let registry: JobRegistry;

beforeEach(async () => {
  registry = await JobRegistry.open(createMemoryJobStore(), () => new Date("2026-12-23T00:00:00.000Z"));
  setJobRegistry(registry);
});

afterEach(() => {
  setJobRegistry(undefined);
  vi.restoreAllMocks();
});

async function expectRefusal(handler: Handler, body: unknown, status: number, answer: unknown) {
  const create = vi.spyOn(registry, "create");
  expect(await call(handler, request(body))).toEqual({ status, body: answer });
  expect(create).not.toHaveBeenCalled();
}

describe("POST /api/export with more than one fault", () => {
  it.each([
    [{}, "projectRoot is required"],
    [{ ...PLAIN, projectRoot: null, outputPath: "out.mp4" }, "projectRoot is required"],
    [{ ...PLAIN, outputPath: null, sequenceId: null }, "outputPath is required"],
    [{ ...PLAIN, sequenceId: null, revision: -1 }, "sequenceId is required"],
    [{ ...PLAIN, sequenceId: "  ", revision: null }, "sequenceId is required"],
    [{ ...PLAIN, revision: null }, "revision must be a non-negative integer"],
  ])("answers the first check for %j", async (body, error) => {
    await expectRefusal(plainExport, body, 400, { error });
  });
});

describe("POST /api/storyboard/export with more than one fault", () => {
  const versionRequired = {
    code: "storyboard-version-required",
    error: "a context must carry the storyboardVersion it read",
  };

  it.each([
    ["root before outputPath", { root: null, outputPath: "out.mp4" }, "root is required"],
    [
      "root before the preset",
      { root: "a", preset: "podcast-audio" },
      "root must be an absolute path",
    ],
    [
      "outputPath before includeBrand and the context",
      { outputPath: null, includeBrand: null, context: "{" },
      "outputPath is required",
    ],
    [
      "the preset before sequenceId and revision",
      { preset: "podcast-audio", sequenceId: undefined, revision: -1 },
      "storyboard export needs a video preset",
    ],
    [
      "includeBrand before revision",
      { includeBrand: null, revision: undefined },
      "includeBrand must be a boolean",
    ],
    ["the brand before sequenceId", { brand: null, sequenceId: null }, "brand kit must be an object"],
    ["the context before revision", { context: "{", revision: -1 }, "context must be valid JSON"],
    [
      "sequenceId before revision",
      { sequenceId: null, revision: null, context: null },
      "sequenceId is required",
    ],
    ["an absent revision", { revision: undefined }, "revision must be a non-negative integer"],
  ])("answers %s", async (_rule, faults, error) => {
    await expectRefusal(storyboardExport, { ...STORYBOARD, ...faults }, 400, { error });
  });

  it.each([{ sequenceId: undefined }, { revision: undefined }, { revision: -1 }])(
    "answers storyboard-version-required before %o",
    async (faults) => {
      const body = { ...STORYBOARD, context: CONTEXT_WITHOUT_VERSION, ...faults };

      await expectRefusal(storyboardExport, body, 422, versionRequired);
    },
  );
});

describe("POST /api/storyboard/export with an error that is not a parse error", () => {
  it("answers a broken body as an empty one", async () => {
    await expectRefusal(storyboardExport, "{", 400, { error: "root is required" });
  });

  it("leaves a body above the limit to the server", async () => {
    const incoming = request(STORYBOARD, { "content-length": String(MAX_JSON_BYTES + 1) });

    await expect(call(storyboardExport, incoming)).rejects.toThrow(PayloadTooLargeError);
  });
});

describe("replacement consent order (S8a guards)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "verbal-consent-order-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A storyboard body with an existing destination and no token. */
  async function bodyWithExistingDestination(
    overrides: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const outputPath = path.join(root, "exports", "out.mp4");
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, "old-bytes");
    return { ...STORYBOARD, root, outputPath, ...overrides };
  }

  it("keeps a bad brand ahead of destination-exists", async () => {
    const body = await bodyWithExistingDestination({ brand: null });

    await expectRefusal(storyboardExport, body, 400, { error: "brand kit must be an object" });
  });

  it("keeps storyboard-version-required ahead of destination-exists", async () => {
    const body = await bodyWithExistingDestination({ context: CONTEXT_WITHOUT_VERSION });

    await expectRefusal(storyboardExport, body, 422, {
      code: "storyboard-version-required",
      error: "a context must carry the storyboardVersion it read",
    });
  });

  it("keeps a stale context ahead of destination-exists", async () => {
    const body = await bodyWithExistingDestination({
      context: {
        ...CONTEXT_WITHOUT_VERSION,
        storyboardVersion: "a".repeat(64),
        sequenceId: "seq-other",
      },
    });

    await expectRefusal(storyboardExport, body, 409, {
      code: "stale-context",
      error: "the context names a different sequence or revision than the export",
    });
  });
});
