import { ProjectDb } from "@verbal/core/project-db";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { asRecord, requireAbsolutePath } from "./validation";

/**
 * Reads the project's published preview pointer.
 *
 * The revision is the current head revision of the preview sequence, read at
 * call time. A project without a pointer answers 404 `no-preview`.
 */
export function createPreviewPointerApi() {
  return {
    read(input: unknown): ApiResponse {
      try {
        const root = requireAbsolutePath(asRecord(input).root, "root");
        const db = ProjectDb.open(root);
        try {
          const pointer = db.previewPointer();
          if (pointer === null) {
            return {
              status: 404,
              body: { code: "no-preview", error: `no preview has been published at ${root}` },
            };
          }
          const history = db.sequenceHistory(pointer.sourceId);
          if (history === null) {
            return {
              status: 409,
              body: {
                code: "preview-sequence-missing",
                error: `the preview sequence for ${pointer.sourceId} is missing; rebuild the preview`,
              },
            };
          }
          return {
            status: 200,
            body: {
              sourceId: pointer.sourceId,
              sequenceId: pointer.sequenceId,
              revision: history.revision,
              transcriptVersion: pointer.transcriptVersion,
              scriptRevision: pointer.scriptRevision,
              previewIdentity: pointer.previewIdentity,
              createdAt: pointer.createdAt,
            },
          };
        } finally {
          db.close();
        }
      } catch (error) {
        return failure(error);
      }
    },
  };
}
