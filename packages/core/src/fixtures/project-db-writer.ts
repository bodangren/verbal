import { ProjectDb } from "../project-db";

/** Applies cuts until the process is killed; prints one ACK line per committed revision. */

const root = process.argv[2];
if (root === undefined) {
  process.stderr.write("usage: project-db-writer <project root>\n");
  process.exit(2);
}

const CUT_SECONDS = 0.1;
const MAX_CUTS = 100_000;

const db = ProjectDb.open(root);

for (let index = 0; index < MAX_CUTS; index += 1) {
  const view = db.view();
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

  const outcome = db.applyOperation(
    {
      opId: `crash-cut-${index}`,
      sequenceId: view.sequenceId,
      expectedRevision: view.revision,
      op: { kind: "cut", targets: [{ itemId: clip.id, inSeconds: clip.inSeconds, outSeconds }] },
    },
    `cut ${index}`,
  );

  if (outcome.status !== 200) {
    throw new Error(`The cut at ${index} was refused: ${JSON.stringify(outcome)}`);
  }

  process.stdout.write(`ACK ${outcome.view.revision}\n`);
}

db.close();
