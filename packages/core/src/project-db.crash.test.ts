import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apply, fold, type LogEntry } from "@verbal/sequence";
import { workspaceAliases } from "../../../aliases";
import { PROJECT_DB_FILE, ProjectDb, initialState, type SourceRow } from "./project-db";

const SCRATCH = process.env.TMPDIR ?? tmpdir();
const KILL_AFTER = [20, 25, 30, 40, 50];
const WRITER_TIMEOUT_MS = 30_000;

let bundleDir = "";
let bundlePath = "";

beforeAll(async () => {
  bundleDir = mkdtempSync(path.join(SCRATCH, "verbal-crash-bundle-"));
  const input = fileURLToPath(new URL("./fixtures/project-db-writer.ts", import.meta.url));
  await build({
    input,
    resolve: { alias: workspaceAliases },
    platform: "node",
    external: [/^node:/],
    write: true,
    output: { format: "esm", dir: bundleDir, entryFileNames: "writer.mjs" },
  });
  bundlePath = path.join(bundleDir, "writer.mjs");
}, 60_000);

afterAll(() => {
  if (bundleDir !== "") {
    rmSync(bundleDir, { recursive: true, force: true });
  }
});

/** Runs the writer until it has printed `killAfter` ACK lines, then kills it.
 *  With `crashAt`, the writer instead exits itself inside the transaction on
 *  that op index (no ACK for it), and the kill machinery stays idle. */
async function runWriter(
  root: string,
  killAfter: number,
  options: { crashAt?: number } = {},
): Promise<number[]> {
  const child = spawn(process.execPath, [bundlePath, root], {
    stdio: ["ignore", "pipe", "pipe"],
    env:
      options.crashAt === undefined
        ? process.env
        : { ...process.env, VERBAL_WRITER_CRASH_AT: String(options.crashAt) },
  });

  const acked: number[] = [];
  let errors = "";
  let killed = false;

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    errors += chunk;
  });

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const match = /^ACK (\d+)$/.exec(line.trim());
    if (match === null) return;
    const revision = Number(match[1]);
    acked.push(revision);
    if (!killed && options.crashAt === undefined && acked.length >= killAfter) {
      killed = true;
      child.kill("SIGKILL");
    }
  });

  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => resolve());
  });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, WRITER_TIMEOUT_MS);

  try {
    await closed;
  } finally {
    clearTimeout(timer);
    lines.close();
  }

  if (options.crashAt === undefined) {
    expect(killed, `the writer stopped before ${killAfter} ACKs: ${errors}`).toBe(true);
  }
  return acked;
}

/** Reads the whole operations log with its own connection. */
function readLog(root: string): { rows: LogEntry[]; revisions: number[]; integrity: unknown } {
  const db = new DatabaseSync(path.join(root, PROJECT_DB_FILE));
  try {
    const rows = db
      .prepare(
        "SELECT seq, revision, op_id, payload_json, label FROM operations ORDER BY seq",
      )
      .all();
    const log = rows.map((row) => ({
      seq: Number(row["seq"]),
      opId: String(row["op_id"]),
      op: JSON.parse(String(row["payload_json"])) as LogEntry["op"],
      label: row["label"] === null ? null : String(row["label"]),
    }));
    const revisions = rows.map((row) => Number(row["revision"]));
    const integrity = db.prepare("PRAGMA integrity_check").get()?.["integrity_check"];
    return { rows: log, revisions, integrity };
  } finally {
    db.close();
  }
}

function setupProject(): { root: string; source: SourceRow; sequenceId: string } {
  const root = mkdtempSync(path.join(SCRATCH, "verbal-crash-project-"));
  const db = ProjectDb.create(root, { name: "Crash" });
  try {
    const hash = "c".repeat(64);
    const added = db.addSource({
      contentHash: hash,
      path: `assets/sources/${hash}.mp4`,
      mode: "copy",
      sizeBytes: 2048,
      mtimeMs: 1_700_000_000_000,
      durationSeconds: 100,
      hasVideo: true,
      hasAudio: true,
    });
    return { root, source: added.source, sequenceId: added.sequenceId };
  } finally {
    db.close();
  }
}

describe("project.db crash safety", () => {
  for (const killAfter of KILL_AFTER) {
    it(`keeps every acknowledged operation when killed after ${killAfter} ACKs`, async () => {
      const { root, source, sequenceId } = setupProject();
      try {
        const acked = await runWriter(root, killAfter);
        expect(acked).toEqual(Array.from({ length: acked.length }, (_, index) => index + 1));

        const db = ProjectDb.open(root);
        try {
          const view = db.view();
          const { rows, revisions, integrity } = readLog(root);

          expect(view.revision).toBe(rows.length);
          expect(revisions).toEqual(
            Array.from({ length: view.revision }, (_, index) => index + 1),
          );
          for (const revision of acked) {
            expect(revision).toBeLessThanOrEqual(view.revision);
            expect(revisions).toContain(revision);
          }

          const folded = fold(initialState(source, sequenceId), rows, apply);
          expect(view.items).toEqual(folded.state.items);
          expect(view.paragraphBreaks).toEqual(folded.state.paragraphBreaks);
          expect(view.undo).toEqual(folded.undo);
          expect(view.redo).toEqual(folded.redo);
          expect(integrity).toBe("ok");
        } finally {
          db.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
  }

  it("keeps no trace of an operation whose writer died inside the transaction", async () => {
    const crashAt = 3;
    const { root } = setupProject();
    try {
      const acked = await runWriter(root, crashAt, { crashAt });
      expect(acked).toEqual([1, 2, 3]);

      const { rows, revisions, integrity } = readLog(root);
      expect(rows.some((row) => row.opId === `crash-cut-${crashAt}`)).toBe(false);
      expect(revisions).toEqual([1, 2, 3]);
      expect(integrity).toBe("ok");

      const db = ProjectDb.open(root);
      try {
        const view = db.view();
        const clip = view.items.find((item) => item.kind === "clip");
        if (clip === undefined || clip.kind !== "clip" || view.sequenceId === null) {
          throw new Error("no clip");
        }
        const outcome = db.applyOperation(
          {
            opId: `crash-cut-${crashAt}`,
            sequenceId: view.sequenceId,
            expectedRevision: view.revision,
            op: {
              kind: "cut",
              targets: [
                {
                  itemId: clip.id,
                  inSeconds: clip.inSeconds,
                  outSeconds: Math.min(clip.inSeconds + 0.1, clip.outSeconds),
                },
              ],
            },
          },
          "cut again",
        );
        expect(outcome.status).toBe(200);
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
