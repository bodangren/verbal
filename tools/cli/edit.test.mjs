// The Phase 2 CLI commands against a fake server (spec FR2, FR3, C2).
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./verbal.mjs", import.meta.url));
const CHILD_TIMEOUT_MS = 15_000;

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

function reply(response, status, body) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}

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
      handler(record, response, requests);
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

function oneJsonLine(result) {
  const lines = result.stdout.split("\n");
  expect(lines.at(-1), "stdout must end with a newline").toBe("");
  expect(lines.length - 1, `stdout must hold exactly one line: ${JSON.stringify(result.stdout)}`).toBe(
    1,
  );
  return JSON.parse(lines[0]);
}

async function withTemp(run) {
  const root = mkdtempSync(path.join(os.tmpdir(), "verbal-edit-cli-"));
  try {
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SNAPSHOT = { sequenceId: "seq_1", revision: 7, transcriptVersion: 3 };

/** The three snapshot options of a command that names an earlier selection. */
const GIVEN = ["--sequence-id", "seq_1", "--revision", "7", "--transcript-version", "3"];

function sequenceView() {
  return {
    ...SNAPSHOT,
    sourceId: "src_1",
    items: [],
    paragraphBreaks: [],
    projection: [],
    undo: null,
    redo: null,
    history: [],
    sourceWarning: null,
  };
}

describe("verbal words", () => {
  it("reads words and prints the snapshot and outputSeconds", async () => {
    const words = [
      {
        key: "w0@c0",
        wordId: "w0",
        text: "one",
        start: 0,
        end: 0.4,
        state: "kept",
        paragraphStart: true,
        origin: "source",
        outputSeconds: 0,
      },
      {
        key: "w1@c0",
        wordId: "w1",
        text: "two",
        start: 0.5,
        end: 0.9,
        state: "removed",
        paragraphStart: false,
        origin: "source",
        outputSeconds: null,
      },
    ];
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url.startsWith("/api/sequence/words")) {
          reply(response, 200, { ...SNAPSHOT, words });
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(["words", "/tmp/proj", "--state", "all"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(true);
        expect(out.data.sequenceId).toBe("seq_1");
        expect(out.data.revision).toBe(7);
        expect(out.data.transcriptVersion).toBe(3);
        expect(out.data.words).toEqual(words);
        expect(requests).toHaveLength(1);
        expect(requests[0].method).toBe("GET");
        const reqUrl = new URL(requests[0].url, "http://x");
        expect(reqUrl.pathname).toBe("/api/sequence/words");
        expect(reqUrl.searchParams.get("root")).toBe("/tmp/proj");
        expect(reqUrl.searchParams.get("state")).toBe("all");
      },
    );
  });

  it("writes --out to a new file and leaves no temporary file", async () => {
    await withTemp(async (dir) => {
      const outPath = path.join(dir, "words.json");
      const payload = { ...SNAPSHOT, words: [] };
      await withServer(
        (request, response) => reply(response, 200, payload),
        async ({ url }) => {
          const result = await runCli(["words", "/tmp/proj", "--out", outPath], {
            env: { VERBAL_URL: url },
          });
          expect(result.status, result.message).toBe(0);
          const out = oneJsonLine(result);
          expect(out).toEqual({ ok: true, data: { path: outPath } });
          expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual(payload);
          const files = readdirSync(dir);
          expect(files).toEqual(["words.json"]);
        },
      );
    });
  });

  it("refuses --out when the file exists and keeps its bytes", async () => {
    await withTemp(async (dir) => {
      const outPath = path.join(dir, "words.json");
      writeFileSync(outPath, "ORIGINAL");
      await withServer(
        (request, response) => reply(response, 200, { ...SNAPSHOT, words: [] }),
        async ({ url }) => {
          const result = await runCli(["words", "/tmp/proj", "--out", outPath], {
            env: { VERBAL_URL: url },
          });
          expect(result.status, result.message).toBe(1);
          const out = oneJsonLine(result);
          expect(out.ok).toBe(false);
          expect(out.error.code).toBe("output-exists");
          expect(out.error.status).toBeNull();
          expect(readFileSync(outPath, "utf8")).toBe("ORIGINAL");
        },
      );
    });
  });
});

describe("verbal find", () => {
  it("sends the query and prints matches with keys and output seconds", async () => {
    const matches = [
      { fromKey: "w2@c0", toKey: "w3@c0", startSeconds: 1.0, endSeconds: 2.0 },
    ];
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url.startsWith("/api/search")) {
          reply(response, 200, { ...SNAPSHOT, matches });
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(["find", "/tmp/proj", "three four"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const out = oneJsonLine(result);
        expect(out).toEqual({ ok: true, data: { ...SNAPSHOT, matches } });
        const reqUrl = new URL(requests[0].url, "http://x");
        expect(reqUrl.pathname).toBe("/api/search");
        expect(reqUrl.searchParams.get("root")).toBe("/tmp/proj");
        expect(reqUrl.searchParams.get("q")).toBe("three four");
      },
    );
  });
});

describe("verbal history", () => {
  it("prints the history snapshot", async () => {
    const history = [
      { seq: 2, label: 'Deleted "two"', atSeconds: 0.5, state: "current", reason: "tighten" },
      { seq: 1, label: 'Deleted "one"', atSeconds: 0, state: "past" },
    ];
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url.startsWith("/api/sequence")) {
          reply(response, 200, { ...SNAPSHOT, history });
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(["history", "/tmp/proj"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        const out = oneJsonLine(result);
        expect(out).toEqual({ ok: true, data: { ...SNAPSHOT, history } });
        expect(requests.map((r) => `${r.method} ${new URL(r.url, "http://x").pathname}`)).toEqual([
          "GET /api/sequence",
        ]);
      },
    );
  });
});

function editSuccess() {
  return { ...sequenceView(), revision: 8 };
}

describe("verbal cut", () => {
  it("sends the FR3 body", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url === "/api/sequence?root=%2Ftmp%2Fproj") {
          reply(response, 200, sequenceView());
          return;
        }
        if (request.method === "POST" && request.url === "/api/sequence/edit") {
          reply(response, 200, editSuccess());
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(
          ["cut", "/tmp/proj", "w1@c0", "w2@c0", "--reason", "tighten intro", ...GIVEN],
          { env: { VERBAL_URL: url } },
        );
        expect(result.status, result.message).toBe(0);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(true);
        expect(requests.map((r) => `${r.method} ${new URL(r.url, "http://x").pathname}`)).toEqual([
          "POST /api/sequence/edit",
        ]);
        const body = requests[0].body;
        expect(body.root).toBe("/tmp/proj");
        expect(body.sequenceId).toBe("seq_1");
        expect(body.expectedRevision).toBe(7);
        expect(body.transcriptVersion).toBe(3);
        expect(body.reason).toBe("tighten intro");
        expect(typeof body.opId).toBe("string");
        expect(body.intent).toEqual({ kind: "cut", from: "w1@c0", to: "w2@c0" });
      },
    );
  });

  it("sends the given snapshot values unchanged and reads nothing", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "POST" && request.url === "/api/sequence/edit") {
          reply(response, 200, editSuccess());
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(
          [
            "cut",
            "/tmp/proj",
            "w1@c0",
            "w2@c0",
            "--sequence-id",
            "seq_given",
            "--revision",
            "99",
            "--transcript-version",
            "55",
          ],
          { env: { VERBAL_URL: url } },
        );
        expect(result.status, result.message).toBe(0);
        expect(requests.map((r) => `${r.method} ${new URL(r.url, "http://x").pathname}`)).toEqual([
          "POST /api/sequence/edit",
        ]);
        expect(requests[0].body.sequenceId).toBe("seq_given");
        expect(requests[0].body.expectedRevision).toBe(99);
        expect(requests[0].body.transcriptVersion).toBe(55);
      },
    );
  });

  it("refuses a partial snapshot with invalid-arguments and no request", async () => {
    await withServer(
      (request, response) => reply(response, 200, sequenceView()),
      async ({ url, requests }) => {
        const result = await runCli(
          ["cut", "/tmp/proj", "w1@c0", "w2@c0", "--sequence-id", "seq_only"],
          { env: { VERBAL_URL: url } },
        );
        expect(result.status, result.message).toBe(1);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(false);
        expect(out.error.code).toBe("invalid-arguments");
        expect(out.error.message).toContain("--transcript-version");
        expect(out.error.status).toBeNull();
        expect(requests).toHaveLength(0);
      },
    );
  });

  it("does not retry a 409 with a new read", async () => {
    let reads = 0;
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url.startsWith("/api/sequence")) {
          reads += 1;
          reply(response, 200, sequenceView());
          return;
        }
        if (request.method === "POST" && request.url === "/api/sequence/edit") {
          reply(response, 409, { code: "stale-revision", revision: 8 });
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(["cut", "/tmp/proj", "w1@c0", "w2@c0", ...GIVEN], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(1);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(false);
        expect(out.error.code).toBe("stale-revision");
        expect(out.error.details.revision).toBe(8);
        expect(reads).toBe(0);
        expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
      },
    );
  });
});

