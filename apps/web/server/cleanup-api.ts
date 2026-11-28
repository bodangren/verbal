import { ProjectError, type TranscriptDocument } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import {
  detectProposals,
  type AudioFix,
  type CleanupProposal,
} from "@verbal/cleanup";

/** What the review surface needs: what to cut, and what to fix in the audio. */
export type CleanupResult = {
  proposals: CleanupProposal[];
  audioFixes: AudioFix[];
};

export type CleanupApiDeps = {
  /** Reads the adapter view of the active source. Null when there is no transcript. */
  readTranscriptView: (root: string) => TranscriptDocument | null;
  detect: (transcript: TranscriptDocument) => CleanupProposal[];
};

/** Reads the adapter view from the project store. */
export function readProjectTranscriptView(root: string): TranscriptDocument | null {
  const db = ProjectDb.open(root);
  try {
    return db.readTranscriptView();
  } finally {
    db.close();
  }
}

/**
 * Proposals for the stored transcript of a project.
 *
 * Detection runs on request against the current transcript view, so proposals
 * track the sequence instead of drifting from it as edits are saved.
 */
export function createCleanupApi(overrides: Partial<CleanupApiDeps> = {}) {
  const deps: CleanupApiDeps = {
    readTranscriptView: readProjectTranscriptView,
    detect: (transcript) => detectProposals(transcript),
    ...overrides,
  };

  return {
    async proposals(root: string): Promise<CleanupResult> {
      const transcript = deps.readTranscriptView(root);
      if (transcript === null) {
        throw new ProjectError("not-found", `no transcript at ${root}`);
      }

      return {
        proposals: deps.detect(transcript),
        // Hum/rumble/level analysis needs the audio spectrum, which this build
        // does not analyse yet. The review renders the list when it is non-empty.
        audioFixes: [],
      };
    },
  };
}
