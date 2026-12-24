// The word and search reads of one view (spec FR2). Both answer with the
// snapshot that an edit needs.
import { searchTranscript } from "@verbal/core";
import { ProjectDb, type SequenceView } from "@verbal/core/project-db";
import { recordedCutInput, toTranscriptDocument, type SequenceState } from "@verbal/sequence";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { openFailure } from "./sequence-api";
import { wordPositions } from "./talk-ranges";
import { requireAbsolutePath } from "./validation";

const MICROSECONDS = 1_000_000;

const STATES = ["kept", "removed", "all"];

function invalidQuery(message: string): ApiResponse {
  return { status: 400, body: { code: "invalid-query", message } };
}

/** The sequence state of a view. An empty view gives an empty state. */
function stateOf(view: SequenceView): SequenceState {
  return {
    sequenceId: view.sequenceId ?? "",
    sourceId: view.sourceId ?? "",
    sourceDurationSeconds: recordedCutInput(view.items, view.projection).sourceDurationSeconds,
    items: view.items,
    paragraphBreaks: view.paragraphBreaks,
  };
}

/** Reads the view of the project at `root` and builds the answer from it. */
function readView(root: unknown, answer: (view: SequenceView) => object): ApiResponse {
  try {
    const db = ProjectDb.open(requireAbsolutePath(root, "root"));
    try {
      const view = db.view();
      const { sequenceId, revision, transcriptVersion } = view;
      return { status: 200, body: { sequenceId, revision, transcriptVersion, ...answer(view) } };
    } finally {
      db.close();
    }
  } catch (error) {
    return openFailure(error) ?? failure(error);
  }
}

export function createSearchApi() {
  return {
    /** The words of the view with the output time of each kept word. */
    async words(query: { root: unknown; state?: string | null }): Promise<ApiResponse> {
      const state = query.state ?? "all";
      if (!STATES.includes(state)) return invalidQuery("state must be kept, removed or all");
      return readView(query.root, (view) => ({
        words: wordPositions(stateOf(view), view.projection)
          .filter(({ entry }) => state === "all" || entry.state === state)
          .map(({ entry, positionUs }) => ({
            key: entry.key,
            wordId: entry.wordId,
            text: entry.text,
            start: entry.start,
            end: entry.end,
            state: entry.state,
            paragraphStart: entry.paragraphStart,
            origin: entry.origin,
            outputSeconds: entry.state === "kept" ? positionUs / MICROSECONDS : null,
          })),
      }));
    },

    /** Every place of a phrase in the kept words, as keys and output seconds. */
    async search(query: { root: unknown; q: unknown }): Promise<ApiResponse> {
      const { q } = query;
      if (typeof q !== "string" || q.trim() === "") return invalidQuery("q is empty");
      return readView(query.root, (view) => {
        const state = stateOf(view);
        const { document } = toTranscriptDocument(state, view.projection);
        const positions = wordPositions(state, view.projection);
        const matches = searchTranscript(document, q).map(({ fromIndex, toIndex }) => {
          const first = positions[fromIndex]!;
          const last = positions[toIndex]!;
          const lastLengthUs = Math.round((last.entry.end - last.entry.start) * MICROSECONDS);
          return {
            fromKey: first.entry.key,
            toKey: last.entry.key,
            startSeconds: first.positionUs / MICROSECONDS,
            endSeconds: (last.positionUs + lastLengthUs) / MICROSECONDS,
          };
        });
        return { matches };
      });
    },
  };
}
