import type { IncomingMessage, ServerResponse } from "node:http";
import type { SpeechSettings } from "@verbal/ai";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { createSpeechRuntime } from "../../../server/speech-provider";
import { SpeechStoreError } from "../../../server/speech-store";
import { asRecord, requireAbsolutePath } from "../../../server/validation";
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

function optionalBeats(
  value: unknown,
): { beatId: string; text: string; settings?: Partial<SpeechSettings> }[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalid("beats must be a list.");
  return value.map((raw) => {
    const beat = asRecord(raw);
    if (typeof beat["beatId"] !== "string" || typeof beat["text"] !== "string") {
      throw invalid("Each beat needs a beatId and text.");
    }
    return {
      beatId: beat["beatId"],
      text: beat["text"],
      ...(beat["settings"] === undefined ? {} : { settings: optionalSettings(beat["settings"]) }),
    };
  });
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
    const result = runtime.store.quoteFromEditor({
      language: requireLanguage(body["language"]),
      ...(typeof body["scriptRevision"] === "string"
        ? { scriptRevision: body["scriptRevision"] }
        : {}),
      ...(body["beats"] === undefined ? {} : { beats: optionalBeats(body["beats"]) }),
      ...(body["settings"] === undefined ? {} : { settings: optionalSettings(body["settings"]) }),
    });
    sendJson(response, { status: 200, body: result });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
