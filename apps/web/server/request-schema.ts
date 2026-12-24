/**
 * The one place that parses a request body against a schema.
 *
 * A schema is a `z.looseObject`: an unknown key passes and nothing reads it.
 * The user gets one sentence for the first fault, in the order of the schema
 * fields. A sentence is our own text, never the text of Zod.
 */
import { ProjectError } from "@verbal/core";
import type { z } from "zod";
import { asRecord } from "./validation";

/** The sentence of the first fault: the schema's own, or one that names the field. */
function sentenceFor(issue: z.core.$ZodIssue | undefined, label: string): string {
  const own: unknown = issue?.code === "custom" ? issue.params?.sentence : undefined;
  if (typeof own === "string") return own;
  const field = issue?.path.map(String).join(".") || label;
  return `${field} is not valid`;
}

/**
 * Parses one request body.
 *
 * A body that is not an object counts as an empty object, so the sentence names
 * the first field. `label` names the request when a fault has no field.
 *
 * A check gives its sentence as a custom issue with `params.sentence`.
 *
 * @throws ProjectError `invalid-document`, which maps to HTTP 400.
 */
export function parseRequest<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
  label: string,
): z.output<Schema> {
  const result = schema.safeParse(asRecord(input));
  if (result.success) return result.data;
  throw new ProjectError("invalid-document", sentenceFor(result.error.issues[0], label));
}
