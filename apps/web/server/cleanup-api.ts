import { ProjectError, type TranscriptDocument } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import {
  detectProposals,
  type AudioFix,
  type CleanupProposal,
} from "@verbal/cleanup";

/** The three fields that bind one proposal answer to one acknowledged view. */
export type CleanupBinding = {
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
};

/** What the review surface needs: the view binding, the proposals and fixes. */
export type CleanupResult = CleanupBinding & {
  proposals: CleanupProposal[];
  audioFixes: AudioFix[];
};

/** The recorded transcript of one view plus the binding read with it. */
export type CleanupView = {
  transcript: TranscriptDocument;
  binding: CleanupBinding;
};

export type CleanupApiDeps = {
  /** Reads the recorded transcript and its view binding at once. */
  readView: (root: string) => CleanupView | null;
  detect: (transcript: TranscriptDocument) => CleanupProposal[];
};

/** Reads the recorded-source transcript, without generated words, for Cleanup. */
export function readProjectSourceTranscriptView(root: string): TranscriptDocument | null {
  return readProjectCleanupView(root)?.transcript ?? null;
}

/** Reads the recorded transcript and the sequence version that produced it. */
export function readProjectCleanupView(root: string): CleanupView | null {
  const db = ProjectDb.open(root);
  try {
    const read = db.readCleanupView();
    if (
      read === null ||
      read.view.sequenceId === null ||
      read.view.transcriptVersion === null
    ) {
      return null;
    }
    return {
      transcript: read.transcript,
      binding: {
        sequenceId: read.view.sequenceId,
        revision: read.view.revision,
        transcriptVersion: read.view.transcriptVersion,
      },
    };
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
    readView: readProjectCleanupView,
    detect: (transcript) => detectProposals(transcript),
    ...overrides,
  };

  return {
    async proposals(root: string): Promise<CleanupResult> {
      const view = deps.readView(root);
      if (view === null) {
        throw new ProjectError("not-found", `no transcript at ${root}`);
      }

      return {
        ...view.binding,
        proposals: deps.detect(view.transcript),
        // Hum/rumble/level analysis needs the audio spectrum, which this build
        // does not analyse yet. The review renders the list when it is non-empty.
        audioFixes: [],
      };
    },
  };
}
