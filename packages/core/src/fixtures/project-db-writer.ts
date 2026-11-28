import { PROJECT_DB_FILE, ProjectDb, type SequenceView } from "../project-db";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { Operation } from "@verbal/sequence";

/** Applies cuts until the process is killed; prints one ACK line per committed revision.
 *  With VERBAL_WRITER_CRASH_AT=<n>, the writer instead opens a transaction, inserts
 *  operation n, and exits before the COMMIT, on that op index. */

const arg = process.argv[2];
if (arg === undefined) {
  process.stderr.write("usage: project-db-writer <project root>\n");
  process.exit(2);
}
const root: string = arg;

const CUT_SECONDS = 0.1;
const MAX_CUTS = 100_000;
const CRASH_AT =
  process.env.VERBAL_WRITER_CRASH_AT !== undefined
    ? Number(process.env.VERBAL_WRITER_CRASH_AT)
    : null;

const db = ProjectDb.open(root);

/** Repeats applyOperation's insert without the COMMIT, then exits. */
function dieInsideTransaction(
  sequenceId: string,
  revision: number,
  op: Operation,
  index: number,
): never {
  const raw = new DatabaseSync(path.join(root, PROJECT_DB_FILE));
  raw.exec("BEGIN IMMEDIATE");
  raw.prepare(
    `INSERT INTO operations
       (sequence_id, revision, op_id, kind, payload_json, target_seq, label, state_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sequenceId,
    revision + 1,
    `crash-cut-${index}`,
    "cut",
    JSON.stringify(op),
    null,
    `cut ${index}`,
    "{}",
    new Date().toISOString(),
  );
  process.exit(70);
}

for (let index = 0; index < MAX_CUTS; index += 1) {
  const view: SequenceView = db.view();
  if (view.sequenceId === null) {
    throw new Error("The project has no active sequence.");
  }

  const clip = view.items.find((item) => item.kind === "clip");
  if (clip === undefined || clip.kind !== "clip") {
    break;
  }

  const outSeconds = Math.min(clip.inSeconds + CUT_SECONDS, clip.outSeconds);
  if (outSeconds <= clip.inSeconds) {
    break;
  }

  const op: Operation = {
    kind: "cut",
    targets: [{ itemId: clip.id, inSeconds: clip.inSeconds, outSeconds }],
  };

  if (CRASH_AT !== null && index === CRASH_AT) {
    dieInsideTransaction(view.sequenceId, view.revision, op, index);
  }

  const outcome = db.applyOperation(
    {
      opId: `crash-cut-${index}`,
      sequenceId: view.sequenceId,
      expectedRevision: view.revision,
      op,
    },
    `cut ${index}`,
  );

  if (outcome.status !== 200) {
    throw new Error(`The cut at ${index} was refused: ${JSON.stringify(outcome)}`);
  }

  process.stdout.write(`ACK ${outcome.view.revision}\n`);
}

db.close();
