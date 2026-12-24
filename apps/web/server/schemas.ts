/**
 * The field checks that request schemas share.
 *
 * Each check calls the same rule as the modules, so a request gets the same
 * sentence from a schema as from a module. A check returns the value that the
 * module would use: a normalized path, or a trimmed text.
 */
import { ProjectError } from "@verbal/core";
import { z } from "zod";
import { optionalReplaceToken, requireAbsolutePath, requireString } from "./validation";

/** A schema field from a check that throws its sentence as a ProjectError. */
function checked<Value>(check: (value: unknown) => Value) {
  return z.unknown().transform((value, context): Value => {
    try {
      return check(value);
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      context.addIssue({
        code: "custom",
        message: error.message,
        params: { sentence: error.message },
      });
      return z.NEVER;
    }
  });
}

/** An absolute path without a null byte. `field` is the name that the sentence gives. */
export function absolutePath(field: string) {
  return checked((value) => requireAbsolutePath(value, field));
}

/** The project directory. The export routes name it `projectRoot` or `root`. */
export function projectRoot(field: "projectRoot" | "root") {
  return absolutePath(field);
}

/** A text that is not blank. */
export function requiredText(field: string) {
  return checked((value) => requireString(value, field));
}

/** A whole number at or above zero. */
export const revision = checked((value) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError("invalid-document", "revision must be a non-negative integer");
  }
  return value;
});

/** The consent to replace the file at the export destination. */
export const replaceToken = checked(optionalReplaceToken).optional();

/** For a route that reads the token after its own checks. */
export const replaceTokenRequest = z.looseObject({ replaceToken });

/** The id of a job. */
export const jobId = requiredText("jobId");
