/**
 * The consent to replace a file at an export destination (spec FR9).
 *
 * A request consents with the `replaceToken` that names the file at the
 * destination. The route calls this check last, directly before it creates the
 * job. The job calls `check` again directly before it publishes. A folder or a
 * special file is never replaced, so the request gets no token for it.
 */
import path from "node:path";
import {
  DestinationExistsError,
  assertDestinationUnchanged,
  destinationSignature,
  lstatEntry,
  type EntryStat,
  type Lstat,
} from "@verbal/media";
import { failure } from "./api-errors";
import type { ApiResponse } from "./jobs-api";

export type ReplaceConsent =
  | { ok: true; check: () => Promise<void> }
  | { ok: false; response: ApiResponse };

export async function requireReplaceConsent(
  outputPath: string,
  replaceToken: string | undefined,
  lstat: Lstat = lstatEntry,
): Promise<ReplaceConsent> {
  let observed: string | null;
  let entry: EntryStat | undefined;
  try {
    observed = await destinationSignature(outputPath, async (target) => {
      entry = await lstat(target);
      return entry;
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: `cannot check the export destination: ${typeof code === "string" ? code : "unknown"}`,
        },
      },
    };
  }
  // A link is an entry that a rename replaces, so it can have consent.
  const unfit =
    entry?.isDirectory?.() === true
      ? "a folder"
      : entry?.isFile?.() === false && entry.isSymbolicLink?.() === false
        ? "not an ordinary file"
        : undefined;
  if (observed !== null && unfit !== undefined) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: `Verbal cannot save the export as "${path.basename(outputPath)}", because that name is ${unfit}.`,
        },
      },
    };
  }
  if (observed !== null && replaceToken !== observed) {
    const refusal = new DestinationExistsError(
      "A file is at the output path. Choose a different name, or confirm that you want to replace it.",
      { token: observed, outputPath },
    );
    return { ok: false, response: failure(refusal) };
  }
  return { ok: true, check: () => assertDestinationUnchanged(outputPath, observed, lstat) };
}
