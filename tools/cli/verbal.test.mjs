// The contract of the `verbal` command line: process, output and error mapping (spec C1).
// Every case runs the real CLI against a fake server on a free loopback port.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./verbal.mjs", import.meta.url));
const CHILD_TIMEOUT_MS = 15_000;

/** Runs the CLI and always resolves: a missing file or a timeout becomes a result, not a hang. */
function runCli(args, { env = {}, timeout = CHILD_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { encoding: "utf8", timeout, killSignal: "SIGKILL", env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        resolve({
          status: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          message: error?.message ?? "",
          stdout,
          stderr,
        });
      },
    );
  });
}

/** Writes one JSON answer. */
function reply(response, status, body) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

/**
 * Starts a fake server on 127.0.0.1 with port 0, runs the case, and closes the server.
 * The case reads the base URL and every request the server received.
 */
async function withServer(handler, run) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const record = {
        method: request.method,
        url: request.url,
        body: text === "" ? null : JSON.parse(text),
      };
      requests.push(record);
      handler(record, response);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;
  try {
    return await run({ url, requests });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** One JSON line on stdout, no stderr, and the parsed line. */
function oneJsonLine(result) {
  expect(result.stderr, "stderr must be empty without --progress").toBe("");
  const lines = result.stdout.split("\n");
  expect(lines.at(-1), "stdout must end with a newline").toBe("");
  expect(lines.length - 1, `stdout must hold exactly one line: ${JSON.stringify(result.stdout)}`).toBe(
    1,
  );
  return JSON.parse(lines[0]);
}

/** A real temporary project folder and media file for the commands that take paths. */
async function withPaths(run) {
  const root = mkdtempSync(path.join(os.tmpdir(), "verbal-cli-"));
  const file = path.join(root, "clip.mp4");
  writeFileSync(file, "test media");
  try {
    return await run({ root, file });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The URL of a port that was open a moment ago and now has no listener. */
async function closedPortUrl() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${address.port}`;
}

describe("verbal status", () => {
  it("prints the server body in one ok line", async () => {
    const body = {
      node: "v24.1.0",
      tools: { ffmpeg: true, ffprobe: true },
      transcription: { provider: "fake" },
    };
    await withServer(
      (request, response) => reply(response, 200, body),
      async ({ url, requests }) => {
        const result = await runCli(["status"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: body });
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "GET /api/system",
        ]);
      },
    );
  });

  it.each([
    [
      "the {error} shape",
      404,
      { error: "no project" },
      { code: "http-error", message: "no project", status: 404, details: {} },
    ],
    [
      "the {code, error} shape",
      415,
      { code: "unsupported-media", error: "unsupported bytes" },
      { code: "unsupported-media", message: "unsupported bytes", status: 415, details: {} },
    ],
    [
      "the {code, message} shape",
      400,
      { code: "invalid-query", message: "q is blank" },
      { code: "invalid-query", message: "q is blank", status: 400, details: {} },
    ],
    [
      "the {code, revision} shape with the HTTP status text",
      409,
      { code: "stale-revision", revision: 4 },
      { code: "stale-revision", message: "Conflict", status: 409, details: { revision: 4 } },
    ],
  ])("maps %s", async (_name, httpStatus, errorBody, expected) => {
    await withServer(
      (request, response) => reply(response, httpStatus, errorBody),
      async ({ url }) => {
        const result = await runCli(["status"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(httpStatus >= 500 ? 2 : 1);
        expect(oneJsonLine(result)).toEqual({ ok: false, error: expected });
      },
    );
  });

  it("exits 2 on a 500 answer", async () => {
    await withServer(
      (request, response) => reply(response, 500, { error: "boom" }),
      async ({ url }) => {
        const result = await runCli(["status"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(2);
        expect(oneJsonLine(result)).toEqual({
          ok: false,
          error: { code: "http-error", message: "boom", status: 500, details: {} },
        });
      },
    );
  });

  it("exits 3 unreachable when no server answers", async () => {
    const result = await runCli(["status", "--url", await closedPortUrl()]);
    expect(result.status, result.message).toBe(3);
    const output = oneJsonLine(result);
    expect(output.ok).toBe(false);
    expect(output.error.code).toBe("unreachable");
    expect(output.error.status).toBeNull();
  });

  it.each(["http://10.0.0.1:3000", "ftp://127.0.0.1", "http://u:p@127.0.0.1"])(
    "refuses the url %s",
    async (url) => {
      const result = await runCli(["status", "--url", url]);
      expect(result.status, result.message).toBe(1);
      const output = oneJsonLine(result);
      expect(output.ok).toBe(false);
      expect(output.error.code).toBe("non-local-url");
      expect(output.error.status).toBeNull();
    },
  );

  it("refuses a redirect and sends the target no request", async () => {
    await withServer(
      (request, response) => {
        response.statusCode = 302;
        response.setHeader("Location", "/target");
        response.end();
      },
      async ({ url, requests }) => {
        const result = await runCli(["status"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(1);
        const output = oneJsonLine(result);
        expect(output.ok).toBe(false);
        expect(output.error.code).toBe("redirect-refused");
        expect(requests.map((request) => request.url)).toEqual(["/api/system"]);
      },
    );
  });
});

describe("verbal import", () => {
  it("sends mode reference with --link", async () => {
    await withPaths(async ({ root, file }) => {
      await withServer(
        (request, response) => reply(response, 200, { mode: "reference" }),
        async ({ url, requests }) => {
          const result = await runCli(["import", root, file, "--link"], {
            env: { VERBAL_URL: url },
          });
          expect(result.status, result.message).toBe(0);
          expect(oneJsonLine(result)).toEqual({ ok: true, data: { mode: "reference" } });
          expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
            "POST /api/media/import",
          ]);
          expect(requests[0].body).toEqual({ projectRoot: root, sourcePath: file, mode: "reference" });
        },
      );
    });
  });

  it("sends mode copy without --link", async () => {
    await withPaths(async ({ root, file }) => {
      await withServer(
        (request, response) => reply(response, 200, { mode: "copy" }),
        async ({ url, requests }) => {
          const result = await runCli(["import", root, file], { env: { VERBAL_URL: url } });
          expect(result.status, result.message).toBe(0);
          expect(oneJsonLine(result)).toEqual({ ok: true, data: { mode: "copy" } });
          expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
            "POST /api/media/import",
          ]);
          expect(requests[0].body).toEqual({ projectRoot: root, sourcePath: file, mode: "copy" });
        },
      );
    });
  });
});

describe("verbal wait", () => {
  it("prints the final job when it is done", async () => {
    const job = { id: "job1", status: "done", progress: 100 };
    await withServer(
      (request, response) => reply(response, 200, job),
      async ({ url, requests }) => {
        const result = await runCli(["wait", "job1"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: job });
        expect(requests.map((request) => request.url)).toEqual(["/api/jobs/job1"]);
      },
    );
  });

  it("exits 2 with job-failed and the final job", async () => {
    const job = { id: "job1", status: "failed", error: "boom" };
    await withServer(
      (request, response) => reply(response, 200, job),
      async ({ url }) => {
        const result = await runCli(["wait", "job1"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(2);
        const output = oneJsonLine(result);
        expect(output.ok).toBe(false);
        expect(output.error.code).toBe("job-failed");
        expect(output.error.status).toBeNull();
        expect(output.error.details.job).toEqual(job);
      },
    );
  });

  it("exits 2 with job-cancelled and the final job", async () => {
    const job = { id: "job1", status: "cancelled" };
    await withServer(
      (request, response) => reply(response, 200, job),
      async ({ url }) => {
        const result = await runCli(["wait", "job1"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(2);
        const output = oneJsonLine(result);
        expect(output.ok).toBe(false);
        expect(output.error.code).toBe("job-cancelled");
        expect(output.error.details.job).toEqual(job);
      },
    );
  });

  it("exits 2 with timeout after --timeout 1 on a running job", async () => {
    await withServer(
      (request, response) => reply(response, 200, { id: "job1", status: "running" }),
      async ({ url }) => {
        const result = await runCli(["wait", "job1", "--timeout", "1"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(2);
        const output = oneJsonLine(result);
        expect(output.ok).toBe(false);
        expect(output.error.code).toBe("timeout");
        expect(output.error.status).toBeNull();
      },
    );
  });
});

describe("verbal project", () => {
  it("creates a project with its root and name", async () => {
    await withServer(
      (request, response) => reply(response, 201, { root: "/tmp/project", name: "Talk" }),
      async ({ url, requests }) => {
        const result = await runCli(["project", "create", "/tmp/project", "--name", "Talk"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        oneJsonLine(result);
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "POST /api/projects",
        ]);
        expect(requests[0].body).toMatchObject({ root: "/tmp/project", name: "Talk" });
      },
    );
  });

  it("shows a project by its root", async () => {
    await withServer(
      (request, response) => reply(response, 200, { root: "/tmp/project", language: null }),
      async ({ url, requests }) => {
        const result = await runCli(["project", "show", "/tmp/project"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        oneJsonLine(result);
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe("GET");
        const target = new URL(requests[0].url, "http://127.0.0.1");
        expect(target.pathname).toBe("/api/projects");
        expect(target.searchParams.get("root")).toBe("/tmp/project");
      },
    );
  });

  it("sets the language of a project", async () => {
    await withServer(
      (request, response) => reply(response, 200, { language: "th" }),
      async ({ url, requests }) => {
        const result = await runCli(["project", "language", "/tmp/project", "th"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        oneJsonLine(result);
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "PATCH /api/projects",
        ]);
        expect(requests[0].body).toMatchObject({ root: "/tmp/project", language: "th" });
      },
    );
  });
});

/** The record that POST /api/transcribe answers: the job itself, queued. */
const QUEUED_JOB = {
  id: "job1",
  kind: "transcribe",
  status: "queued",
  createdAt: "2026-12-22T00:00:00.000Z",
  updatedAt: "2026-12-22T00:00:00.000Z",
  progress: 0,
  message: "",
  result: null,
  error: null,
};

describe("verbal transcribe", () => {
  it("waits by default for the job that the start answers", async () => {
    const done = { ...QUEUED_JOB, status: "done", progress: 1, result: { words: 3 } };
    let polls = 0;
    await withServer(
      (request, response) => {
        if (request.method === "POST") return reply(response, 202, QUEUED_JOB);
        polls += 1;
        return reply(response, 200, polls === 1 ? { ...QUEUED_JOB, status: "running" } : done);
      },
      async ({ url, requests }) => {
        const result = await runCli(["transcribe", "/tmp/project"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: done });
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "POST /api/transcribe",
          "GET /api/jobs/job1",
          "GET /api/jobs/job1",
        ]);
      },
    );
  });

  it("starts a transcription and prints the job with --no-wait", async () => {
    const started = QUEUED_JOB;
    await withServer(
      (request, response) => reply(response, 202, started),
      async ({ url, requests }) => {
        const result = await runCli(["transcribe", "/tmp/project", "--no-wait"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: started });
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "POST /api/transcribe",
        ]);
        expect(requests[0].body).toMatchObject({ projectRoot: "/tmp/project" });
      },
    );
  });
});

describe("verbal cancel", () => {
  it("cancels a job with DELETE", async () => {
    const job = { id: "job1", status: "cancelled" };
    await withServer(
      (request, response) => reply(response, 200, job),
      async ({ url, requests }) => {
        const result = await runCli(["cancel", "job1"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: job });
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "DELETE /api/jobs/job1",
        ]);
      },
    );
  });
});

describe("verbal jobs", () => {
  it("lists the jobs", async () => {
    const body = { jobs: [{ id: "job1", status: "done" }] };
    await withServer(
      (request, response) => reply(response, 200, body),
      async ({ url, requests }) => {
        const result = await runCli(["jobs"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        expect(oneJsonLine(result)).toEqual({ ok: true, data: body });
        expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
          "GET /api/jobs",
        ]);
      },
    );
  });
});
