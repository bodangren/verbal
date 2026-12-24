import type { IncomingMessage, ServerResponse } from "node:http";
import type { SpeechSettings } from "@verbal/ai";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { getJobRegistry } from "../../../server/registry";
import { recoverSpeechClaimsOnce } from "../../../server/speech-db";
import { createSpeechRuntime } from "../../../server/speech-provider";
import {
  SpeechStoreError,
  type SpeechQuoteInput,
  type SpeechQuotePreviewInput,
  type SpeechQuotePunchInInput,
} from "../../../server/speech-store";
import { asRecord, requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

function invalid(message: string): SpeechStoreError {
  return new SpeechStoreError("invalid-request", message, 422);
}

function optionalSettings(value: unknown): Partial<SpeechSettings> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid("settings must be an object.");
  }
  return value as Partial<SpeechSettings>;
}

function requireLanguage(value: unknown): "th" | "en" {
  if (value !== "th" && value !== "en") {
    throw new SpeechStoreError("language-required", "Choose Thai or English first.", 422);
  }
  return value;
}

function previewInput(body: Record<string, unknown>): SpeechQuotePreviewInput {
  if (!Array.isArray(body["beats"])) {
    throw invalid("beats must be a list.");
  }
  const beats = body["beats"].map((raw) => {
    const beat = asRecord(raw);
    return {
      beatId: requireString(beat["beatId"], "beats[].beatId"),
      text: typeof beat["text"] === "string" ? beat["text"] : "",
      ...(beat["settings"] === undefined ? {} : { settings: optionalSettings(beat["settings"]) }),
    };
  });
  return {
    purpose: "preview",
    language: requireLanguage(body["language"]),
    scriptRevision: requireString(body["scriptRevision"], "scriptRevision"),
    beats,
    ...(body["settings"] === undefined ? {} : { settings: optionalSettings(body["settings"]) }),
  };
}

function punchInput(body: Record<string, unknown>): SpeechQuotePunchInInput {
  if (!Array.isArray(body["targets"])) {
    throw invalid("targets must be a list.");
  }
  return {
    purpose: "punch-in",
    language: requireLanguage(body["language"]),
    text: typeof body["text"] === "string" ? body["text"] : "",
    sequenceId: requireString(body["sequenceId"], "sequenceId"),
    expectedRevision: body["expectedRevision"] as number,
    transcriptVersion: body["transcriptVersion"] as number,
    targets: body["targets"],
    ...(body["card"] === undefined ? {} : { card: body["card"] }),
    ...(body["settings"] === undefined ? {} : { settings: optionalSettings(body["settings"]) }),
  };
}

function parseQuoteInput(value: unknown): SpeechQuoteInput {
  const body = asRecord(value);
  if (body["purpose"] === "preview") return previewInput(body);
  if (body["purpose"] === "punch-in") return punchInput(body);
  throw invalid('purpose must be "preview" or "punch-in".');
}

async function handler(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== "POST") {
    methodNotAllowed(response, "POST");
    return;
  }

  try {
    const body = asRecord(await readJsonBody(request));
    const root = requireAbsolutePath(body["root"], "root");
    const runtime = createSpeechRuntime(root);
    const registry = await getJobRegistry();
    const activeJobIds = registry
      .list()
      .filter((job) => job.status === "queued" || job.status === "running")
      .map((job) => job.id);
    recoverSpeechClaimsOnce(runtime.root, activeJobIds);
    const result = runtime.store.quote(parseQuoteInput(body));
    sendJson(response, { status: 200, body: result });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
