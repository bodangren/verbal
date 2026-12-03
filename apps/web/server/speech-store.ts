import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AiError,
  DEFAULT_SPEECH_MODEL,
  resolveSpeechRequest,
  resolveSpeechSettings,
  type SpeechLanguage,
  type SpeechProvider,
  type SpeechRequest,
  type SpeechResult,
  type SpeechSettings,
  type SpeechWord,
} from "@verbal/ai";
import { canonicalJson } from "@verbal/storyboard/hash";
import { countWords, splitBeats } from "@verbal/takes";
import { checkPassage, type SequenceState, type SourceWord } from "@verbal/sequence";
import {
  planPreviewBeats,
  PreviewPlanError,
  previewRequestKey,
  previewRequestKeyFor,
  type PreviewPlan,
} from "./preview-plan";
import type { ProjectSpeechContext } from "./speech-db";
import {
  inTransaction,
  openSpeechDatabase,
  readProjectSpeechContext,
  recoverSpeechClaims,
  resolveSpeechAssetPath,
  speechAssetRelativePath,
  SPEECH_ASSET_DIR,
} from "./speech-db";
import {
  pricingFromDb,
  liveLanguageFromDb,
  isSpeechTextApprovedInDb,
  type SpeechPricingRow,
} from "./speech-pricing";

const QUOTE_TTL_MS = 15 * 60 * 1000;
const STALE_RUNNING_MS = 5 * 60 * 1000;

export type SpeechStoreErrorCode =
  | "live-disabled"
  | "pricing-missing"
  | "voice-missing"
  | "voice-consent-missing"
  | "language-required"
  | "language-not-approved"
  | "stale-preview-script"
  | "stale-revision"
  | "stale-transcript"
  | "context-mismatch"
  | "invalid-target"
  | "limit-words"
  | "limit-sentences"
  | "limit-duration"
  | "card-unvalidated"
  | "job-required"
  | "stale-job"
  | "text-not-approved"
  | "empty-text"
  | "empty-script"
  | "invalid-request"
  | "request-in-progress"
  | "request-not-running"
  | "quote-mismatch"
  | "quote-used"
  | "quote-expired"
  | "quote-stale"
  | "asset-conflict"
  | "invalid-state"
  | "already-sent"
  | "unknown-charge"
  | "unexpected-usage"
  | "prior-incomplete"
  | "speech-not-ready"
  | "preview-build-unavailable";

export class SpeechStoreError extends Error {
  readonly code: SpeechStoreErrorCode;
  readonly status: number;

  constructor(code: SpeechStoreErrorCode, message: string, status: number) {
    super(message);
    this.name = "SpeechStoreError";
    this.code = code;
    this.status = status;
  }
}

