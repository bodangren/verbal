import type { IncomingMessage, ServerResponse } from "node:http";
import type { SpeechSettings } from "@verbal/ai";
import { failure } from "../../../server/api-errors";
import { methodNotAllowed, readJsonBody, sendJson } from "../../../server/http";
import { HEAR_MAX_CLIP_SECONDS, hearDurationSentence, runHearJob, type HearJobDeps, type HearJobRequest } from "../../../server/hear-job";
import { getJobRegistry } from "../../../server/registry";
import { recoverSpeechClaimsOnce } from "../../../server/speech-db";
import { createSpeechRuntime } from "../../../server/speech-provider";
import { SpeechStoreError } from "../../../server/speech-store";
import { asRecord, requireAbsolutePath, requireString } from "../../../server/validation";
import { withLocalRequest } from "../../../server/local-request";

export type HearStarter = (input: HearJobDeps & { jobId: string; request: HearJobRequest }) => Promise<{
  run: Promise<void>;
}>;

const realStarter: HearStarter = async (input) => ({
  run: runHearJob(
    {
      registry: input.registry,
      root: input.root,
      store: input.store,
      providerId: input.providerId,
      ...(input.runner === undefined ? {} : { runner: input.runner }),
      ...(input.clock === undefined ? {} : { clock: input.clock }),
    },
    { jobId: input.jobId, request: input.request },
  ),
});

let hearStarter: HearStarter | null = realStarter;

/** Test seam: replace the starter, or pass null to model an unavailable runtime. */
export function setHearStarterForTests(starter: HearStarter | null): void {
  hearStarter = starter;
}

/** Test seam: restore the production starter. */
export function resetHearStarterForTests(): void {
  hearStarter = realStarter;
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

function requireTargets(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalid("targets must be a list.");
  return value;
}

function requireRevision(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalid(`${field} must be a non-negative integer.`);
  }
  return value;
}

function requireVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw invalid("transcriptVersion must be a positive integer.");
  }
  return value;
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

    const prepared = runtime.store.prepareHear({
      language: requireLanguage(body["language"]),
      text: typeof body["text"] === "string" ? body["text"] : "",
      sequenceId: requireString(body["sequenceId"], "sequenceId"),
      expectedRevision: requireRevision(body["expectedRevision"], "expectedRevision"),
      transcriptVersion: requireVersion(body["transcriptVersion"]),
      targets: requireTargets(body["targets"]),
      ...(body["card"] === undefined ? {} : { card: body["card"] }),
      ...(body["settings"] === undefined ? {} : { settings: optionalSettings(body["settings"]) }),
    });
    const ready = runtime.store.readyHearPart(prepared.requestKey);
    if (ready.durationSeconds > HEAR_MAX_CLIP_SECONDS) {
      throw new SpeechStoreError(
        "limit-duration",
        hearDurationSentence(ready.durationSeconds),
        422,
      );
    }

    if (hearStarter === null) {
      throw new SpeechStoreError(
        "preview-build-unavailable",
        "Hearing is not available in this runtime.",
        503,
      );
    }
    const job = await registry.create("speech");
    const { run } = await hearStarter({
      registry,
      root,
      store: runtime.store,
      providerId: runtime.provider.id,
      jobId: job.id,
      request: {
        ...prepared,
        root,
        heardId: job.id,
        providerAssetId: ready.assetId,
      },
    });
    void run.catch(() => undefined);
    sendJson(response, { status: 202, body: { jobId: job.id, heardId: job.id, heardSettingsHash: prepared.settingsHash } });
  } catch (error) {
    sendJson(response, failure(error));
  }
}

export default withLocalRequest(handler);
