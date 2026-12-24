import type { IncomingMessage, ServerResponse } from "node:http";
import type { SpeechSettings } from "@verbal/ai";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import {
  startPreviewBuild,
  type PreviewBuildStarter,
} from "../../../server/preview-job";
import { getJobRegistry } from "../../../server/registry";
import { createSpeechRuntime } from "../../../server/speech-provider";
import { SpeechStoreError } from "../../../server/speech-store";
import { asRecord, requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

export type { PreviewBuildRequest } from "../../../server/preview-job";

const realStarter: PreviewBuildStarter = async (input) => {
  const registry = await getJobRegistry();
  const runtime = createSpeechRuntime(input.root);
  return startPreviewBuild({
    registry,
    root: input.root,
    store: runtime.store,
    providerId: runtime.provider.id,
    request: input,
  });
};

let previewBuildStarter: PreviewBuildStarter | null = realStarter;

/** Test seam: replace the starter, or pass null to model an unavailable runtime. */
export function setPreviewBuildStarterForTests(starter: PreviewBuildStarter | null): void {
  previewBuildStarter = starter;
}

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

function requireBeats(
  value: unknown,
): { beatId: string; text: string; settings?: Partial<SpeechSettings> }[] {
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
    const language = requireLanguage(body["language"]);
    const scriptRevision = requireString(body["scriptRevision"], "scriptRevision");
    const beats = requireBeats(body["beats"]);
    const settings = optionalSettings(body["settings"]);
    const rawQuoteId = body["quoteId"];
    if (rawQuoteId !== undefined && typeof rawQuoteId !== "string") {
      throw invalid("quoteId must be a string.");
    }
    const quoteId = rawQuoteId === "all-cached" ? null : (rawQuoteId ?? null) as string | null;

    const runtime = createSpeechRuntime(root);
    const prepared = runtime.store.previewBuildContext({
      language,
      scriptRevision,
      beats,
      quoteId,
      ...(settings === undefined ? {} : { settings }),
    });

    if (previewBuildStarter === null) {
      throw new SpeechStoreError(
        "preview-build-unavailable",
        "Preview building is not available in this runtime.",
        503,
      );
    }

    const { jobId, run } = await previewBuildStarter({
      root,
      quoteId: prepared.quoteId,
      language,
      scriptRevision,
      beats,
      ...(settings === undefined ? {} : { settings }),
      requestKeys: prepared.requestKeys,
      parts: prepared.parts,
      beatRows: prepared.beatRows,
    });
    void run.catch(() => undefined);
    sendJson(response, { status: 202, body: { jobId } });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