describe("verbal restore", () => {
  it("sends the FR3 restore body", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["restore", "/tmp/proj", "w1@c0", "w2@c0", ...GIVEN], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "restore", from: "w1@c0", to: "w2@c0" });
        expect(body.transcriptVersion).toBe(3);
      },
    );
  });
});

describe("verbal move", () => {
  it("sends the FR3 move body with before key", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(
          ["move", "/tmp/proj", "w1@c0", "w2@c0", "--before", "w8@c0", ...GIVEN],
          { env: { VERBAL_URL: url } },
        );
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "move", from: "w1@c0", to: "w2@c0", before: "w8@c0" });
      },
    );
  });

  it("sends before null for --end", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["move", "/tmp/proj", "w1@c0", "w2@c0", "--end", ...GIVEN], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "move", from: "w1@c0", to: "w2@c0", before: null });
      },
    );
  });
});

describe("verbal gap", () => {
  it("sends the FR3 gap body", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["gap", "/tmp/proj", "w5@c0", "1.5", ...GIVEN], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "gap", after: "w5@c0", seconds: 1.5 });
      },
    );
  });
});

describe("verbal paragraph", () => {
  it("sends the FR3 paragraph body", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["paragraph", "/tmp/proj", "w6@c0", "--on", ...GIVEN], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "paragraph", at: "w6@c0", on: true });
      },
    );
  });
});

