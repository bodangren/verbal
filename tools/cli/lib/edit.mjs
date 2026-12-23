// The part that each word-level edit command shares: the snapshot that the edit
// was made from (spec C2), and the one request of the edit route. Keys and
// proposal ids are bound to the read that gave them, so a command that takes
// them needs the snapshot of that read.
import { randomUUID } from "node:crypto";
import { CliError } from "./output.mjs";

const HISTORY_FLAGS = ["sequence-id", "revision"];
const WORD_FLAGS = [...HISTORY_FLAGS, "transcript-version"];

const flagOptions = (names) => Object.fromEntries(names.map((name) => [name, { type: "string" }]));

/** The options of undo and redo. */
export const HISTORY_OPTIONS = flagOptions(HISTORY_FLAGS);

/** The options of every command that edits words. */
export const WORD_OPTIONS = flagOptions([...WORD_FLAGS, "reason"]);

export function sequencePath(root) {
  return `/api/sequence?${new URLSearchParams({ root })}`;
}

function wholeNumber(value, name) {
  if (!/^\d+$/.test(value)) {
    throw new CliError("invalid-arguments", `--${name} takes a whole number from 0`);
  }
  return Number(value);
}

/**
 * The snapshot that the caller gave, or null without one. A part of a snapshot
 * ends the run before any request.
 */
function givenSnapshot(values, flags) {
  const given = flags.filter((name) => values[name] !== undefined);
  if (given.length === 0) return null;
  if (given.length !== flags.length || values["sequence-id"] === "") {
    const names = flags.map((name) => `--${name}`).join(", ");
    throw new CliError("invalid-arguments", `give all of ${names}, or none of them`);
  }
  return {
    sequenceId: values["sequence-id"],
    revision: wholeNumber(values.revision, "revision"),
    ...(flags.includes("transcript-version")
      ? { transcriptVersion: wholeNumber(values["transcript-version"], "transcript-version") }
      : {}),
  };
}

/** True when the intent names words or proposals of an earlier read. */
function namesASelection(intent) {
  return !["cleanup", "undo", "redo"].includes(intent.kind) || intent.proposalIds !== undefined;
}

/**
 * Sends one intent to the edit route. An intent that names an earlier selection
 * needs the snapshot of that read. Each other intent reads the sequence once
 * when the caller gave no snapshot. No refusal causes a new read.
 * `history` is true for undo and redo, which no transcript version binds.
 */
export async function sendEdit(client, { root, values, intent, history = false }) {
  const given = givenSnapshot(values, history ? HISTORY_FLAGS : WORD_FLAGS);
  if (given === null && namesASelection(intent)) {
    throw new CliError(
      "invalid-arguments",
      "give --sequence-id, --revision and --transcript-version of the read that gave the keys " +
        "or ids. verbal words, verbal find, verbal cleanup list and the answer of the last edit " +
        "print them",
    );
  }
  const snapshot = given ?? (await client.request("GET", sequencePath(root)));
  // A read without a sequence has no snapshot to send (spec FR3, `no-source`).
  if (snapshot.sequenceId === null) {
    throw new CliError("no-source", "The project has no active source.", { status: 422 });
  }
  return client.request("POST", "/api/sequence/edit", {
    body: {
      root,
      opId: randomUUID(),
      sequenceId: snapshot.sequenceId,
      expectedRevision: snapshot.revision,
      ...(history ? {} : { transcriptVersion: snapshot.transcriptVersion }),
      ...(values.reason === undefined ? {} : { reason: values.reason }),
      intent,
    },
  });
}