export type SpeechQuotePreviewInput = {
  purpose: "preview";
  language: SpeechLanguage;
  settings?: Partial<SpeechSettings>;
  scriptRevision: string;
  beats: { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
};

export type SpeechQuotePunchInInput = {
  purpose: "punch-in";
  language: SpeechLanguage;
  settings?: Partial<SpeechSettings>;
  text: string;
  sequenceId: string;
  expectedRevision: number;
  transcriptVersion: number;
  targets: unknown[];
  card?: unknown;
};

export type SpeechQuoteInput = SpeechQuotePreviewInput | SpeechQuotePunchInInput;

export type SpeechQuotePart = {
  ordinal: number;
  requestKey: string;
  characters: number;
  priceCents: number;
  cached: boolean;
  assetId: string | null;
  durationSeconds: number | null;
};

/** One quoted beat, echoed so the client can start the preview build. */
export type SpeechQuoteBeat = {
  beatId: string;
  text: string;
  settings?: Partial<SpeechSettings>;
};

export type SpeechQuoteResult = {
  quoteId: string | null;
  state: "quoted" | "all-cached";
  parts: SpeechQuotePart[];
  characters: number;
  priceCents: number;
  priceUsd: number;
  currency: "USD";
  pricingRevision: number;
  /** The model the batch is priced and sent with. */
  model: string;
  /** The project voice the batch speaks with. */
  voiceId: string;
  voiceConsentAt: string | null;
  expiresAt: string | null;
  cached: boolean;
  liveEnabled: boolean;
  /** The exact snapshot the quote priced; null for a punch-in quote. */
  scriptRevision: string | null;
  /** The exact beats the quote priced; null for a punch-in quote. */
  beats: SpeechQuoteBeat[] | null;
  liveNotice: string | null;
  breakdown: unknown;
};

export type SpeechConfirmInput = {
  quoteId: string;
  confirmationId: string;
  jobId?: string | null;
};

export type SpeechConfirmResult =
  | {
      status: "job";
      jobId: string | null;
      requestKeys: string[];
      confirmedPriceCents: number;
    }
  | {
      status: "ready";
      parts: SpeechQuotePart[];
      confirmedPriceCents: 0;
    };

export type SpeechPublishResult = {
  requestKey: string;
  assetId: string;
  stopBatch: boolean;
  reason: "usage-missing" | "unexpected-usage" | null;
};

/** The persisted request one send claim returns; the job never reads browser fields. */
export type SpeechSendClaim = {
  requestKey: string;
  jobId: string;
  quoteId: string;
  text: string;
  voiceId: string;
  language: SpeechLanguage;
  model: string;
  settingsJson: string;
  partCents: number;
  batchCents: number;
  pricing: SpeechPricingRow;
};

export type SpeechJobAsset = {
  requestKey: string;
  assetId: string;
  durationSeconds: number;
  words: unknown[];
};

export type SpeechJobSummary = {
  assets: SpeechJobAsset[];
  charged: boolean;
};

/** One ready part with its validated bytes, for a local build job. */
export type SpeechReadyPart = {
  requestKey: string;
  assetId: string;
  durationSeconds: number;
  words: SpeechWord[];
  data: Uint8Array;
};

/** One validated Hear request: no quote, provider call or job is created. */
export type HearPreparation = {
  projectId: string;
  sourceId: string;
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  language: SpeechLanguage;
  text: string;
  voiceId: string;
  model: string;
  requestKey: string;
  settingsJson: string;
  settingsHash: string;
  textHash: string;
  targets: { itemId: string; inSeconds: number; outSeconds: number }[];
  cardJson: string | null;
  coverSourceSeconds: number;
};

/** One rendered Hear result: the matched asset and its binding fields. */
export type HearRecord = {
  heardId: string;
  projectId: string;
  sourceId: string;
  sequenceId: string;
  transcriptVersion: number;
  revision: number;
  targetsJson: string;
  cardJson: string | null;
  textHash: string;
  settingsHash: string;
  assetId: string;
  providerAssetId: string;
  durationSeconds: number;
  wordsJson: string;
  coverSourceSeconds: number;
  createdAt: string;
  expiresAt: string;
};

export type SpeechStoreConfig = {
  root: string;
  provider: SpeechProvider;
  model?: string;
  env?: Record<string, string | undefined>;
  /** False when the live provider has no usable configuration, such as an API key. */
  configured?: boolean;
  now?: () => Date;
};

type PreparedPart = {
  requestKey: string;
  text: string;
  settingsJson: string;
  characters: number;
  firstOrdinal: number;
};

type PreparedQuote = {
  model: string;
  language: SpeechLanguage;
  voiceId: string;
  parts: PreparedPart[];
  texts: string[];
  context: Record<string, unknown>;
  scriptRevision: string | null;
  settingsHash: string | null;
  kind: "single" | "batch";
  beatLinks: { ordinal: number; beatId: string; requestKey: string }[];
};

type RequestRow = Record<string, unknown> & {
  request_key: string;
  provider: string;
  status: string;
  charge_state: string;
  asset_id: string | null;
  duration_seconds: number | null;
};

type QuoteRow = Record<string, unknown> & {
  id: string;
  project_id: string;
  purpose: string;
  kind: string;
  voice_id: string;
  model: string;
  language: SpeechLanguage;
  context_json: string;
  context_hash: string;
  script_revision: string | null;
  settings_hash: string | null;
  characters: number;
  part_count: number;
  beat_count: number;
  ordered_keys_hash: string;
  quote_hash: string;
  pricing_revision: number;
  voice_consent_at: string;
  price_cents: number;
  confirmed_price_cents: number | null;
  currency: string;
  breakdown_json: string;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  confirmation_id: string | null;
  job_id: string | null;
};

type QuotePartRow = Record<string, unknown> & {
  quote_id: string;
  request_key: string;
  first_ordinal: number;
  text: string;
  settings_json: string;
  characters: number;
  price_cents: number;
  confirmed_price_cents: number | null;
  cached: number;
  asset_id: string | null;
  duration_seconds: number | null;
  failure_revision: number;
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function zeroPricing(model: string): SpeechPricingRow {
  return {
    model,
    revision: 0,
    currency: "USD",
    usdPerCharacter: 0,
    firstUseFeeUsd: 0,
    approvedBy: "",
    approvedAt: "",
  };
}

export { previewRequestKey as speechRequestKey } from "./preview-plan";

function asStoreError(error: unknown): unknown {
  if (error instanceof SpeechStoreError) return error;
  if (error instanceof AiError) {
    return new SpeechStoreError("invalid-request", error.message, 422);
  }
  return error;
}

function resolveSettingsOrThrow(request: SpeechRequest, defaultModel: string): SpeechSettings {
  try {
    return resolveSpeechSettings(request, defaultModel);
  } catch (error) {
    throw asStoreError(error);
  }
}

function resolveRequestOrThrow(
  request: SpeechRequest,
  defaultModel: string,
): ReturnType<typeof resolveSpeechRequest> {
  try {
    return resolveSpeechRequest(request, defaultModel);
  } catch (error) {
    throw asStoreError(error);
  }
}

function pricePart(characters: number, pricing: SpeechPricingRow): number {
  return Math.ceil(characters * pricing.usdPerCharacter * 100 + pricing.firstUseFeeUsd * 100);
}

function readRequestRow(db: DatabaseSync, requestKey: string): RequestRow | null {
  const row = db.prepare("SELECT * FROM speech_requests WHERE request_key = ?").get(requestKey) as
    RequestRow | undefined;
  return row ?? null;
}

function readQuoteRow(db: DatabaseSync, quoteId: string): QuoteRow | null {
  const row = db.prepare("SELECT * FROM speech_quotes WHERE id = ?").get(quoteId) as
    QuoteRow | undefined;
  return row ?? null;
}

function readQuotePartRows(db: DatabaseSync, quoteId: string): QuotePartRow[] {
  return db
    .prepare("SELECT * FROM speech_quote_parts WHERE quote_id = ? ORDER BY first_ordinal")
    .all(quoteId) as QuotePartRow[];
}

function markAssetMissing(db: DatabaseSync, requestKey: string, nowIso: string): void {
  db.prepare(
    "UPDATE speech_requests SET status = 'failed', error_code = 'asset-missing', error_message = ?, failure_revision = failure_revision + 1, updated_at = ? WHERE request_key = ?",
  ).run("The cached speech file is missing or corrupt. Make a new quote.", nowIso, requestKey);
}

type CacheOutcome = {
  cached: boolean;
  assetId: string | null;
  durationSeconds: number | null;
};

function evaluateCache(
  db: DatabaseSync,
  root: string,
  providerId: "minimax" | "fake",
  requestKey: string,
  nowIso: string,
): CacheOutcome {
  const request = readRequestRow(db, requestKey);
  if (request === null || request.status !== "ready") {
    return { cached: false, assetId: null, durationSeconds: null };
  }
  if (request.provider !== providerId || typeof request.asset_id !== "string") {
    markAssetMissing(db, requestKey, nowIso);
    return { cached: false, assetId: null, durationSeconds: null };
  }
  const asset = db
    .prepare("SELECT * FROM speech_assets WHERE asset_id = ?")
    .get(request.asset_id) as Record<string, unknown> | undefined;
  if (
    asset === undefined ||
    asset["provider"] !== providerId ||
    asset["kind"] !== "provider" ||
    typeof asset["path"] !== "string"
  ) {
    markAssetMissing(db, requestKey, nowIso);
    return { cached: false, assetId: null, durationSeconds: null };
  }
  const file = resolveSpeechAssetPath(root, String(asset["path"]));
  if (file === null) {
    markAssetMissing(db, requestKey, nowIso);
    return { cached: false, assetId: null, durationSeconds: null };
  }
  try {
    const bytes = readFileSync(file);
    if (sha256(bytes) !== request.asset_id) {
      markAssetMissing(db, requestKey, nowIso);
      return { cached: false, assetId: null, durationSeconds: null };
    }
  } catch {
    markAssetMissing(db, requestKey, nowIso);
    return { cached: false, assetId: null, durationSeconds: null };
  }
  return {
    cached: true,
    assetId: request.asset_id,
    durationSeconds: typeof request.duration_seconds === "number" ? request.duration_seconds : null,
  };
}

function ensureLive(
  db: DatabaseSync,
  providerId: "minimax" | "fake",
  project: ProjectSpeechContext,
  model: string,
  language: SpeechLanguage,
  texts: readonly string[],
  env: Record<string, string | undefined>,
  expected?: { revision: number; consentAt: string },
): SpeechPricingRow {
  if (providerId === "fake") {
    return zeroPricing(model);
  }
  if (env["SPEECH_LIVE"] !== "1") {
    throw new SpeechStoreError(
      "live-disabled",
      "Live speech is off. The owner must enable it.",
      409,
    );
  }
  const pricing = pricingFromDb(db, model);
  if (pricing === null) {
    throw new SpeechStoreError(
      "pricing-missing",
      "No owner pricing row exists for this model.",
      409,
    );
  }
  if (project.voiceId === null) {
    throw new SpeechStoreError(
      "voice-missing",
      "Set the project voice before speech generation.",
      422,
    );
  }
  if (project.voiceConsentAt === null) {
    throw new SpeechStoreError(
      "voice-consent-missing",
      "Accept the own-voice sentence before speech generation.",
      409,
    );
  }
  if (expected !== undefined) {
    if (pricing.revision !== expected.revision || project.voiceConsentAt !== expected.consentAt) {
      throw new SpeechStoreError(
        "quote-stale",
        "The live approval changed. Make a new quote.",
        409,
      );
    }
  }
  const languageRow = liveLanguageFromDb(db, language);
  if (languageRow === null || languageRow.model !== model) {
    throw new SpeechStoreError(
      "language-not-approved",
      "The owner has not approved this live language and model.",
      409,
    );
  }
  if (language === "th") {
    for (const text of texts) {
      if (!isSpeechTextApprovedInDb(db, "th", text)) {
        throw new SpeechStoreError(
          "text-not-approved",
          "The owner has not approved this exact Thai text.",
          409,
        );
      }
    }
  }
  return pricing;
}

type EditorScriptDbRow = {
  script_revision: string;
  settings_hash: string;
  snapshot_json: string;
  speech_settings_json: string;
};

type SequenceDbRow = {
  id: string;
  source_id: string;
  revision: number;
  state_json: string;
};

type TranscriptDbRow = {
  version: number;
  words_json: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readEditorScriptRow(db: DatabaseSync, projectId: string): EditorScriptDbRow | null {
  const row = db.prepare("SELECT * FROM editor_scripts WHERE project_id = ?").get(projectId) as
    Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    script_revision: String(row["script_revision"]),
    settings_hash: String(row["settings_hash"]),
    snapshot_json: String(row["snapshot_json"]),
    speech_settings_json: String(row["speech_settings_json"]),
  };
}

function readSequenceRow(db: DatabaseSync, sequenceId: string): SequenceDbRow | null {
  const row = db
    .prepare("SELECT id, source_id, revision, state_json FROM sequences WHERE id = ?")
    .get(sequenceId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    id: String(row["id"]),
    source_id: String(row["source_id"]),
    revision: Number(row["revision"]),
    state_json: String(row["state_json"]),
  };
}

function readLatestTranscriptRow(db: DatabaseSync, sourceId: string): TranscriptDbRow | null {
  const row = db
    .prepare(
      "SELECT version, words_json FROM transcripts WHERE source_id = ? ORDER BY version DESC LIMIT 1",
    )
    .get(sourceId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return { version: Number(row["version"]), words_json: String(row["words_json"]) };
}

function parseScriptSnapshot(raw: string): { beatId: string; text: string }[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new SpeechStoreError(
      "stale-preview-script",
      "The editor snapshot is not valid JSON.",
      409,
    );
  }
  if (!Array.isArray(value)) {
    throw new SpeechStoreError("stale-preview-script", "The editor snapshot is not an array.", 409);
  }
  const beats: { beatId: string; text: string }[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item["beatId"] !== "string" || typeof item["text"] !== "string") {
      throw new SpeechStoreError("stale-preview-script", "The editor snapshot is invalid.", 409);
    }
    beats.push({ beatId: item["beatId"], text: item["text"] });
  }
  return beats;
}

type NormalizedTarget = { itemId: string; inSeconds: number; outSeconds: number };

function invalidTarget(message: string): SpeechStoreError {
  return new SpeechStoreError("invalid-target", message, 422);
}

function validatePunchTargets(
  state: SequenceState,
  targets: unknown[],
  words: SourceWord[],
): NormalizedTarget[] {
  if (targets.length === 0) {
    throw invalidTarget("Choose at least one recorded passage to replace.");
  }
  const indexById = new Map(state.items.map((item, index) => [item.id, index]));
  const normalized: NormalizedTarget[] = [];
  let previous: {
    index: number;
    item: { inSeconds: number; outSeconds: number };
    inSeconds: number;
    outSeconds: number;
  } | null = null;
  let total = 0;

  for (const raw of targets) {
    if (!isRecord(raw) || typeof raw["itemId"] !== "string") {
      throw invalidTarget("Each target must name a sequence item.");
    }
    const index = indexById.get(raw["itemId"]);
    if (index === undefined) {
      throw invalidTarget("A target names an item that is not in the sequence.");
    }
    const item = state.items[index];
    if (item === undefined || item.kind !== "clip") {
      throw invalidTarget("A punch-in target must be a recorded clip.");
    }
    const hasRange = "inSeconds" in raw || "outSeconds" in raw;
    const inSeconds = hasRange ? raw["inSeconds"] : item.inSeconds;
    const outSeconds = hasRange ? raw["outSeconds"] : item.outSeconds;
    if (
      typeof inSeconds !== "number" ||
      typeof outSeconds !== "number" ||
      !Number.isFinite(inSeconds) ||
      !Number.isFinite(outSeconds) ||
      !(inSeconds < outSeconds)
    ) {
      throw invalidTarget("A target must have a start before its end.");
    }
    if (inSeconds < item.inSeconds - 1e-9 || outSeconds > item.outSeconds + 1e-9) {
      throw invalidTarget("A target must stay inside one recorded clip.");
    }

    if (previous !== null) {
      if (index < previous.index) {
        throw invalidTarget("Targets must follow the sequence order.");
      }
      if (index === previous.index) {
        if (inSeconds < previous.outSeconds - 1e-9) {
          throw invalidTarget("Punch-in targets must not overlap.");
        }
        if (inSeconds > previous.outSeconds + 1e-6) {
          throw invalidTarget("A punch-in replaces one passage, without a kept fragment.");
        }
      } else {
        if (previous.outSeconds < previous.item.outSeconds - 1e-6) {
          throw invalidTarget("A punch-in replaces one passage, without a kept fragment.");
        }
        if (inSeconds > item.inSeconds + 1e-6) {
          throw invalidTarget("A punch-in replaces one passage, without a kept fragment.");
        }
        for (let between = previous.index + 1; between < index; between += 1) {
          if (state.items[between]?.kind !== "removed") {
            throw invalidTarget("A punch-in replaces one passage, without a kept fragment.");
          }
        }
      }
    }

    previous = { index, item, inSeconds, outSeconds };
    normalized.push({ itemId: item.id, inSeconds, outSeconds });
    total += outSeconds - inSeconds;
  }

  const passageRefusal = checkPassage(
    state,
    normalized.map((target) => {
      const itemIndex = indexById.get(target.itemId)!;
      const item = state.items[itemIndex]!;
      if (item.kind !== "clip") {
        throw invalidTarget("A punch-in target must be a recorded clip.");
      }
      return {
        itemId: target.itemId,
        itemIndex,
        itemFrom: Math.round(item.inSeconds * 1_000_000),
        itemTo: Math.round(item.outSeconds * 1_000_000),
        from: Math.round(target.inSeconds * 1_000_000),
        to: Math.round(target.outSeconds * 1_000_000),
      };
    }),
  );
  if (passageRefusal !== null) {
    throw invalidTarget("A punch-in replaces one passage, without a kept fragment.");
  }

  if (total > 30 + 1e-6) {
    throw new SpeechStoreError("limit-duration", "A punch-in replaces at most 30 seconds.", 422);
  }

  const hasWord = words.some((word) => {
    const midpoint = (word.start + word.end) / 2;
    return normalized.some(
      (target) => midpoint >= target.inSeconds && midpoint < target.outSeconds,
    );
  });
  if (!hasWord) {
    throw invalidTarget("The selected passage has no recorded word.");
  }
  return normalized;
}

function previewContext(
  db: DatabaseSync,
  project: ProjectSpeechContext,
  input: SpeechQuotePreviewInput,
  defaultModel: string,
): {
  baseSettings: SpeechSettings;
  beats: { beatId: string; text: string }[];
  scriptRevision: string;
  settingsHash: string;
} {
  const editor = readEditorScriptRow(db, project.id);
  if (editor === null) {
    throw new SpeechStoreError("empty-script", "The script has no saved editor snapshot.", 422);
  }
  if (input.scriptRevision !== editor.script_revision) {
    throw new SpeechStoreError(
      "stale-preview-script",
      "The script changed. Save it again before the preview.",
      409,
    );
  }
  let editorSettings: unknown;
  try {
    editorSettings = JSON.parse(editor.speech_settings_json);
  } catch {
    throw new SpeechStoreError("stale-preview-script", "The editor settings are invalid.", 409);
  }
  if (!isRecord(editorSettings)) {
    throw new SpeechStoreError("stale-preview-script", "The editor settings are invalid.", 409);
  }
  if (sha256(canonicalJson(editorSettings)) !== editor.settings_hash) {
    throw new SpeechStoreError("stale-preview-script", "The editor settings changed.", 409);
  }
  if (
    input.settings !== undefined &&
    sha256(canonicalJson(input.settings)) !== editor.settings_hash
  ) {
    throw new SpeechStoreError("stale-preview-script", "The editor settings changed.", 409);
  }
  const beats = parseScriptSnapshot(editor.snapshot_json);
  if (beats.length === 0) {
    throw new SpeechStoreError("empty-script", "The script has no beats to speak.", 422);
  }
  if (input.beats.length !== beats.length) {
    throw new SpeechStoreError(
      "stale-preview-script",
      "The preview beats do not match the saved script.",
      409,
    );
  }
  input.beats.forEach((beat, index) => {
    const expected = beats[index];
    if (expected === undefined || beat.beatId !== expected.beatId || beat.text !== expected.text) {
      throw new SpeechStoreError(
        "stale-preview-script",
        "The preview beats do not match the saved script.",
        409,
      );
    }
  });
  if (project.voiceId === null) {
    throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
  }
  return {
    baseSettings: resolveSettingsOrThrow(
      {
        text: "",
        voiceId: project.voiceId,
        language: input.language,
        settings: editorSettings as Partial<SpeechSettings>,
      },
      defaultModel,
    ),
    beats,
    scriptRevision: editor.script_revision,
    settingsHash: editor.settings_hash,
  };
}

function punchContext(
  db: DatabaseSync,
  project: ProjectSpeechContext,
  input: SpeechQuotePunchInInput,
  defaultModel: string,
): { resolved: ReturnType<typeof resolveSpeechRequest>; context: Record<string, unknown> } {
  if (input.card !== undefined) {
    throw new SpeechStoreError(
      "card-unvalidated",
      "A card-driven punch-in needs validated context before it can be paid.",
      422,
    );
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new SpeechStoreError(
      "invalid-request",
      "expectedRevision must be a non-negative integer.",
      422,
    );
  }
  if (!Number.isInteger(input.transcriptVersion) || input.transcriptVersion < 1) {
    throw new SpeechStoreError("invalid-request", "transcriptVersion must be at least 1.", 422);
  }
  if (!Array.isArray(input.targets)) {
    throw invalidTarget("Targets must be a list.");
  }
  if (project.voiceId === null) {
    throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
  }
  const resolved = resolveRequestOrThrow(
    {
      text: input.text,
      voiceId: project.voiceId,
      language: input.language,
      settings: input.settings,
    },
    defaultModel,
  );
  if (countWords(resolved.text, input.language) > 25) {
    throw new SpeechStoreError("limit-words", "A punch-in holds at most 25 words.", 422);
  }
  if (splitBeats(resolved.text, input.language).length > 1) {
    throw new SpeechStoreError("limit-sentences", "A punch-in holds one sentence only.", 422);
  }
  if (project.activeSourceId === null) {
    throw new SpeechStoreError("context-mismatch", "The project has no active recording.", 409);
  }
  const sequence = readSequenceRow(db, input.sequenceId);
  if (sequence === null || sequence.source_id !== project.activeSourceId) {
    throw new SpeechStoreError(
      "context-mismatch",
      "The sequence is not the active recording.",
      409,
    );
  }
  if (sequence.revision !== input.expectedRevision) {
    throw new SpeechStoreError("stale-revision", "The sequence changed.", 409);
  }
  const transcript = readLatestTranscriptRow(db, project.activeSourceId);
  if (transcript === null || transcript.version !== input.transcriptVersion) {
    throw new SpeechStoreError("stale-transcript", "The transcript changed.", 409);
  }
  let state: SequenceState;
  let words: SourceWord[];
  try {
    state = JSON.parse(sequence.state_json) as SequenceState;
    words = JSON.parse(transcript.words_json) as SourceWord[];
  } catch {
    throw new SpeechStoreError("context-mismatch", "The sequence or transcript is invalid.", 409);
  }
  if (!Array.isArray(state.items) || !Array.isArray(words)) {
    throw new SpeechStoreError("context-mismatch", "The sequence or transcript is invalid.", 409);
  }
  validatePunchTargets(state, input.targets, words);
  return {
    resolved,
    context: {
      projectId: project.id,
      sequenceId: input.sequenceId,
      expectedRevision: input.expectedRevision,
      transcriptVersion: input.transcriptVersion,
      targets: input.targets,
    },
  };
}

function planPreviewOrThrow(input: {
  beats: readonly { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
  language: SpeechLanguage;
  voiceId: string;
  providerId: "minimax" | "fake";
  settings: Partial<SpeechSettings>;
  defaultModel: string;
}): PreviewPlan {
  try {
    return planPreviewBeats(input);
  } catch (error) {
    if (error instanceof PreviewPlanError) {
      throw new SpeechStoreError(error.code as SpeechStoreErrorCode, error.message, error.status);
    }
    throw error;
  }
}

function prepareQuote(
  db: DatabaseSync,
  input: SpeechQuoteInput,
  providerId: "minimax" | "fake",
  project: ProjectSpeechContext,
  defaultModel: string,
): PreparedQuote {
  if (input.language !== "th" && input.language !== "en") {
    throw new SpeechStoreError("language-required", "Choose Thai or English first.", 422);
  }

  if (input.purpose === "preview") {
    const context = previewContext(db, project, input, defaultModel);
    const voiceId = project.voiceId;
    if (voiceId === null) {
      throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
    }
    const baseSettings = context.baseSettings;
    const plan = planPreviewOrThrow({
      beats: input.beats,
      language: input.language,
      voiceId,
      providerId,
      settings: baseSettings,
      defaultModel,
    });
    const parts: PreparedPart[] = plan.parts.map((part) => ({
      requestKey: part.requestKey,
      text: part.text,
      settingsJson: part.settingsJson,
      characters: part.characters,
      firstOrdinal: part.firstOrdinal,
    }));

    return {
      model: baseSettings.model,
      language: input.language,
      voiceId,
      parts,
      texts: plan.parts.map((part) => part.text),
      context: {
        projectId: project.id,
        scriptRevision: context.scriptRevision,
        settingsHash: context.settingsHash,
        language: input.language,
        voiceId,
        model: baseSettings.model,
        beats: context.beats,
      },
      scriptRevision: context.scriptRevision,
      settingsHash: context.settingsHash,
      kind: "batch",
      beatLinks: plan.beatRows,
    };
  }

  const punch = punchContext(db, project, input, defaultModel);
  const resolved = punch.resolved;
  const voiceId = project.voiceId;
  if (voiceId === null) {
    throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
  }
  return {
    model: resolved.settings.model,
    language: input.language,
    voiceId,
    parts: [
      {
        requestKey: previewRequestKeyFor(providerId, resolved),
        text: resolved.text,
        settingsJson: canonicalJson(resolved.settings),
        characters: Array.from(resolved.text).length,
        firstOrdinal: 0,
      },
    ],
    texts: [resolved.text],
    context: punch.context,
    scriptRevision: null,
    settingsHash: null,
    kind: "single",
    beatLinks: [],
  };
}

function quoteHashFor(parts: readonly { requestKey: string; cached: boolean }[]): string {
  return sha256(canonicalJson(parts.map((part) => [part.requestKey, part.cached])));
}

function orderedKeysHashFor(parts: readonly { requestKey: string }[]): string {
  return sha256(canonicalJson(parts.map((part) => part.requestKey)));
}

function breakdownFor(
  providerId: "minimax" | "fake",
  pricing: SpeechPricingRow,
  parts: readonly SpeechQuotePart[],
): unknown {
  return {
    provider: providerId,
    pricing: {
      revision: pricing.revision,
      usdPerCharacter: pricing.usdPerCharacter,
      firstUseFeeUsd: pricing.firstUseFeeUsd,
    },
    parts: parts.map((part) => ({
      ordinal: part.ordinal,
      requestKey: part.requestKey,
      characters: part.characters,
      priceCents: part.priceCents,
      cached: part.cached,
    })),
    totals: {
      characters: parts.reduce((sum, part) => sum + part.characters, 0),
      priceCents: parts.reduce((sum, part) => sum + part.priceCents, 0),
      currency: "USD",
    },
  };
}

function quoteResult(
  quoteId: string | null,
  parts: SpeechQuotePart[],
  pricingRevision: number,
  model: string,
  voiceId: string,
  voiceConsentAt: string | null,
  expiresAt: string | null,
  cached: boolean,
  breakdown: unknown,
  liveEnabled: boolean,
): SpeechQuoteResult {
  const characters = parts.reduce((sum, part) => sum + part.characters, 0);
  const priceCents = parts.reduce((sum, part) => sum + part.priceCents, 0);
  return {
    quoteId,
    state: cached ? "all-cached" : "quoted",
    parts,
    characters,
    priceCents,
    priceUsd: priceCents / 100,
    currency: "USD",
    pricingRevision,
    model,
    voiceId,
    voiceConsentAt,
    expiresAt,
    cached,
    liveEnabled,
    liveNotice: liveEnabled ? null : "Live speech is off. The owner must enable it.",
    breakdown,
    scriptRevision: null,
    beats: null,
  };
}

function quotePartView(part: QuotePartRow): SpeechQuotePart {
  return {
    ordinal: Number(part.first_ordinal),
    requestKey: String(part.request_key),
    characters: Number(part.characters),
    priceCents: Number(part.price_cents),
    cached: Number(part.cached) === 1,
    assetId: typeof part.asset_id === "string" ? part.asset_id : null,
    durationSeconds: typeof part.duration_seconds === "number" ? part.duration_seconds : null,
  };
}

function confirmedQuoteFor(
  db: DatabaseSync,
  requestKey: string,
  jobId: string,
  providerId: "minimax" | "fake",
  model: string,
): {
  quoteId: string;
  partCents: number;
  batchCents: number;
  pricing: SpeechPricingRow;
} | null {
  const row = db
    .prepare(
      `SELECT q.id AS quote_id, q.confirmed_price_cents AS batch_cents,
              q.breakdown_json AS breakdown_json,
              p.confirmed_price_cents AS part_cents
       FROM speech_quote_parts p
       JOIN speech_quotes q ON q.id = p.quote_id
       WHERE p.request_key = ? AND q.job_id = ? AND q.consumed_at IS NOT NULL
       LIMIT 1`,
    )
    .get(requestKey, jobId) as Record<string, unknown> | undefined;
  if (row === undefined) return null;

  return {
    quoteId: String(row["quote_id"]),
    partCents: Number(row["part_cents"]),
    batchCents: Number(row["batch_cents"]),
    pricing: pricingFromQuote(String(row["breakdown_json"]), providerId, model),
  };
}

function storedBatchCents(db: DatabaseSync, quoteId: string): number {
  const rows = db
    .prepare(
      `SELECT r.cost_usd AS cost_usd
       FROM speech_quote_parts p
       LEFT JOIN speech_requests r ON r.request_key = p.request_key
       WHERE p.quote_id = ? AND p.confirmed_price_cents IS NOT NULL
         AND p.confirmed_price_cents > 0`,
    )
    .all(quoteId) as { cost_usd: number | null }[];
  return rows.reduce(
    (sum, row) => sum + (typeof row.cost_usd === "number" ? Math.round(row.cost_usd * 100) : 0),
    0,
  );
}

function assertQuoteContextStillValid(
  db: DatabaseSync,
  project: ProjectSpeechContext,
  quote: QuoteRow,
): void {
  if (quote.project_id !== project.id) {
    throw new SpeechStoreError("quote-stale", "The project changed. Make a new quote.", 409);
  }
  if (project.voiceId === null || project.voiceId !== quote.voice_id) {
    throw new SpeechStoreError(
      "quote-stale",
      "The project voice changed. Make a new quote.",
      409,
    );
  }
  if ((project.voiceConsentAt ?? "") !== quote.voice_consent_at) {
    throw new SpeechStoreError(
      "quote-stale",
      "The voice consent changed. Make a new quote.",
      409,
    );
  }

  let context: Record<string, unknown>;
  try {
    const parsed = JSON.parse(quote.context_json) as unknown;
    if (!isRecord(parsed)) throw new Error("not an object");
    context = parsed;
  } catch {
    throw new SpeechStoreError("quote-stale", "The quote context is invalid.", 409);
  }

  if (quote.purpose === "preview") {
    const editor = readEditorScriptRow(db, quote.project_id);
    if (
      editor === null ||
      editor.script_revision !== quote.script_revision ||
      editor.settings_hash !== quote.settings_hash
    ) {
      throw new SpeechStoreError("quote-stale", "The script or settings changed.", 409);
    }
    let beats: { beatId: string; text: string }[];
    try {
      beats = parseScriptSnapshot(editor.snapshot_json);
    } catch {
      throw new SpeechStoreError("quote-stale", "The saved script changed.", 409);
    }
    const contextBeats = context["beats"];
    if (!Array.isArray(contextBeats) || contextBeats.length !== beats.length) {
      throw new SpeechStoreError("quote-stale", "The saved script changed.", 409);
    }
    for (let index = 0; index < beats.length; index += 1) {
      const beat = contextBeats[index];
      if (
        !isRecord(beat) ||
        beat["beatId"] !== beats[index]!.beatId ||
        beat["text"] !== beats[index]!.text
      ) {
        throw new SpeechStoreError("quote-stale", "The saved script changed.", 409);
      }
    }
    return;
  }

  if (quote.purpose === "punch-in") {
    if (project.activeSourceId === null) {
      throw new SpeechStoreError("quote-stale", "The active recording changed.", 409);
    }
    const sequenceId = context["sequenceId"];
    const expectedRevision = context["expectedRevision"];
    const transcriptVersion = context["transcriptVersion"];
    if (
      typeof sequenceId !== "string" ||
      typeof expectedRevision !== "number" ||
      typeof transcriptVersion !== "number"
    ) {
      throw new SpeechStoreError("quote-stale", "The punch-in context is invalid.", 409);
    }
    const sequence = readSequenceRow(db, sequenceId);
    if (
      sequence === null ||
      sequence.source_id !== project.activeSourceId ||
      sequence.revision !== expectedRevision
    ) {
      throw new SpeechStoreError("quote-stale", "The sequence changed.", 409);
    }
    const transcript = readLatestTranscriptRow(db, project.activeSourceId);
    if (transcript === null || transcript.version !== transcriptVersion) {
      throw new SpeechStoreError("quote-stale", "The transcript changed.", 409);
    }
  }
}

function confirmationKeys(quote: QuoteRow): string[] | null {
  try {
    const breakdown = JSON.parse(quote.breakdown_json) as unknown;
    if (!isRecord(breakdown) || !isRecord(breakdown["confirmation"])) return null;
    const keys = breakdown["confirmation"]["requestKeys"];
    return Array.isArray(keys) && keys.every((key) => typeof key === "string") ? keys : null;
  } catch {
    return null;
  }
}

function withConfirmation(
  breakdownJson: string,
  requestKeys: readonly string[],
  jobId: string | null,
  parts: readonly SpeechQuotePart[],
): string {
  let breakdown: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(breakdownJson) as unknown;
    if (isRecord(parsed)) breakdown = parsed;
  } catch {
    breakdown = {};
  }
  return JSON.stringify({
    ...breakdown,
    confirmation: {
      requestKeys,
      jobId,
      parts: parts.map((part) => ({
        ordinal: part.ordinal,
        requestKey: part.requestKey,
        characters: part.characters,
        priceCents: part.priceCents,
        cached: part.cached,
        assetId: part.assetId,
        durationSeconds: part.durationSeconds,
      })),
    },
  });
}

/** The confirmed part views stored with the quote, or null when absent. */
function confirmationParts(quote: QuoteRow): SpeechQuotePart[] | null {
  try {
    const breakdown = JSON.parse(quote.breakdown_json) as unknown;
    if (!isRecord(breakdown) || !isRecord(breakdown["confirmation"])) return null;
    const raw = breakdown["confirmation"]["parts"];
    if (!Array.isArray(raw)) return null;
    const parts: SpeechQuotePart[] = [];
    for (const item of raw) {
      if (!isRecord(item)) return null;
      if (
        typeof item["ordinal"] !== "number" ||
        typeof item["requestKey"] !== "string" ||
        typeof item["characters"] !== "number" ||
        typeof item["priceCents"] !== "number" ||
        typeof item["cached"] !== "boolean"
      ) {
        return null;
      }
      parts.push({
        ordinal: item["ordinal"],
        requestKey: item["requestKey"],
        characters: item["characters"],
        priceCents: item["priceCents"],
        cached: item["cached"],
        assetId: typeof item["assetId"] === "string" ? item["assetId"] : null,
        durationSeconds:
          typeof item["durationSeconds"] === "number" ? item["durationSeconds"] : null,
      });
    }
    return parts;
  } catch {
    return null;
  }
}

function pricingFromQuote(
  breakdownJson: string,
  providerId: "minimax" | "fake",
  model: string,
): SpeechPricingRow {
  if (providerId === "fake") return zeroPricing(model);
  try {
    const breakdown = JSON.parse(breakdownJson) as unknown;
    if (!isRecord(breakdown) || !isRecord(breakdown["pricing"])) {
      throw new Error("no pricing");
    }
    const pricing = breakdown["pricing"];
    if (
      typeof pricing["revision"] !== "number" ||
      typeof pricing["usdPerCharacter"] !== "number" ||
      typeof pricing["firstUseFeeUsd"] !== "number"
    ) {
      throw new Error("bad pricing");
    }
    return {
      model,
      revision: pricing["revision"],
      currency: "USD",
      usdPerCharacter: pricing["usdPerCharacter"],
      firstUseFeeUsd: pricing["firstUseFeeUsd"],
      approvedBy: "",
      approvedAt: "",
    };
  } catch {
    throw new SpeechStoreError("pricing-missing", "The confirmed quote has no valid pricing.", 409);
  }
}

export function createSpeechStore(config: SpeechStoreConfig) {
  const root = config.root;
  const providerId = config.provider.id;
  const model = config.model ?? DEFAULT_SPEECH_MODEL;
  const env = config.env ?? process.env;
  const configured = config.configured ?? true;
  const now = config.now ?? (() => new Date());

  return {
    requestKey(request: SpeechRequest): string {
      return previewRequestKey(providerId, request, model);
    },

    quote(input: SpeechQuoteInput): SpeechQuoteResult {
      const liveEnabled = env["SPEECH_LIVE"] === "1";
      const db = openSpeechDatabase(root);
      try {
        const project = readProjectSpeechContext(db);
        if (project.voiceId === null) {
          throw new SpeechStoreError(
            "voice-missing",
            "Set the project voice before speech generation.",
            422,
          );
        }
        const prepared = prepareQuote(db, input, providerId, project, model);
        const nowDate = now();
        const nowIso = nowDate.toISOString();

        return inTransaction(db, () => {
          const parts: SpeechQuotePart[] = prepared.parts.map((part) => ({
            ordinal: part.firstOrdinal,
            requestKey: part.requestKey,
            characters: part.characters,
            priceCents: 0,
            cached: false,
            assetId: null,
            durationSeconds: null,
          }));

          for (const part of parts) {
            const cache = evaluateCache(db, root, providerId, part.requestKey, nowIso);
            part.cached = cache.cached;
            part.assetId = cache.assetId;
            part.durationSeconds = cache.durationSeconds;
          }

          const missing = parts.filter((part) => !part.cached);
          let pricing = zeroPricing(prepared.model);
          if (missing.length > 0 && providerId === "minimax") {
            pricing = ensureLive(
              db,
              providerId,
              project,
              prepared.model,
              prepared.language,
              prepared.texts,
              env,
            );
          } else if (missing.length === 0 && providerId === "minimax") {
            pricing = pricingFromDb(db, prepared.model) ?? pricing;
          }

          if (missing.length > 0 && providerId === "minimax" && !configured) {
            throw new AiError("not-configured", "a speech API key is required");
          }

          for (const part of parts) {
            part.priceCents = part.cached ? 0 : pricePart(part.characters, pricing);
          }

          const allCached = missing.length === 0;
          const breakdown = breakdownFor(providerId, pricing, parts);
          if (allCached) {
            return quoteResult(
              null,
              parts,
              pricing.revision,
              prepared.model,
              prepared.voiceId,
              project.voiceConsentAt,
              null,
              true,
              breakdown,
              liveEnabled,
            );
          }

          const quoteId = randomUUID();
          const expiresAt = new Date(nowDate.getTime() + QUOTE_TTL_MS).toISOString();
          const orderedKeysHash = orderedKeysHashFor(parts);
          const quoteHash = quoteHashFor(parts);
          const priceCents = parts.reduce((sum, part) => sum + part.priceCents, 0);

          for (const part of missing) {
            const request = readRequestRow(db, part.requestKey);
            if (request !== null && request.status === "running") {
              throw new SpeechStoreError(
                "request-in-progress",
                "This speech request is already running.",
                409,
              );
            }
            if (request === null) {
              db.prepare(
                `INSERT INTO speech_requests
                   (request_key, provider, project_id, voice_id, model, language, text,
                    settings_json, characters, pricing_revision, status, charge_state,
                    created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 'none', ?, ?)`,
              ).run(
                part.requestKey,
                providerId,
                project.id,
                prepared.voiceId,
                prepared.model,
                prepared.language,
                prepared.parts.find((candidate) => candidate.requestKey === part.requestKey)
                  ?.text ?? "",
                prepared.parts.find((candidate) => candidate.requestKey === part.requestKey)
                  ?.settingsJson ?? "{}",
                part.characters,
                pricing.revision,
                nowIso,
                nowIso,
              );
            }
          }

          db.prepare(
            `INSERT INTO speech_quotes
               (id, project_id, purpose, kind, voice_id, model, language, context_json,
                context_hash, script_revision, settings_hash, characters, part_count,
                beat_count, ordered_keys_hash, quote_hash, pricing_revision,
                voice_consent_at, price_cents, currency, breakdown_json, created_at,
                expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?)`,
          ).run(
            quoteId,
            project.id,
            input.purpose,
            prepared.kind,
            prepared.voiceId,
            prepared.model,
            prepared.language,
            canonicalJson(prepared.context),
            sha256(canonicalJson(prepared.context)),
            prepared.scriptRevision,
            prepared.settingsHash,
            parts.reduce((sum, part) => sum + part.characters, 0),
            parts.length,
            prepared.beatLinks.length,
            orderedKeysHash,
            quoteHash,
            pricing.revision,
            project.voiceConsentAt ?? "",
            priceCents,
            JSON.stringify(breakdown),
            nowIso,
            expiresAt,
          );

          const insertPart = db.prepare(
            `INSERT INTO speech_quote_parts
               (quote_id, request_key, first_ordinal, text, settings_json, characters,
                price_cents, confirmed_price_cents, cached, asset_id, duration_seconds,
                failure_revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
          );
          for (const part of parts) {
            const preparedPart = prepared.parts.find(
              (candidate) => candidate.requestKey === part.requestKey,
            );
            if (preparedPart === undefined) throw new Error("missing prepared part");
            const request = readRequestRow(db, part.requestKey);
            insertPart.run(
              quoteId,
              part.requestKey,
              part.ordinal,
              preparedPart.text,
              preparedPart.settingsJson,
              part.characters,
              part.priceCents,
              part.cached ? 1 : 0,
              part.assetId,
              part.durationSeconds,
              typeof request?.failure_revision === "number" ? request.failure_revision : 0,
            );
          }
          const insertBeat = db.prepare(
            "INSERT INTO speech_quote_beats (quote_id, ordinal, beat_id, request_key) VALUES (?, ?, ?, ?)",
          );
          for (const link of prepared.beatLinks) {
            insertBeat.run(quoteId, link.ordinal, link.beatId, link.requestKey);
          }

          return quoteResult(
            quoteId,
            parts,
            pricing.revision,
            prepared.model,
            prepared.voiceId,
            project.voiceConsentAt,
            expiresAt,
            false,
            breakdown,
            liveEnabled,
          );
        });
      } finally {
        db.close();
      }
    },

    quoteFromEditor(input: {
      language: SpeechLanguage;
      scriptRevision?: string;
      beats?: readonly { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
      settings?: Partial<SpeechSettings>;
    }): SpeechQuoteResult {
      const db = openSpeechDatabase(root);
      let snapshot: ReturnType<typeof parseScriptSnapshot>;
      let scriptRevision: string;
      try {
        const project = readProjectSpeechContext(db);
        const editor = readEditorScriptRow(db, project.id);
        if (editor === null) {
          throw new SpeechStoreError("empty-script", "The script has no saved editor snapshot.", 422);
        }
        scriptRevision = editor.script_revision;
        snapshot = parseScriptSnapshot(editor.snapshot_json);
      } finally {
        db.close();
      }
      if (input.scriptRevision !== undefined && input.scriptRevision !== scriptRevision) {
        throw new SpeechStoreError(
          "stale-preview-script",
          "The script changed. Save it again before the preview.",
          409,
        );
      }
      if (input.beats !== undefined) {
        if (input.beats.length !== snapshot.length) {
          throw new SpeechStoreError(
            "stale-preview-script",
            "The preview beats do not match the saved script.",
            409,
          );
        }
        input.beats.forEach((beat, index) => {
          const expected = snapshot[index];
          if (
            expected === undefined ||
            beat.beatId !== expected.beatId ||
            beat.text !== expected.text
          ) {
            throw new SpeechStoreError(
              "stale-preview-script",
              "The preview beats do not match the saved script.",
              409,
            );
          }
        });
      }
      const beats: SpeechQuoteBeat[] = snapshot.map((beat, index) => {
        const supplied = input.beats?.[index];
        return {
          beatId: beat.beatId,
          text: beat.text,
          ...(supplied?.settings === undefined ? {} : { settings: supplied.settings }),
        };
      });
      const result = this.quote({
        purpose: "preview",
        language: input.language,
        scriptRevision,
        beats,
        ...(input.settings === undefined ? {} : { settings: input.settings }),
      });
      return { ...result, scriptRevision, beats };
    },

    previewBuildContext(input: {
      language: SpeechLanguage;
      scriptRevision: string;
      beats: { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
      settings?: Partial<SpeechSettings>;
      quoteId?: string | null;
    }): {
      quoteId: string | null;
      requestKeys: string[];
      parts: SpeechQuotePart[];
      beatRows: { ordinal: number; beatId: string; requestKey: string }[];
    } {
      const db = openSpeechDatabase(root);
      try {
        const project = readProjectSpeechContext(db);
        const context = previewContext(
          db,
          project,
          {
            purpose: "preview",
            language: input.language,
            scriptRevision: input.scriptRevision,
            beats: input.beats,
            ...(input.settings === undefined ? {} : { settings: input.settings }),
          },
          model,
        );
        const voiceId = project.voiceId;
        if (voiceId === null) {
          throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
        }
        const plan = planPreviewOrThrow({
          beats: input.beats,
          language: input.language,
          voiceId,
          providerId,
          settings: context.baseSettings,
          defaultModel: model,
        });

        let quote: QuoteRow | null = null;
        let orderedKeys = plan.parts.map((part) => part.requestKey);
        let parts: SpeechQuotePart[] = plan.parts.map((part) => ({
          ordinal: part.firstOrdinal,
          requestKey: part.requestKey,
          characters: part.characters,
          priceCents: 0,
          cached: true,
          assetId: null,
          durationSeconds: null,
        }));

        if (input.quoteId !== undefined && input.quoteId !== null && input.quoteId !== "") {
          quote = readQuoteRow(db, input.quoteId);
          if (quote === null) {
            throw new SpeechStoreError(
              "quote-stale",
              "The quote is not available for this project. Make a new quote.",
              409,
            );
          }
          if (quote.project_id !== project.id) {
            throw new SpeechStoreError("quote-stale", "The quote belongs to another project.", 409);
          }
          if (
            quote.purpose !== "preview" ||
            quote.script_revision !== context.scriptRevision ||
            quote.settings_hash !== context.settingsHash
          ) {
            throw new SpeechStoreError("quote-stale", "The script or settings changed.", 409);
          }
          const currentRevision =
            providerId === "fake" ? 0 : (pricingFromDb(db, quote.model)?.revision ?? 0);
          if (quote.pricing_revision !== currentRevision) {
            throw new SpeechStoreError("quote-stale", "The pricing changed. Make a new quote.", 409);
          }
          const beatKeys = db
            .prepare(
              "SELECT request_key FROM speech_quote_beats WHERE quote_id = ? ORDER BY ordinal",
            )
            .all(quote.id) as { request_key: string }[];
          if (
            beatKeys.length !== plan.beatRows.length ||
            beatKeys.some((row, index) => row.request_key !== plan.beatRows[index]?.requestKey)
          ) {
            throw new SpeechStoreError("quote-stale", "The preview beats changed.", 409);
          }
          const rows = readQuotePartRows(db, quote.id);
          if (rows.length !== plan.parts.length) {
            throw new SpeechStoreError("quote-stale", "The quote parts changed.", 409);
          }
          orderedKeys = rows.map((row) => String(row.request_key));
          parts = rows.map(quotePartView);
        }

        const nowIso = now().toISOString();
        const missing: string[] = [];
        for (const [index, requestKey] of orderedKeys.entries()) {
          const cache = evaluateCache(db, root, providerId, requestKey, nowIso);
          if (!cache.cached) {
            missing.push(requestKey);
            continue;
          }
          const part = parts[index];
          if (part !== undefined) {
            part.cached = true;
            part.assetId = cache.assetId;
            part.durationSeconds = cache.durationSeconds;
          }
        }
        if (missing.length > 0) {
          throw new SpeechStoreError(
            "speech-not-ready",
            `These speech request keys are not ready: ${missing.join(", ")}. Make a new quote.`,
            409,
          );
        }

        return {
          quoteId: quote?.id ?? null,
          requestKeys: orderedKeys,
          parts,
          beatRows: plan.beatRows,
        };
      } finally {
        db.close();
      }
    },

    /**
     * Validates one Hear request without quoting or synthesizing (spec D13).
     * The transcript version is checked before target resolution, so a stale
     * transcript refuses before any other Hear work. A card rides opaquely:
     * its span is re-derived by the Fix action in V4-4.
     */
    prepareHear(input: {
      language: SpeechLanguage;
      text: string;
      sequenceId: string;
      expectedRevision: number;
      transcriptVersion: number;
      targets: unknown;
      card?: unknown;
      settings?: Partial<SpeechSettings>;
    }): HearPreparation {
      if (input.language !== "th" && input.language !== "en") {
        throw new SpeechStoreError("language-required", "Choose Thai or English first.", 422);
      }
      const db = openSpeechDatabase(root);
      try {
        const project = readProjectSpeechContext(db);
        if (project.voiceId === null) {
          throw new SpeechStoreError("voice-missing", "Set the project voice first.", 422);
        }
        if (project.activeSourceId === null) {
          throw new SpeechStoreError("context-mismatch", "The project has no active recording.", 409);
        }
        const transcript = readLatestTranscriptRow(db, project.activeSourceId);
        if (transcript === null || transcript.version !== input.transcriptVersion) {
          throw new SpeechStoreError("stale-transcript", "The transcript changed.", 409);
        }
        const resolved = resolveRequestOrThrow(
          {
            text: input.text,
            voiceId: project.voiceId,
            language: input.language,
            settings: input.settings,
          },
          model,
        );
        if (countWords(resolved.text, input.language) > 25) {
          throw new SpeechStoreError("limit-words", "A punch-in holds at most 25 words.", 422);
        }
        if (splitBeats(resolved.text, input.language).length > 1) {
          throw new SpeechStoreError("limit-sentences", "A punch-in holds one sentence only.", 422);
        }
        const sequence = readSequenceRow(db, input.sequenceId);
        if (sequence === null || sequence.source_id !== project.activeSourceId) {
          throw new SpeechStoreError(
            "context-mismatch",
            "The sequence is not the active recording.",
            409,
          );
        }
        if (sequence.revision !== input.expectedRevision) {
          throw new SpeechStoreError("stale-revision", "The sequence changed.", 409);
        }
        let state: SequenceState;
        let words: SourceWord[];
        try {
          state = JSON.parse(sequence.state_json) as SequenceState;
          words = JSON.parse(transcript.words_json) as SourceWord[];
        } catch {
          throw new SpeechStoreError("context-mismatch", "The sequence or transcript is invalid.", 409);
        }
        if (!Array.isArray(state.items) || !Array.isArray(words)) {
          throw new SpeechStoreError("context-mismatch", "The sequence or transcript is invalid.", 409);
        }
        if (!Array.isArray(input.targets)) {
          throw invalidTarget("Targets must be a list.");
        }
        const targets = validatePunchTargets(state, input.targets, words);
        const settingsJson = canonicalJson(resolved.settings);
        return {
          projectId: project.id,
          sourceId: project.activeSourceId,
          sequenceId: input.sequenceId,
          revision: input.expectedRevision,
          transcriptVersion: input.transcriptVersion,
          language: input.language,
          text: resolved.text,
          voiceId: project.voiceId,
          model: resolved.settings.model,
          requestKey: previewRequestKeyFor(providerId, resolved),
          settingsJson,
          settingsHash: sha256(settingsJson),
          textHash: sha256(resolved.text),
          targets,
          cardJson: input.card === undefined ? null : canonicalJson(input.card),
          coverSourceSeconds: targets[0]!.inSeconds,
        };
      } finally {
        db.close();
      }
    },

    /** Reads one ready part for a local Hear render. No quote or job is created. */
    readyHearPart(requestKey: string): SpeechReadyPart {
      const parts = this.readyPartsForBuild([requestKey]);
      const part = parts[0];
      if (part === undefined) {
        throw new SpeechStoreError(
          "speech-not-ready",
          `The speech request ${requestKey} is not ready. Make a new quote.`,
          409,
        );
      }
      return part;
    },

    /** Reads one Hear record by its id, or null when no Hear wrote it. */
    hearRecord(heardId: string): HearRecord | null {
      const db = openSpeechDatabase(root);
      try {
        const row = db.prepare("SELECT * FROM hear_records WHERE heard_id = ?").get(heardId) as
          | Record<string, unknown>
          | undefined;
        if (row === undefined) return null;
        return {
          heardId: String(row["heard_id"]),
          projectId: String(row["project_id"]),
          sourceId: String(row["source_id"]),
          sequenceId: String(row["sequence_id"]),
          transcriptVersion: Number(row["transcript_version"]),
          revision: Number(row["revision"]),
          targetsJson: String(row["targets_json"]),
          cardJson: row["card_json"] === null ? null : String(row["card_json"]),
          textHash: String(row["text_hash"]),
          settingsHash: String(row["settings_hash"]),
          assetId: String(row["asset_id"]),
          providerAssetId: String(row["provider_asset_id"]),
          durationSeconds: Number(row["duration_seconds"]),
          wordsJson: String(row["words_json"]),
          coverSourceSeconds: Number(row["cover_source_seconds"]),
          createdAt: String(row["created_at"]),
          expiresAt: String(row["expires_at"]),
        };
      } finally {
        db.close();
      }
    },

    confirm(input: SpeechConfirmInput): SpeechConfirmResult {
      const db = openSpeechDatabase(root);
      try {
        return inTransaction(db, () => {
          const quote = readQuoteRow(db, input.quoteId);
          if (quote === null) {
            throw new SpeechStoreError("quote-mismatch", "The quote does not exist.", 422);
          }

          if (quote.consumed_at !== null) {
            if (quote.confirmation_id !== input.confirmationId) {
              throw new SpeechStoreError("quote-used", "This quote was already used.", 409);
            }
            const confirmed = quote.confirmed_price_cents ?? 0;
            if (quote.job_id === null) {
              const parts =
                confirmationParts(quote) ?? readQuotePartRows(db, quote.id).map(quotePartView);
              return { status: "ready", parts, confirmedPriceCents: 0 };
            }
            const keys = confirmationKeys(quote);
            if (keys === null) {
              throw new SpeechStoreError("quote-stale", "The confirmation record is missing.", 409);
            }
            return {
              status: "job",
              jobId: quote.job_id,
              requestKeys: keys,
              confirmedPriceCents: confirmed,
            };
          }

          const nowDate = now();
          if (nowDate.getTime() >= Date.parse(quote.expires_at)) {
            throw new SpeechStoreError(
              "quote-expired",
              "The quote expired. Make a new quote.",
              409,
            );
          }

          const partRows = readQuotePartRows(db, quote.id);
          if (partRows.length !== quote.part_count) {
            throw new SpeechStoreError(
              "quote-stale",
              "The quote parts changed. Make a new quote.",
              409,
            );
          }
          const parts = partRows.map(quotePartView);
          if (
            orderedKeysHashFor(parts) !== quote.ordered_keys_hash ||
            quoteHashFor(parts) !== quote.quote_hash ||
            sha256(quote.context_json) !== quote.context_hash ||
            parts.reduce((sum, part) => sum + part.characters, 0) !== quote.characters ||
            parts.reduce((sum, part) => sum + part.priceCents, 0) !== quote.price_cents
          ) {
            throw new SpeechStoreError(
              "quote-stale",
              "The quote data changed. Make a new quote.",
              409,
            );
          }

          const project = readProjectSpeechContext(db);
          assertQuoteContextStillValid(db, project, quote);
          const nowIso = nowDate.toISOString();
          const missing: SpeechQuotePart[] = [];
          for (const part of parts) {
            const request = readRequestRow(db, part.requestKey);
            if (request === null || request.provider !== providerId) {
              throw new SpeechStoreError("quote-stale", "The speech request changed.", 409);
            }
            if (request.status === "running") {
              throw new SpeechStoreError(
                "request-in-progress",
                "This speech request is already running.",
                409,
              );
            }
            if (part.cached && request.status !== "ready") {
              throw new SpeechStoreError("quote-stale", "A cached part is no longer ready.", 409);
            }
            if (request.status === "ready") {
              const cache = evaluateCache(db, root, providerId, part.requestKey, nowIso);
              if (!cache.cached) {
                throw new SpeechStoreError("quote-stale", "A cached part is missing.", 409);
              }
              part.cached = true;
              part.priceCents = 0;
              part.assetId = cache.assetId;
              part.durationSeconds = cache.durationSeconds;
              continue;
            }
            const partRow = partRows.find(
              (candidate) => candidate.request_key === part.requestKey,
            );
            const recordedRevision =
              partRow === undefined ? 0 : Number(partRow.failure_revision ?? 0);
            const currentRevision =
              typeof request.failure_revision === "number" ? request.failure_revision : 0;
            if (currentRevision !== recordedRevision) {
              throw new SpeechStoreError(
                "quote-stale",
                "A part failed after this quote. Make a new quote.",
                409,
              );
            }
            missing.push(part);
          }

          if (missing.length > 0 && providerId === "minimax" && !configured) {
            throw new AiError("not-configured", "a speech API key is required");
          }

          if (missing.length > 0 && providerId === "minimax") {
            try {
              ensureLive(
                db,
                providerId,
                project,
                quote.model,
                quote.language,
                missing.map((part) => {
                  const row = partRows.find(
                    (candidate) => candidate.request_key === part.requestKey,
                  );
                  return row === undefined ? "" : String(row.text);
                }),
                env,
                { revision: quote.pricing_revision, consentAt: quote.voice_consent_at },
              );
            } catch (error) {
              if (error instanceof SpeechStoreError) {
                throw new SpeechStoreError(
                  "quote-stale",
                  "The live approval changed. Make a new quote.",
                  409,
                );
              }
              throw error;
            }
          }

          if (
            missing.length > 0 &&
            (typeof input.jobId !== "string" || input.jobId.trim() === "")
          ) {
            throw new SpeechStoreError("job-required", "A missing part needs a job id.", 422);
          }
          const confirmedPriceCents = missing.reduce((sum, part) => sum + part.priceCents, 0);
          const jobId = missing.length === 0 ? null : input.jobId!.trim();
          const requestKeys = missing.map((part) => part.requestKey);
          const confirmedParts = parts.map((part) => ({
            ...part,
            priceCents: missing.some((candidate) => candidate.requestKey === part.requestKey)
              ? part.priceCents
              : 0,
            cached: part.cached,
          }));
          const breakdownJson = withConfirmation(
            quote.breakdown_json,
            requestKeys,
            jobId,
            confirmedParts,
          );

          db.prepare(
            `UPDATE speech_quotes SET consumed_at = ?, confirmation_id = ?, job_id = ?,
               confirmed_price_cents = ?, breakdown_json = ? WHERE id = ?`,
          ).run(nowIso, input.confirmationId, jobId, confirmedPriceCents, breakdownJson, quote.id);

          const confirmPart = db.prepare(
            "UPDATE speech_quote_parts SET confirmed_price_cents = ?, asset_id = ?, duration_seconds = ? WHERE quote_id = ? AND request_key = ?",
          );
          for (const part of parts) {
            const amount = missing.some((candidate) => candidate.requestKey === part.requestKey)
              ? part.priceCents
              : 0;
            confirmPart.run(amount, part.assetId, part.durationSeconds, quote.id, part.requestKey);
          }

          if (missing.length === 0) {
            return { status: "ready", parts: confirmedParts, confirmedPriceCents: 0 };
          }

          const startRequest = db.prepare(
            `UPDATE speech_requests SET status = 'running', job_id = ?, pricing_revision = ?,
               sent_at = NULL, charge_state = 'none', voice_fee_incurred = 0,
               asset_id = NULL, duration_seconds = NULL, words_json = NULL,
               usage_characters = NULL, trace_id = NULL, cost_usd = NULL, error_code = NULL,
               error_message = NULL, updated_at = ?
             WHERE request_key = ? AND status IN ('reserved', 'failed')`,
          );
          for (const part of missing) {
            const result = startRequest.run(
              jobId,
              quote.pricing_revision,
              nowIso,
              part.requestKey,
            );
            if (Number(result.changes) !== 1) {
              throw new SpeechStoreError("request-in-progress", "The speech request changed.", 409);
            }
          }

          return {
            status: "job",
            jobId,
            requestKeys: missing.map((part) => part.requestKey),
            confirmedPriceCents,
          };
        });
      } finally {
        db.close();
      }
    },

    async publish(input: {
      requestKey: string;
      jobId: string;
      result: SpeechResult;
    }): Promise<SpeechPublishResult> {
      if (typeof input.jobId !== "string" || input.jobId.trim() === "") {
        throw new SpeechStoreError("job-required", "A job id is required.", 422);
      }
      const db = openSpeechDatabase(root);
      let request: RequestRow | null;
      try {
        request = readRequestRow(db, input.requestKey);
      } finally {
        db.close();
      }
      if (request === null) {
        throw new SpeechStoreError(
          "request-not-running",
          "The speech request does not exist.",
          409,
        );
      }
      if (request.status !== "running" || request.job_id !== input.jobId) {
        throw new SpeechStoreError(
          "stale-job",
          "This result does not belong to the current running claim.",
          409,
        );
      }
      if (
        input.result.model !== String(request["model"]) ||
        input.result.voiceId !== String(request["voice_id"]) ||
        input.result.language !== String(request["language"]) ||
        input.result.mediaType !== "audio/wav" ||
        input.result.data.length === 0 ||
        !Number.isFinite(input.result.durationSeconds) ||
        input.result.durationSeconds <= 0
      ) {
        throw new SpeechStoreError(
          "invalid-state",
          "The speech result does not match the request.",
          409,
        );
      }

      const assetId = sha256(input.result.data);
      const directory = path.join(root, SPEECH_ASSET_DIR);
      await fs.mkdir(directory, { recursive: true });
      const finalPath = path.join(directory, `${assetId}.wav`);
      const partPath = path.join(directory, `.${assetId}.${randomUUID()}.part`);
      try {
        const handle = await fs.open(partPath, "w");
        try {
          await handle.writeFile(input.result.data);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(partPath, finalPath);
      } catch (error) {
        await fs.unlink(partPath).catch(() => undefined);
        throw error;
      }

      const nowDate = now();
      const nowIso = nowDate.toISOString();
      let outcome: SpeechPublishResult | null = null;
      let staleReason: string | null = null;

      const dbWrite = openSpeechDatabase(root);
      try {
        inTransaction(dbWrite, () => {
          const current = readRequestRow(dbWrite, input.requestKey);
          if (current === null || current.status !== "running" || current.job_id !== input.jobId) {
            throw new SpeechStoreError(
              "stale-job",
              "This result does not belong to the current running claim.",
              409,
            );
          }
          const confirmed = confirmedQuoteFor(
            dbWrite,
            input.requestKey,
            input.jobId,
            providerId,
            String(current["model"]),
          );
          if (confirmed === null) {
            throw new SpeechStoreError(
              "invalid-state",
              "No confirmed quote names this request.",
              409,
            );
          }
          const usage = input.result.usageCharacters;
          const feeCents = input.result.voiceFeeIncurred
            ? confirmed.pricing.firstUseFeeUsd * 100
            : 0;
          const actualCents =
            usage === null
              ? null
              : Math.ceil(usage * confirmed.pricing.usdPerCharacter * 100 + feeCents);
          const partCost = actualCents === null ? null : actualCents / 100;
          const batchTotal =
            actualCents === null
              ? null
              : storedBatchCents(dbWrite, confirmed.quoteId) + actualCents;
          const stopBatch =
            usage === null ||
            (actualCents !== null &&
              (actualCents > confirmed.partCents ||
                (batchTotal !== null && batchTotal > confirmed.batchCents)));
          const reason: SpeechPublishResult["reason"] =
            usage === null ? "usage-missing" : stopBatch ? "unexpected-usage" : null;
          const chargeState =
            usage === null
              ? "unknown"
              : actualCents !== null && actualCents > 0
                ? "charged"
                : "none";
          const errorCode = reason;
          const errorMessage =
            reason === "usage-missing"
              ? "The provider returned no usage count. Check the provider before the next call."
              : reason === "unexpected-usage"
                ? "The recorded or reported cost exceeded the confirmed amount. Stop the batch."
                : null;

          const quote = readQuoteRow(dbWrite, confirmed.quoteId);
          if (quote === null) {
            throw new SpeechStoreError(
              "invalid-state",
              "The confirmed quote is missing.",
              409,
            );
          }
          let staleMessage: string | null = null;
          try {
            assertQuoteContextStillValid(dbWrite, readProjectSpeechContext(dbWrite), quote);
          } catch (error) {
            if (error instanceof SpeechStoreError) {
              staleMessage = error.message;
            } else {
              throw error;
            }
          }

          const existingAsset = dbWrite
            .prepare("SELECT * FROM speech_assets WHERE asset_id = ?")
            .get(assetId) as Record<string, unknown> | undefined;
          if (existingAsset !== undefined) {
            if (
              existingAsset["provider"] !== providerId ||
              existingAsset["kind"] !== "provider" ||
              existingAsset["path"] !== speechAssetRelativePath(assetId)
            ) {
              throw new SpeechStoreError(
                "asset-conflict",
                "A different speech asset already uses these bytes.",
                409,
              );
            }
          } else {
            dbWrite
              .prepare(
                `INSERT INTO speech_assets
                 (asset_id, provider, kind, path, media_type, duration_seconds, sample_rate,
                  channels, created_at)
               VALUES (?, ?, 'provider', ?, 'audio/wav', ?, 44100, 1, ?)`,
              )
              .run(
                assetId,
                providerId,
                speechAssetRelativePath(assetId),
                input.result.durationSeconds,
                nowIso,
              );
          }

          if (staleMessage !== null) {
            staleReason = staleMessage;
            dbWrite
              .prepare(
                `UPDATE speech_requests SET status = 'failed', asset_id = ?,
                 duration_seconds = ?, words_json = ?, usage_characters = ?,
                 voice_fee_incurred = ?, trace_id = ?, cost_usd = ?, charge_state = ?,
                 error_code = 'stale-context', error_message = ?,
                 failure_revision = failure_revision + 1, updated_at = ?
               WHERE request_key = ?`,
              )
              .run(
                assetId,
                input.result.durationSeconds,
                JSON.stringify(input.result.words),
                usage,
                input.result.voiceFeeIncurred ? 1 : 0,
                input.result.traceId,
                partCost,
                chargeState,
                "The context changed before publication. The result is kept for audit only.",
                nowIso,
                input.requestKey,
              );
            return;
          }

          dbWrite
            .prepare(
              `UPDATE speech_requests SET status = 'ready', asset_id = ?, duration_seconds = ?,
               words_json = ?, usage_characters = ?, voice_fee_incurred = ?, trace_id = ?,
               cost_usd = ?, charge_state = ?, error_code = ?, error_message = ?, updated_at = ?
             WHERE request_key = ?`,
            )
            .run(
              assetId,
              input.result.durationSeconds,
              JSON.stringify(input.result.words),
              usage,
              input.result.voiceFeeIncurred ? 1 : 0,
              input.result.traceId,
              partCost,
              chargeState,
              errorCode,
              errorMessage,
              nowIso,
              input.requestKey,
            );
          outcome = { requestKey: input.requestKey, assetId, stopBatch, reason };
        });
      } finally {
        dbWrite.close();
      }

      if (staleReason !== null) {
        throw new SpeechStoreError("quote-stale", staleReason, 409);
      }
      if (outcome === null) {
        throw new SpeechStoreError("invalid-state", "The speech result was not published.", 409);
      }
      return outcome;
    },

    claimConfirmedBatch(jobId: string): {
      quoteId: string;
      jobId: string;
      requestKeys: string[];
      confirmedPriceCents: number;
    } {
      const db = openSpeechDatabase(root);
      try {
        const quote = db
          .prepare("SELECT * FROM speech_quotes WHERE job_id = ? AND consumed_at IS NOT NULL")
          .get(jobId) as QuoteRow | undefined;
        if (quote === undefined) {
          throw new SpeechStoreError("stale-job", "No confirmed batch owns this job.", 409);
        }
        const keys = confirmationKeys(quote);
        if (keys === null) {
          throw new SpeechStoreError("stale-job", "The confirmation record is missing.", 409);
        }
        return {
          quoteId: quote.id,
          jobId,
          requestKeys: keys,
          confirmedPriceCents: quote.confirmed_price_cents ?? 0,
        };
      } finally {
        db.close();
      }
    },

    claimRequest(input: { requestKey: string; jobId: string }): {
      requestKey: string;
      jobId: string;
      quoteId: string;
      partCents: number;
      batchCents: number;
      pricing: SpeechPricingRow;
    } {
      const db = openSpeechDatabase(root);
      try {
        const request = readRequestRow(db, input.requestKey);
        if (request === null || request.status !== "running" || request.job_id !== input.jobId) {
          throw new SpeechStoreError("stale-job", "This is not the current running claim.", 409);
        }
        const quote = db
          .prepare("SELECT * FROM speech_quotes WHERE job_id = ? AND consumed_at IS NOT NULL")
          .get(input.jobId) as QuoteRow | undefined;
        if (quote === undefined) {
          throw new SpeechStoreError("stale-job", "No confirmed batch owns this job.", 409);
        }
        const part = db
          .prepare(
            "SELECT confirmed_price_cents FROM speech_quote_parts WHERE quote_id = ? AND request_key = ?",
          )
          .get(quote.id, input.requestKey) as Record<string, unknown> | undefined;
        if (part === undefined || part["confirmed_price_cents"] === null) {
          throw new SpeechStoreError("stale-job", "The part is not in this confirmed batch.", 409);
        }
        return {
          requestKey: input.requestKey,
          jobId: input.jobId,
          quoteId: quote.id,
          partCents: Number(part["confirmed_price_cents"]),
          batchCents: quote.confirmed_price_cents ?? 0,
          pricing: pricingFromQuote(quote.breakdown_json, providerId, quote.model),
        };
      } finally {
        db.close();
      }
    },

    failRequest(input: {
      requestKey: string;
      jobId: string;
      chargeState: "none" | "unknown" | "charged";
      errorCode?: string | null;
      errorMessage?: string | null;
    }): { requestKey: string; jobId: string; chargeState: string } {
      if (
        input.chargeState !== "none" &&
        input.chargeState !== "unknown" &&
        input.chargeState !== "charged"
      ) {
        throw new SpeechStoreError("invalid-request", "An invalid charge state.", 422);
      }
      const db = openSpeechDatabase(root);
      try {
        const result = db
          .prepare(
            "UPDATE speech_requests SET status = 'failed', charge_state = ?, error_code = ?, error_message = ?, failure_revision = failure_revision + 1, updated_at = ? WHERE request_key = ? AND status = 'running' AND job_id = ?",
          )
          .run(
            input.chargeState,
            input.errorCode ?? null,
            input.errorMessage ?? null,
            now().toISOString(),
            input.requestKey,
            input.jobId,
          );
        if (Number(result.changes) !== 1) {
          throw new SpeechStoreError("stale-job", "This is not the current running claim.", 409);
        }
        return {
          requestKey: input.requestKey,
          jobId: input.jobId,
          chargeState: input.chargeState,
        };
      } finally {
        db.close();
      }
    },

    /**
     * Claims the one send of one running part.
     *
     * The claim and the `sent_at` marker commit together. A second claim, a
     * changed live gate, a changed context or a batch at its confirmed bound
     * refuses, so the job never sends twice or sends after an approval change.
     */
    claimSend(input: {
      requestKey: string;
      jobId: string;
      providerId?: "minimax" | "fake";
    }): SpeechSendClaim {
      const db = openSpeechDatabase(root);
      try {
        return inTransaction(db, () => {
          const sender = input.providerId ?? providerId;
          const request = readRequestRow(db, input.requestKey);
          if (
            request === null ||
            request.status !== "running" ||
            request.job_id !== input.jobId ||
            request.provider !== providerId ||
            request.provider !== sender
          ) {
            throw new SpeechStoreError("stale-job", "This is not the current running claim.", 409);
          }
          if (typeof request["sent_at"] === "string") {
            throw new SpeechStoreError(
              "already-sent",
              "This speech request was already sent. It is never sent again.",
              409,
            );
          }
          const quote = db
            .prepare("SELECT * FROM speech_quotes WHERE job_id = ? AND consumed_at IS NOT NULL")
            .get(input.jobId) as QuoteRow | undefined;
          if (quote === undefined) {
            throw new SpeechStoreError("stale-job", "No confirmed batch owns this job.", 409);
          }
          const keys = confirmationKeys(quote);
          if (keys === null || !keys.includes(input.requestKey)) {
            throw new SpeechStoreError(
              "stale-job",
              "The part is not in this confirmed batch.",
              409,
            );
          }
          const part = db
            .prepare(
              "SELECT confirmed_price_cents FROM speech_quote_parts WHERE quote_id = ? AND request_key = ?",
            )
            .get(quote.id, input.requestKey) as Record<string, unknown> | undefined;
          if (part === undefined || part["confirmed_price_cents"] === null) {
            throw new SpeechStoreError(
              "stale-job",
              "The part is not in this confirmed batch.",
              409,
            );
          }

          const partRows = readQuotePartRows(db, quote.id);
          const bounds = new Map(
            partRows.map((row) => [row.request_key, Number(row.confirmed_price_cents ?? 0)]),
          );
          const position = keys.indexOf(input.requestKey);
          for (let index = 0; index < position; index += 1) {
            const priorKey = keys[index]!;
            const prior = readRequestRow(db, priorKey);
            if (prior === null) {
              throw new SpeechStoreError(
                "prior-incomplete",
                "A previous part of this batch is not ready. Finish it before the next send.",
                409,
              );
            }
            if (prior.charge_state === "unknown") {
              throw new SpeechStoreError(
                "unknown-charge",
                "A previous part has an unknown charge. Check the provider before the next call.",
                409,
              );
            }
            if (prior.status !== "ready") {
              throw new SpeechStoreError(
                "prior-incomplete",
                "A previous part of this batch is not ready. Finish it before the next send.",
                409,
              );
            }
            if (prior.error_code === "unexpected-usage" || prior.error_code === "usage-missing") {
              throw new SpeechStoreError(
                "unexpected-usage",
                "A previous part exceeded its confirmed cost. Check the provider before the next call.",
                409,
              );
            }
            const priorCost =
              typeof prior.cost_usd === "number" ? Math.round(prior.cost_usd * 100) : 0;
            if (priorCost > (bounds.get(priorKey) ?? 0)) {
              throw new SpeechStoreError(
                "unexpected-usage",
                "A previous part exceeded its confirmed cost. Check the provider before the next call.",
                409,
              );
            }
          }

          const project = readProjectSpeechContext(db);
          assertQuoteContextStillValid(db, project, quote);

          if (providerId === "minimax") {
            ensureLive(
              db,
              providerId,
              project,
              quote.model,
              quote.language,
              [String(request.text)],
              env,
              { revision: quote.pricing_revision, consentAt: quote.voice_consent_at },
            );
          }

          const unknown = db
            .prepare(
              `SELECT 1 AS found FROM speech_quote_parts p
               JOIN speech_requests r ON r.request_key = p.request_key
               WHERE p.quote_id = ? AND r.charge_state = 'unknown' LIMIT 1`,
            )
            .get(quote.id) as Record<string, unknown> | undefined;
          if (unknown !== undefined) {
            throw new SpeechStoreError(
              "unknown-charge",
              "A part of this batch has an unknown charge. Check the provider before the next call.",
              409,
            );
          }

          const partCents = Number(part["confirmed_price_cents"]);
          const batchCents = quote.confirmed_price_cents ?? 0;
          const spentCents = storedBatchCents(db, quote.id);
          if (spentCents > batchCents || spentCents + partCents > batchCents) {
            throw new SpeechStoreError(
              "unexpected-usage",
              "The batch reached its confirmed cost. Check the provider before the next call.",
              409,
            );
          }

          const nowIso = now().toISOString();
          const marker = db
            .prepare(
              `UPDATE speech_requests SET sent_at = ?, updated_at = ?
               WHERE request_key = ? AND status = 'running' AND job_id = ? AND sent_at IS NULL`,
            )
            .run(nowIso, nowIso, input.requestKey, input.jobId);
          if (Number(marker.changes) !== 1) {
            throw new SpeechStoreError(
              "already-sent",
              "This speech request was already sent. It is never sent again.",
              409,
            );
          }

          return {
            requestKey: input.requestKey,
            jobId: input.jobId,
            quoteId: quote.id,
            text: String(request.text),
            voiceId: String(request.voice_id),
            language: quote.language,
            model: String(request.model),
            settingsJson: String(request.settings_json),
            partCents,
            batchCents,
            pricing: pricingFromQuote(quote.breakdown_json, providerId, quote.model),
          };
        });
      } finally {
        db.close();
      }
    },

    /** Fails every still-running part of this job that was never sent. */
    releaseUnsent(input: { requestKeys: readonly string[]; jobId: string }): number {
      if (input.requestKeys.length === 0) return 0;
      const db = openSpeechDatabase(root);
      try {
        let count = 0;
        for (const requestKey of input.requestKeys) {
          const result = db
            .prepare(
              `UPDATE speech_requests SET status = 'failed', charge_state = 'none',
                 error_code = 'not-sent', error_message = ?, updated_at = ?,
                 failure_revision = failure_revision + 1
               WHERE request_key = ? AND status = 'running' AND job_id = ? AND sent_at IS NULL`,
            )
            .run(
              "This part was not sent. Make a new quote before retrying.",
              now().toISOString(),
              requestKey,
              input.jobId,
            );
          count += Number(result.changes);
        }
        return count;
      } finally {
        db.close();
      }
    },

    /**
     * Fails every still-running claim of one job.
     *
     * An unsent claim becomes `none`; a sent claim becomes `unknown`. This runs
     * on every terminal path so no visible running claim is left behind.
     */
    finalizeJobClaims(input: { requestKeys: readonly string[]; jobId: string }): number {
      if (input.requestKeys.length === 0) return 0;
      const db = openSpeechDatabase(root);
      try {
        let count = 0;
        for (const requestKey of input.requestKeys) {
          const result = db
            .prepare(
              `UPDATE speech_requests SET status = 'failed',
                 charge_state = CASE WHEN sent_at IS NULL THEN 'none' ELSE 'unknown' END,
                 error_code = CASE WHEN sent_at IS NULL THEN 'not-sent' ELSE 'interrupted' END,
                 error_message = ?, failure_revision = failure_revision + 1, updated_at = ?
               WHERE request_key = ? AND status = 'running' AND job_id = ?`,
            )
            .run(
              "The speech job stopped before this claim finished. Check the provider before retrying.",
              now().toISOString(),
              requestKey,
              input.jobId,
            );
          count += Number(result.changes);
        }
        return count;
      } finally {
        db.close();
      }
    },

    /** The ready assets and usage summary of one finished job. */
    jobResult(requestKeys: readonly string[]): SpeechJobSummary {
      const db = openSpeechDatabase(root);
      try {
        const assets: SpeechJobAsset[] = [];
        let charged = false;
        for (const requestKey of requestKeys) {
          const row = readRequestRow(db, requestKey);
          if (
            row === null ||
            row.status !== "ready" ||
            typeof row.asset_id !== "string" ||
            typeof row.duration_seconds !== "number"
          ) {
            throw new SpeechStoreError("invalid-state", "A part of this job is not ready.", 409);
          }
          let words: unknown[];
          try {
            const parsed: unknown = JSON.parse(String(row["words_json"] ?? "[]"));
            if (!Array.isArray(parsed)) throw new Error("not a list");
            words = parsed;
          } catch {
            throw new SpeechStoreError("invalid-state", "A part has invalid words.", 409);
          }
          const cost = typeof row.cost_usd === "number" ? row.cost_usd : 0;
          if (row.charge_state === "charged" || cost > 0) {
            charged = true;
          }
          assets.push({
            requestKey,
            assetId: row.asset_id,
            durationSeconds: row.duration_seconds,
            words,
          });
        }
        return { assets, charged };
      } finally {
        db.close();
      }
    },

    /**
     * The recorded cost of one job in cents, summed over the usage the
     * provider reported for its sends. Null means unknown: no row names the
     * job, or a sent row has no reported cost. Known costs sum the exact
     * amounts first, then round once.
     */
    recordedJobCents(jobId: string): number | null {
      const db = openSpeechDatabase(root);
      try {
        const rows = db
          .prepare("SELECT sent_at, cost_usd FROM speech_requests WHERE job_id = ?")
          .all(jobId) as { sent_at: unknown; cost_usd: unknown }[];
        if (rows.length === 0) {
          return null;
        }
        let total = 0;
        for (const row of rows) {
          if (typeof row.cost_usd !== "number") {
            if (typeof row.sent_at === "string") {
              return null;
            }
            continue;
          }
          total += row.cost_usd;
        }
        return Math.round(total * 100);
      } finally {
        db.close();
      }
    },

    /**
     * Reads ready parts for a local build. No quote, provider or job is created.
     * A missing or corrupt part refuses with `speech-not-ready`.
     */
    readyPartsForBuild(requestKeys: readonly string[]): SpeechReadyPart[] {
      const db = openSpeechDatabase(root);
      try {
        const nowIso = now().toISOString();
        const parts: SpeechReadyPart[] = [];
        for (const requestKey of requestKeys) {
          const cache = evaluateCache(db, root, providerId, requestKey, nowIso);
          if (!cache.cached || cache.assetId === null || cache.durationSeconds === null) {
            throw new SpeechStoreError(
              "speech-not-ready",
              `The speech request ${requestKey} is not ready. Make a new quote.`,
              409,
            );
          }
          const row = readRequestRow(db, requestKey);
          let words: SpeechWord[];
          try {
            const parsed: unknown = JSON.parse(String(row?.["words_json"] ?? "[]"));
            if (
              !Array.isArray(parsed) ||
              !parsed.every(
                (word) =>
                  isRecord(word) &&
                  typeof word["text"] === "string" &&
                  typeof word["startSeconds"] === "number" &&
                  typeof word["endSeconds"] === "number",
              )
            ) {
              throw new Error("invalid words");
            }
            words = parsed as SpeechWord[];
          } catch {
            throw new SpeechStoreError(
              "speech-not-ready",
              `The speech request ${requestKey} has invalid word timings.`,
              409,
            );
          }
          const asset = db
            .prepare("SELECT * FROM speech_assets WHERE asset_id = ?")
            .get(cache.assetId) as Record<string, unknown> | undefined;
          const file =
            asset === undefined || typeof asset["path"] !== "string"
              ? null
              : resolveSpeechAssetPath(root, String(asset["path"]));
          if (file === null) {
            throw new SpeechStoreError(
              "speech-not-ready",
              `The speech request ${requestKey} has no stored asset.`,
              409,
            );
          }
          parts.push({
            requestKey,
            assetId: cache.assetId,
            durationSeconds: cache.durationSeconds,
            words,
            data: new Uint8Array(readFileSync(file)),
          });
        }
        return parts;
      } finally {
        db.close();
      }
    },

    recoverStaleRunning(
      options: { activeJobIds?: readonly string[]; olderThanMs?: number } = {},
    ): number {
      return recoverSpeechClaims(root, {
        activeJobIds: options.activeJobIds,
        olderThanMs: options.olderThanMs ?? STALE_RUNNING_MS,
        now: now(),
      });
    },

    listOrphans(): string[] {
      const db = openSpeechDatabase(root);
      try {
        const rows = db.prepare("SELECT path FROM speech_assets").all() as { path: string }[];
        const known = new Set(rows.map((row) => row.path));
        const directory = path.join(root, SPEECH_ASSET_DIR);
        if (!existsSync(directory)) return [];
        return readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => path.posix.join(SPEECH_ASSET_DIR, entry.name))
          .filter((relative) => !known.has(relative))
          .sort();
      } finally {
        db.close();
      }
    },
  };
}

export type SpeechStore = ReturnType<typeof createSpeechStore>;

/** Every speech asset id a request or asset row names. Prune keeps these. */
export function collectSpeechAssetIds(root: string): string[] {
  if (!existsSync(path.join(root, "project.db"))) return [];
  const db = openSpeechDatabase(root);
  try {
    const rows = db
      .prepare(
        "SELECT asset_id FROM speech_requests WHERE asset_id IS NOT NULL UNION SELECT asset_id FROM speech_assets",
      )
      .all() as { asset_id: string }[];
    return rows.map((row) => row.asset_id).sort();
  } finally {
    db.close();
  }
}