describe("verbal undo", () => {
  it("sends the FR3 undo body with sequence snapshot", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["undo", "/tmp/proj"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "undo" });
        expect(body.sequenceId).toBe("seq_1");
        expect(body.expectedRevision).toBe(7);
        expect(body.transcriptVersion).toBeUndefined();
      },
    );
  });

  it("refuses a partial undo snapshot with invalid-arguments and no request", async () => {
    await withServer(
      (request, response) => reply(response, 200, sequenceView()),
      async ({ url, requests }) => {
        const result = await runCli(["undo", "/tmp/proj", "--sequence-id", "seq_only"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(1);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(false);
        expect(out.error.code).toBe("invalid-arguments");
        expect(out.error.message).toContain("--sequence-id, --revision,");
        expect(requests).toHaveLength(0);
      },
    );
  });
});

describe("verbal redo", () => {
  it("sends the FR3 redo body with sequence snapshot", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(["redo", "/tmp/proj"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({ kind: "redo" });
        expect(body.sequenceId).toBe("seq_1");
        expect(body.expectedRevision).toBe(7);
        expect(body.transcriptVersion).toBeUndefined();
      },
    );
  });
});

describe("verbal cleanup list", () => {
  it("reads cleanup proposals", async () => {
    const proposals = [{ id: "p1", category: "filler", fromIndex: 0, toIndex: 1 }];
    await withServer(
      (request, response) => {
        if (request.method === "GET" && request.url.startsWith("/api/cleanup")) {
          reply(response, 200, { proposals });
          return;
        }
        reply(response, 404, { error: "not found" });
      },
      async ({ url, requests }) => {
        const result = await runCli(["cleanup", "list", "/tmp/proj"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(0);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(true);
        expect(out.data.proposals).toEqual(proposals);
        const reqUrl = new URL(requests[0].url, "http://x");
        expect(reqUrl.pathname).toBe("/api/cleanup");
        expect(reqUrl.searchParams.get("root")).toBe("/tmp/proj");
      },
    );
  });
});

describe("verbal cleanup apply", () => {
  it("sends cleanup intent with ids and categories", async () => {
    await withServer(
      (request, response) => {
        if (request.method === "GET") {
          reply(response, 200, sequenceView());
          return;
        }
        reply(response, 200, editSuccess());
      },
      async ({ url, requests }) => {
        const result = await runCli(
          ["cleanup", "apply", "/tmp/proj", "--ids", "p1,p2", "--categories", "filler,stutter", ...GIVEN],
          { env: { VERBAL_URL: url } },
        );
        expect(result.status, result.message).toBe(0);
        const body = requests.find((r) => r.method === "POST")?.body;
        expect(body.intent).toEqual({
          kind: "cleanup",
          proposalIds: ["p1", "p2"],
          categories: ["filler", "stutter"],
        });
      },
    );
  });

  it("reads the snapshot once for --categories alone", async () => {
    await withServer(
      (request, response) =>
        reply(response, 200, request.method === "GET" ? sequenceView() : editSuccess()),
      async ({ url, requests }) => {
        const result = await runCli(["cleanup", "apply", "/tmp/proj", "--categories", "filler"], {
          env: { VERBAL_URL: url },
        });
        expect(result.status, result.message).toBe(0);
        expect(requests.map((r) => `${r.method} ${new URL(r.url, "http://x").pathname}`)).toEqual([
          "GET /api/sequence",
          "POST /api/sequence/edit",
        ]);
        expect(requests[1].body).toMatchObject({
          sequenceId: "seq_1",
          expectedRevision: 7,
          transcriptVersion: 3,
        });
      },
    );
  });

  it("refuses cleanup apply without --ids and --categories", async () => {
    await withServer(
      (request, response) => reply(response, 200, sequenceView()),
      async ({ url, requests }) => {
        const result = await runCli(["cleanup", "apply", "/tmp/proj"], { env: { VERBAL_URL: url } });
        expect(result.status, result.message).toBe(1);
        const out = oneJsonLine(result);
        expect(out.ok).toBe(false);
        expect(out.error.code).toBe("invalid-arguments");
        expect(out.error.message).toContain("--ids or --categories");
        expect(requests).toHaveLength(0);
      },
    );
  });
});

/** Runs one command that must stop before any request. */
async function expectNoRequest(args, message) {
  await withServer(
    (request, response) => reply(response, 200, sequenceView()),
    async ({ url, requests }) => {
      const result = await runCli(args, { env: { VERBAL_URL: url } });
      expect(result.status, result.stdout).toBe(1);
      const out = oneJsonLine(result);
      expect(out.error.code).toBe("invalid-arguments");
      expect(out.error.message).toContain(message);
      expect(requests).toHaveLength(0);
    },
  );
}

describe("verbal cleanup", () => {
  it.each([
    ["an unknown action", ["cleanup", "remove", "/tmp/proj"], "cleanup list <root>"],
    ["--ids on list", ["cleanup", "list", "/tmp/proj", "--ids", "p1"], "--ids"],
    ["an empty entry", ["cleanup", "apply", "/tmp/proj", "--ids", "p1,"], "--ids"],
  ])("refuses %s before any request", async (_name, args, message) => {
    await expectNoRequest(args, message);
  });
});

describe("verbal edit arguments", () => {
  const given = ["--sequence-id", "seq_1", "--transcript-version", "3"];

  it.each([
    ["a move with --before and --end", ["move", "/p", "a", "b", "--before", "c", "--end"], "--before"],
    ["a move with no place", ["move", "/p", "a", "b"], "--before"],
    ["a paragraph with no state", ["paragraph", "/p", "a"], "--on"],
    ["a gap that is not a number", ["gap", "/p", "a", "soon"], "<seconds>"],
    ["a revision that is not a number", ["cut", "/p", "a", "b", "--revision", "x", ...given], "--revision"],
    ["a reason on undo", ["undo", "/p", "--reason", "because"], "--reason"],
  ])("refuses %s before any request", async (_name, args, message) => {
    await expectNoRequest(args, message);
  });

  it("refuses --out in a folder that does not exist and leaves no file", async () => {
    await withTemp(async (dir) => {
      await withServer(
        (request, response) => reply(response, 200, { ...SNAPSHOT, words: [] }),
        async ({ url }) => {
          const out = path.join(dir, "missing", "words.json");
          const result = await runCli(["words", "/tmp/proj", "--out", out], {
            env: { VERBAL_URL: url },
          });
          expect(result.status, result.stdout).toBe(1);
          expect(oneJsonLine(result).error.code).toBe("invalid-arguments");
          expect(readdirSync(dir)).toEqual([]);
        },
      );
    });
  });
});

describe("verbal commands that name an earlier selection", () => {
  it.each([
    ["cut", ["cut", "/p", "a", "b"]],
    ["restore", ["restore", "/p", "a", "b"]],
    ["move", ["move", "/p", "a", "b", "--end"]],
    ["gap", ["gap", "/p", "a", "1"]],
    ["paragraph", ["paragraph", "/p", "a", "--on"]],
    ["cleanup apply --ids", ["cleanup", "apply", "/p", "--ids", "p1"]],
    ["cleanup apply --ids --categories", ["cleanup", "apply", "/p", "--ids", "p1", "--categories", "filler"]],
  ])("%s refuses to run without the snapshot and says where it comes from", async (_name, args) => {
    for (const source of ["verbal words", "verbal find", "verbal cleanup list", "last edit"]) {
      await expectNoRequest(args, source);
    }
  });
});

describe("verbal reads and edit answers", () => {
  it.each([
    ["words", ["words", "/p"]],
    ["find", ["find", "/p", "one"]],
    ["history", ["history", "/p"]],
    ["cleanup list", ["cleanup", "list", "/p"]],
    ["undo", ["undo", "/p"]],
    ["cut", ["cut", "/p", "a", "b", ...GIVEN]],
  ])("%s prints the snapshot in data", async (_name, args) => {
    await withServer(
      (request, response) => reply(response, 200, sequenceView()),
      async ({ url }) => {
        const result = await runCli(args, { env: { VERBAL_URL: url } });
        expect(result.status, result.stdout).toBe(0);
        expect(oneJsonLine(result).data).toMatchObject(SNAPSHOT);
      },
    );
  });
});

describe("verbal words --state", () => {
  it("refuses another state before any request", async () => {
    await expectNoRequest(["words", "/p", "--state", "other"], "--state");
  });
});

describe("verbal edit on a project without an active source", () => {
  const empty = { ...sequenceView(), sequenceId: null, sourceId: null, revision: 0, transcriptVersion: null };

  it.each([
    ["undo", ["undo", "/p"]],
    ["redo", ["redo", "/p"]],
    ["cleanup apply --categories", ["cleanup", "apply", "/p", "--categories", "filler"]],
  ])("%s stops with no-source and sends no edit", async (_name, args) => {
    await withServer(
      (request, response) => reply(response, 200, empty),
      async ({ url, requests }) => {
        const result = await runCli(args, { env: { VERBAL_URL: url } });
        expect(result.status, result.stdout).toBe(1);
        expect(oneJsonLine(result).error).toMatchObject({ code: "no-source", status: 422 });
        expect(requests.map((r) => r.method)).toEqual(["GET"]);
      },
    );
  });
});
