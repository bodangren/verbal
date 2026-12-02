import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { createSpeechRuntime } from "./speech-provider";
import { asRecord, requireAbsolutePath, requireString } from "./validation";

/**
 * Reads the recorded cost of one speech job in cents.
 *
 * The sum covers the usage the provider reported for that job's sends.
 * An unknown job, or a sent row without a reported cost, answers null.
 */
export function createSpeechRecordedApi() {
  return {
    read(input: unknown): ApiResponse {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const jobId = requireString(body.jobId, "jobId");
        const runtime = createSpeechRuntime(root);
        const recordedPriceCents = runtime.store.recordedJobCents(jobId);
        return { status: 200, body: { recordedPriceCents } };
      } catch (error) {
        return failure(error);
      }
    },
  };
}
