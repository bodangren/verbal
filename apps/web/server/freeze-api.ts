import { ProjectError } from "@verbal/core";
import { ProjectDb } from "@verbal/core/project-db";
import { freezeSequence, type FrozenMaster } from "@verbal/cleanup/freeze";
import { project } from "@verbal/sequence";
import { withProjectLock } from "./project-lock";

/** The cut list and anchor index of one sequence revision. */
export type FreezeResult = {
  master: FrozenMaster;
  /** The sequence revision this freeze was taken at. */
  revision: number;
};

/**
 * Freezes a project's active sequence into a cut list and anchor index.
 *
 * The store is the source of truth: the freeze reads the sequence state and
 * its projection from `project.db` and records its result in the `freezes`
 * table. The whole read-and-write runs under the project lock, so a freeze
 * never records a revision that a concurrent edit has already moved past.
 * It writes no `edit.json` file.
 */
export function createFreezeApi() {
  return {
    async freeze(root: string): Promise<FreezeResult> {
      return withProjectLock(root, async () => {
        const db = ProjectDb.open(root);
        try {
          const source = db.activeSource();
          if (source === null) {
            throw new ProjectError("not-found", `the project at ${root} has no media`);
          }

          const transcript = db.latestTranscript(source.id);
          if (transcript === null) {
            throw new ProjectError("not-found", `no transcript at ${root}`);
          }

          const view = db.view();
          if (view.sequenceId === null) {
            throw new ProjectError("not-found", `no sequence at ${root}`);
          }

          const state = db.stateAt(view.sequenceId, view.revision);
          if (state === null) {
            throw new ProjectError("not-found", `no sequence at ${root}`);
          }

          const master = freezeSequence({
            state,
            projection: project(state, transcript.words),
          });
          db.recordFreeze({
            sequenceId: view.sequenceId,
            revision: view.revision,
            fingerprint: master.fingerprint,
            cutlist: master,
          });

          return { master, revision: view.revision };
        } finally {
          db.close();
        }
      });
    },
  };
}
