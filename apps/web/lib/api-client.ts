import type { JobRecord, ProjectDocument } from "@verbal/core/browser";
import type { ProjectLanguage, SequenceView } from "@verbal/core/project-db";
import type { Operation } from "@verbal/sequence";
import type { AudioFix, CleanupProposal } from "@verbal/cleanup";
import type { PreviewGeometry, PreviewPlan, PreviewTier } from "@verbal/compose";
import type { MediaInfo } from "@verbal/media";
import type { ExportPresetId } from "@verbal/media/presets";
import type { StoryboardDocument } from "@verbal/storyboard";
import type { Card, TakeMarker } from "@verbal/takes";
import type { FsListing } from "../server/fs-api";
import type { StudioTake } from "../components/StudioOverlay";

/**
 * A refusal that names its cause with a `code`. The message is the same text a
 * plain request error carries.
 */
export class ApiRefusalError extends Error {
  readonly status: number;
  readonly code: string;
  /** Names the file at the output path; sent with `destination-exists`. */
  readonly token: string | undefined;
  /** The file the export writes; sent with `destination-exists`. */
  readonly outputPath: string | undefined;

  constructor(
    message: string,
    refusal: { status: number; code: string; token?: string; outputPath?: string },
  ) {
    super(message);
    this.name = "ApiRefusalError";
    this.status = refusal.status;
    this.code = refusal.code;
    this.token = refusal.token;
    this.outputPath = refusal.outputPath;
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const data: unknown = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message =
      typeof data === "object" && data !== null && "error" in data
        ? String((data as { error: unknown }).error)
        : `HTTP ${response.status}`;
    const { code, token, outputPath } = bodyRecord(data);
    if (typeof code === "string") {
      throw new ApiRefusalError(message, {
        status: response.status,
        code,
        token: typeof token === "string" ? token : undefined,
        outputPath: typeof outputPath === "string" ? outputPath : undefined,
      });
    }
    // The status tells a refusal of the request from a fault of the server.
    throw Object.assign(new Error(message), { status: response.status });
  }

  return data as T;
}

function putJson<T>(url: string, body: unknown): Promise<T> {
  return request<T>(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postJson<T>(url: string, body: unknown): Promise<T> {
  return request<T>(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patchJson<T>(url: string, body: unknown): Promise<T> {
  return request<T>(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A project document with its stored spoken language. */
export type ProjectWithLanguage = ProjectDocument & {
  language: ProjectLanguage | null;
};

/** Opens the project at `root`, which is also what the browser rows pass in. */
export function getProject(root: string): Promise<ProjectWithLanguage> {
  return request<ProjectWithLanguage>(`/api/projects?root=${encodeURIComponent(root)}`);
}

/** Creates a project folder inside the browsed folder. */
export function createProject(root: string, name: string): Promise<ProjectWithLanguage> {
  return postJson<ProjectWithLanguage>("/api/projects", { root, name });
}

/** Stores the spoken language of the project. */
export function setProjectLanguage(
  root: string,
  language: ProjectLanguage,
): Promise<{ language: ProjectLanguage }> {
  return patchJson<{ language: ProjectLanguage }>("/api/projects", { root, language });
}

/** Copies a chosen file into the open project. */
export function importMedia(
  projectRoot: string,
  sourcePath: string,
): Promise<{ project: ProjectDocument }> {
  return postJson<{ project: ProjectDocument }>("/api/media/import", {
    projectRoot,
    sourcePath,
    mode: "copy",
  });
}

/** Probes the media file at `path` for the inspector. */
export function probeMedia(path: string): Promise<MediaInfo> {
  return postJson<MediaInfo>("/api/media/probe", { path });
}

/** A jump to the state right after one edit (spec F6). Never a stored Operation. */
export type JumpOperation = { kind: "jump"; targetSeq: number };

/** The operation body of one POST /api/sequence/ops request. */
export type SequenceOperationBody = Operation | JumpOperation;

/** The body of one operation request for POST /api/sequence/ops. */
export type SequenceOperationRequest = {
  root: string;
  opId: string;
  sequenceId: string;
  expectedRevision: number;
  op: SequenceOperationBody;
};

/** The codes a refused operation request can carry. */
type OperationRefusalCode =
  | "invalid-operation"
  | "nothing-to-undo"
  | "nothing-to-redo"
  | "no-source"
  | "limit-duration";

/**
 * The result of one operation request. A 409, a 422 and any other server
 * answer come back as values. Only a request that never reached the server
 * throws.
 */
export type SequenceOperationResult =
  | { ok: true; view: SequenceView }
  | { ok: false; status: 409; code: "stale-revision"; revision: number }
  | {
      ok: false;
      status: 409;
      code:
        | "heard-not-ready"
        | "heard-expired"
        | "heard-mismatch"
        | "card-changed"
        | "stale-transcript"
        | "asset-missing";
      message: string;
    }
  | { ok: false; status: 422; code: OperationRefusalCode; message: string }
  | { ok: false; status: number; message: string };

/** Reads the Edit view of the project at `root`, with the linked-source warning. */
export function getSequence(root: string): Promise<SequenceView & { sourceWarning: string | null }> {
  return request<SequenceView & { sourceWarning: string | null }>(`/api/sequence?root=${encodeURIComponent(root)}`);
}

function bodyRecord(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

/**
 * Applies one operation. A stale revision (409), a refused operation (422)
 * and any other server answer come back as result values. Only a failed
 * request (no answer) throws.
 */
export async function postSequenceOperation(
  body: SequenceOperationRequest,
): Promise<SequenceOperationResult> {
  const response = await fetch("/api/sequence/ops", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  const record = bodyRecord(data);

  if (response.ok) {
    return { ok: true, view: record as unknown as SequenceView };
  }
  if (response.status === 409) {
    if (typeof record.code === "string" && record.code !== "stale-revision") {
      return {
        ok: false,
        status: 409,
        code: record.code as
          | "heard-not-ready"
          | "heard-expired"
          | "heard-mismatch"
          | "card-changed"
          | "stale-transcript"
          | "asset-missing",
        message: typeof record.message === "string" ? record.message : "The Hear is not usable.",
      };
    }
    return {
      ok: false,
      status: 409,
      code: "stale-revision",
      revision: typeof record.revision === "number" ? record.revision : 0,
    };
  }
  if (response.status === 422) {
    return {
      ok: false,
      status: 422,
      code: (typeof record.code === "string" ? record.code : "invalid-operation") as OperationRefusalCode,
      message: typeof record.message === "string" ? record.message : "The operation was refused.",
    };
  }
  const message = typeof record.error === "string" ? record.error : `HTTP ${response.status}`;
  return { ok: false, status: response.status, message };
}

/** The proposals and the view they were detected from, in one answer. */
export type CleanupAnswer = {
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  proposals: CleanupProposal[];
  audioFixes: AudioFix[];
};

export async function getCleanup(root: string): Promise<CleanupAnswer> {
  const data: unknown = await request<unknown>(
    `/api/cleanup?root=${encodeURIComponent(root)}`,
  );
  const record = bodyRecord(data);
  const bindsView =
    typeof record.sequenceId === "string" &&
    record.sequenceId.length > 0 &&
    typeof record.revision === "number" &&
    Number.isFinite(record.revision) &&
    typeof record.transcriptVersion === "number" &&
    Number.isFinite(record.transcriptVersion);
  if (!bindsView) {
    throw new Error("The cleanup answer is missing its view binding.");
  }
  return data as CleanupAnswer;
}

export function freezeMaster(root: string): Promise<{
  master: { masterDurationSeconds: number; anchorWords: unknown[]; fingerprint: string };
}> {
  return postJson<{
    master: { masterDurationSeconds: number; anchorWords: unknown[]; fingerprint: string };
  }>("/api/cleanup/freeze", { root });
}

export type StoryboardSnapshot = {
  document: StoryboardDocument;
  version: string;
};

export class StoryboardConflictError extends Error {
  readonly current: StoryboardSnapshot;

  constructor(current: StoryboardSnapshot) {
    super("The storyboard changed since it was loaded.");
    this.name = "StoryboardConflictError";
    this.current = current;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const STORYBOARD_VERSION_PATTERN = /^[0-9a-f]{64}$/;

function storyboardSnapshot(data: unknown): StoryboardSnapshot {
  const record = bodyRecord(data);
  if (
    isRecord(record.document) &&
    typeof record.version === "string" &&
    STORYBOARD_VERSION_PATTERN.test(record.version)
  ) {
    return {
      document: record.document as unknown as StoryboardDocument,
      version: record.version,
    };
  }

  throw new Error("The storyboard response is missing its document or version.");
}

export function getStoryboard(root: string): Promise<StoryboardSnapshot> {
  return request<unknown>(`/api/storyboard?root=${encodeURIComponent(root)}`).then(
    storyboardSnapshot,
  );
}

export async function saveStoryboard(
  root: string,
  document: StoryboardDocument,
  expectedVersion: string,
): Promise<StoryboardSnapshot> {
  const response = await fetch("/api/storyboard", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ root, document, expectedVersion }),
  });
  const data: unknown = await response.json().catch(() => ({}));
  const record = bodyRecord(data);

  if (
    response.status === 409 &&
    isRecord(record.document) &&
    typeof record.version === "string" &&
    STORYBOARD_VERSION_PATTERN.test(record.version)
  ) {
    throw new StoryboardConflictError({
      document: record.document as unknown as StoryboardDocument,
      version: record.version,
    });
  }
  if (!response.ok) {
    const message = typeof record.error === "string" ? record.error : `HTTP ${response.status}`;
    throw new Error(message);
  }

  return storyboardSnapshot(data);
}

/**
 * The media snapshot one storyboard or job reads (spec D8). An older client
 * omits it and keeps reading the active recording.
 */
export type MediaContext = {
  kind: "recording" | "preview";
  sourceId: string;
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  scriptRevision: string;
  storyboardVersion?: string;
};

/** The creator's brand kit for a preview, an animatic, or an export. */
export type StoryboardBrand = {
  title: { text: string; subtitle?: string };
  outro: { text: string; subtitle?: string };
  contact: { name: string };
  lowerThird: { name: string };
  loudnessLufs: number;
  music?: { assetPath: string; volume?: number };
};

export function previewStoryboard(
  body: {
    root: string;
    tier: PreviewTier;
    version: number;
    geometry: PreviewGeometry;
    /** The creator's brand kit; the project name and no outro when absent. */
    brand?: StoryboardBrand;
    includeBrand?: boolean;
  },
  context?: MediaContext,
): Promise<PreviewPlan> {
  return previewStoryboardRequest({
    ...body,
    ...(context === undefined ? {} : { context }),
  });
}

/** A refused preview whose scenes stay unresolved, by scene id to reason. */
export class PreviewUnresolvedError extends Error {
  readonly sceneIds: string[];
  readonly reasons: Record<string, string>;

  constructor(sceneIds: string[], reasons: Record<string, string>) {
    super(`unresolved scenes: ${sceneIds.join(", ")}`);
    this.name = "PreviewUnresolvedError";
    this.sceneIds = sceneIds;
    this.reasons = reasons;
  }
}

async function previewStoryboardRequest(body: unknown): Promise<PreviewPlan> {
  const response = await fetch("/api/storyboard/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await response.json().catch(() => ({}));
  const record = bodyRecord(data);
  if (response.status === 422 && record.code === "unresolved-anchor") {
    const sceneIds = Array.isArray(record.sceneIds)
      ? record.sceneIds.filter((id): id is string => typeof id === "string")
      : [];
    const reasons =
      typeof record.reasons === "object" && record.reasons !== null
        ? (record.reasons as Record<string, string>)
        : {};
    throw new PreviewUnresolvedError(sceneIds, reasons);
  }
  if (!response.ok) {
    throw new Error(
      typeof record.error === "string" ? record.error : `HTTP ${response.status}`,
    );
  }
  return data as PreviewPlan;
}

export function checkPrunableAssets(root: string): Promise<{ plan: { prune: string[] } }> {
  return postJson<{ plan: { prune: string[] } }>("/api/storyboard/prune", { root });
}

export function deletePrunableAssets(root: string): Promise<{ deleted: string[] }> {
  return postJson<{ deleted: string[] }>("/api/storyboard/prune", { root, apply: true });
}

export function exportStoryboard(
  body: {
    root: string;
    /** The sequence and the revision that the Edit view shows (spec D9a). */
    sequenceId: string;
    revision: number;
    outputPath: string;
    preset: ExportPresetId;
    includeBrand: boolean;
    brand: {
      title: { text: string };
      outro: { text: string };
      contact: { name: string };
      lowerThird: { name: string };
      loudnessLufs: number;
    };
    geometry: PreviewGeometry;
    /** The consent to replace the file that a `destination-exists` refusal named. */
    replaceToken?: string;
  },
  context?: MediaContext,
): Promise<JobRecord> {
  return postJson<JobRecord>("/api/storyboard/export", {
    ...body,
    ...(context === undefined ? {} : { context }),
  });
}

export function estimateImage(
  root: string,
  sceneId: string,
  prompt: string,
): Promise<{ estimate: number; provider: string }> {
  return postJson<{ estimate: number; provider: string }>("/api/storyboard/generate-image", {
    root,
    sceneId,
    prompt,
    dryRun: true,
  });
}

export function generateImage(
  root: string,
  sceneId: string,
  prompt: string,
): Promise<{ assetId: string; cost: number; document: StoryboardDocument }> {
  return postJson<{ assetId: string; cost: number; document: StoryboardDocument }>(
    "/api/storyboard/generate-image",
    { root, sceneId, prompt },
  );
}

export function estimateVideo(
  root: string,
  sceneId: string,
  prompt: string,
  durationSeconds: number,
): Promise<{ estimate: number; provider: string }> {
  return postJson<{ estimate: number; provider: string }>("/api/storyboard/generate-video", {
    root,
    sceneId,
    prompt,
    durationSeconds,
    dryRun: true,
  });
}

export function generateVideo(
  root: string,
  sceneId: string,
  prompt: string,
  durationSeconds: number,
): Promise<JobRecord> {
  return postJson<JobRecord>("/api/storyboard/generate-video", {
    root,
    sceneId,
    prompt,
    durationSeconds,
  });
}

export function getScript(root: string): Promise<{ script: string }> {
  return request<{ script: string }>(`/api/script?root=${encodeURIComponent(root)}`);
}

export function saveScript(root: string, script: string): Promise<{ script: string }> {
  return putJson<{ script: string }>("/api/script", { root, script });
}

/** The draft state the take list reads from `project.db` (spec "Schema version 4"). */
export type TakeDraftState = {
  step: string;
  error: string | null;
  code: string | null;
  sourceId: string | null;
  /** The first and last draft revisions; both 0 means the draft applied no cuts. */
  firstRevision?: number | null;
  lastRevision?: number | null;
};

/** One take list entry: the legacy manifest entry plus its stored draft state. */
export type TakeListEntry = StudioTake & { draft?: TakeDraftState };

export function listTakes(root: string): Promise<{ takes: TakeListEntry[] }> {
  return request<{ takes: TakeListEntry[] }>(
    `/api/takes?root=${encodeURIComponent(root)}`,
  );
}

/** Starts a retry job for a take that still has its upload or artifacts. */
export function retryTakeDraft(root: string, takeId: string): Promise<JobRecord> {
  return postJson<JobRecord>("/api/takes/retry", { root, takeId, action: "retry" });
}

/**
 * Makes a take's source active so its draft opens in Edit. When
 * `expectedActiveSourceId` is given, the server refuses if the active source
 * changed since the draft job started.
 */
export function openTakeDraft(
  root: string,
  takeId: string,
  expectedActiveSourceId?: string | null,
): Promise<{ sourceId: string }> {
  return postJson<{ sourceId: string }>("/api/takes/retry", {
    root,
    takeId,
    action: "open",
    ...(expectedActiveSourceId === undefined ? {} : { expectedActiveSourceId }),
  });
}

/** The cards of one take, bound to the sequence state the creator reviewed. */
export type TakeCardsResult = {
  takeId: string;
  sourceId: string;
  sequenceId: string;
  revision: number;
  language: "th" | "en" | null;
  transcriptVersion: number | null;
  cards: Card[];
};

/** Reads the review cards of one take; a later transcription does not change them. */
export function getTakeCards(root: string, takeId: string): Promise<TakeCardsResult> {
  return request<TakeCardsResult>(
    `/api/takes/cards?root=${encodeURIComponent(root)}&takeId=${encodeURIComponent(takeId)}`,
  );
}

/** Stores a Keep for one open card at the revision the creator reviewed. */
export function keepCard(
  root: string,
  card: {
    takeId: string;
    scriptRevision: string;
    beatId: string;
    sequenceId: string;
    expectedRevision: number;
  },
): Promise<TakeCardsResult> {
  return postJson<TakeCardsResult>("/api/takes/cards", {
    root,
    takeId: card.takeId,
    scriptRevision: card.scriptRevision,
    beatId: card.beatId,
    sequenceId: card.sequenceId,
    expectedRevision: card.expectedRevision,
  });
}

/**
 * Uploads a recording for normalization. The body is base64 so the WebM bytes
 * survive the JSON transport intact; the response is the normalization job.
 */
export async function uploadTake(body: {
  root: string;
  takeId: string;
  durationSeconds: number;
  recordedSeconds: number;
  script: string;
  language: ProjectLanguage | null;
  markers: readonly TakeMarker[];
  dataBase64: string;
}): Promise<JobRecord> {
  const response = await fetch("/api/takes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(data?.error ?? `upload ${response.status}`);
  }
  return (await response.json()) as JobRecord;
}

export function getSystem(): Promise<{
  transcription?: { label: string; cloud: boolean; hint?: string };
}> {
  return request<{ transcription?: { label: string; cloud: boolean; hint?: string } }>(
    "/api/system",
  );
}

export function transcribe(projectRoot: string): Promise<JobRecord> {
  return postJson<JobRecord>("/api/transcribe", { projectRoot });
}

export function transcribeBatch(roots: string[]): Promise<{
  plan: { items: unknown[] };
  job: JobRecord;
}> {
  return postJson<{ plan: { items: unknown[] }; job: JobRecord }>("/api/transcribe/batch", {
    roots,
  });
}

export function getJob(id: string): Promise<JobRecord> {
  return request<JobRecord>(`/api/jobs/${id}`);
}

export function cancelJob(id: string): Promise<JobRecord> {
  return request<JobRecord>(`/api/jobs/${id}`, { method: "DELETE" });
}

/** Starts a play-edit render, or answers the cached file. */
export type StartPlaybackRequest = {
  root: string;
  sequenceId: string;
  revision: number;
};

/** The result of one play-edit request. A missing asset comes back as a value. */
export type StartPlaybackResult =
  | { ok: true; started: true; jobId: string; playbackId: string }
  | { ok: true; started: false; playbackId: string }
  | { ok: false; status: 409; code: "asset-missing"; message: string; itemId: string }
  | { ok: false; status: 422; code: "unknown-revision"; message: string }
  | { ok: false; status: number; message: string };

/**
 * Renders the edited revision for playback in context. A cached file answers
 * without a job; a missing matched asset answers 409 with the one sentence.
 */
export async function startPlayback(request: StartPlaybackRequest): Promise<StartPlaybackResult> {
  const response = await fetch("/api/media/playback", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  const data: unknown = await response.json().catch(() => ({}));
  const record: Record<string, unknown> =
    typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
  if (response.ok) {
    if (record.ready === true && typeof record.playbackId === "string") {
      return { ok: true, started: false, playbackId: record.playbackId };
    }
    if (typeof record.jobId === "string" && typeof record.playbackId === "string") {
      return { ok: true, started: true, jobId: record.jobId, playbackId: record.playbackId };
    }
    throw new Error("The play-edit answer was not understood.");
  }
  if (response.status === 409 && record.code === "asset-missing") {
    return {
      ok: false,
      status: 409,
      code: "asset-missing",
      message: typeof record.error === "string" ? record.error : "The generated clip is missing.",
      itemId: typeof record.itemId === "string" ? record.itemId : "",
    };
  }
  if (response.status === 422 && record.code === "unknown-revision") {
    return {
      ok: false,
      status: 422,
      code: "unknown-revision",
      message: typeof record.error === "string" ? record.error : "The revision does not exist.",
    };
  }
  return {
    ok: false,
    status: response.status,
    message: typeof record.error === "string" ? record.error : `HTTP ${response.status}`,
  };
}

/** Streams one rendered play-edit. */
export function playbackFileUrl(root: string, playbackId: string): string {
  return `/api/media/playback?root=${encodeURIComponent(root)}&id=${playbackId}`;
}

/** One distinct speech part in a quote. */
export type SpeechQuotePartView = {
  ordinal: number;
  requestKey: string;
  characters: number;
  priceCents: number;
  cached: boolean;
  assetId: string | null;
  durationSeconds: number | null;
};

/** One quoted beat, echoed so the client can start the preview build. */
export type PreviewQuoteBeat = {
  beatId: string;
  text: string;
  settings?: Record<string, unknown>;
};

/** The owner-approved price of one exact speech batch. */
export type SpeechQuoteView = {
  quoteId: string | null;
  state: "quoted" | "all-cached";
  parts: SpeechQuotePartView[];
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
  liveNotice: string | null;
  breakdown: unknown;
  /** The exact snapshot the quote priced; null for a punch-in quote. */
  scriptRevision: string | null;
  /** The exact beats the quote priced; null for a punch-in quote. */
  beats: PreviewQuoteBeat[] | null;
};

/** A confirmed speech job, or the all-ready path with no paid work. */
export type SpeechConfirmView =
  | { jobId: string; requestKeys: string[]; confirmedPriceCents: number }
  | { ready: true; parts: SpeechQuotePartView[] };

/** The body of POST /api/speech/quote. */
export type SpeechQuoteRequest =
  | {
      root: string;
      purpose: "preview";
      language: "th" | "en";
      scriptRevision: string;
      beats: { beatId: string; text: string; settings?: Record<string, unknown> }[];
      settings?: Record<string, unknown>;
    }
  | {
      root: string;
      purpose: "punch-in";
      language: "th" | "en";
      text: string;
      sequenceId: string;
      expectedRevision: number;
      transcriptVersion: number;
      targets: unknown[];
      card?: unknown;
      settings?: Record<string, unknown>;
    };

/** Quotes one exact speech batch. No provider call runs here. */
export function quoteSpeech(input: SpeechQuoteRequest): Promise<SpeechQuoteView> {
  return postJson<SpeechQuoteView>("/api/speech/quote", input);
}

/** The body of POST /api/preview/quote. The server reads the current editor snapshot. */
export type PreviewQuoteRequest = {
  root: string;
  language: "th" | "en";
  scriptRevision?: string;
  beats?: { beatId: string; text: string; settings?: Record<string, unknown> }[];
  settings?: Record<string, unknown>;
};

/** Quotes the current planned preview. No provider call runs here. */
export function quotePreview(input: PreviewQuoteRequest): Promise<SpeechQuoteView> {
  return postJson<SpeechQuoteView>("/api/preview/quote", input);
}

/** Confirms one quote. This is the only client call that may start a paid job. */
export function confirmSpeech(
  root: string,
  quoteId: string,
  confirmationId: string,
): Promise<SpeechConfirmView> {
  return postJson<SpeechConfirmView>("/api/speech/confirm", {
    root,
    quoteId,
    confirmationId,
  });
}

/** The body of POST /api/speech/hear. The Hear renders locally and never synthesizes. */
export type HearSpeechRequest = {
  root: string;
  targets: unknown[];
  expectedRevision: number;
  sequenceId: string;
  transcriptVersion: number;
  card?: unknown;
  language: "th" | "en";
  text: string;
  settings?: Record<string, unknown>;
};

/** The prepared Hear: its job, its id and its settings hash. */
export type HearSpeechResult = {
  jobId: string;
  heardId: string;
  heardSettingsHash: string;
};

/** Starts one local Hear render for the exact text. No provider call runs here. */
export function hearSpeech(input: HearSpeechRequest): Promise<HearSpeechResult> {
  return postJson<HearSpeechResult>("/api/speech/hear", input);
}

/** The body of POST /api/preview/build. The beats repeat the quoted snapshot. */
export type PreviewBuildRequest = {
  root: string;
  /** The confirmed quote id, or "all-cached" when the quote needed no payment. */
  quoteId: string | "all-cached";
  language: "th" | "en";
  scriptRevision: string;
  beats: PreviewQuoteBeat[];
  settings?: Record<string, unknown>;
};

/** Starts the local preview build for one quoted batch. No provider call runs here. */
export function buildPreview(input: PreviewBuildRequest): Promise<{ jobId: string }> {
  return postJson<{ jobId: string }>("/api/preview/build", input);
}

/** The recorded cost of one speech job in cents, or null when unknown. */
export function getRecordedSpeechCost(
  root: string,
  jobId: string,
): Promise<{ recordedPriceCents: number | null }> {
  return request<{ recordedPriceCents: number | null }>(
    `/api/speech/recorded?root=${encodeURIComponent(root)}&jobId=${encodeURIComponent(jobId)}`,
  );
}

/** The body of POST /api/storyboard/animatic. The render is always web-h264. */
export type AnimaticRequest = {
  root: string;
  context: MediaContext;
  brand?: StoryboardBrand;
  includeBrand?: boolean;
  geometry?: PreviewGeometry;
};

/** Starts the cached animatic render, or answers ready when it is cached. */
export function requestAnimatic(
  input: AnimaticRequest,
): Promise<{ ready: true; animaticId: string } | { jobId: string; animaticId: string }> {
  return postJson<{ ready: true; animaticId: string } | { jobId: string; animaticId: string }>(
    "/api/storyboard/animatic",
    input,
  );
}

/** The project-scoped URL of one rendered animatic. */
export function animaticUrl(root: string, animaticId: string): string {
  return `/api/media/animatic?root=${encodeURIComponent(root)}&id=${encodeURIComponent(animaticId)}`;
}

/** The project-scoped URL of one stored speech asset. */
export function speechAssetUrl(root: string, assetId: string): string {
  return `/api/media/speech/${encodeURIComponent(assetId)}?root=${encodeURIComponent(root)}`;
}

/** The published preview pointer with the head revision of its sequence. */
export type PreviewPointer = {
  sourceId: string;
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  scriptRevision: string;
  previewIdentity: string;
  createdAt: string;
};

/** Reads the project's published preview pointer. Rejects when none exists. */
export function getPreviewPointer(root: string): Promise<PreviewPointer> {
  return request<PreviewPointer>(`/api/preview/pointer?root=${encodeURIComponent(root)}`);
}

/** The creator's own voice and its consent time. */
export type ProjectVoice = {
  voiceId: string | null;
  consentAt: string | null;
};

/** Reads the project's own voice. A project without one answers nulls. */
export function getProjectVoice(root: string): Promise<ProjectVoice> {
  return request<ProjectVoice>(`/api/projects/voice?root=${encodeURIComponent(root)}`);
}

/** Saves the voice. The consent box must be checked; the server refuses without it. */
export function saveProjectVoice(
  root: string,
  voiceId: string,
  consent: boolean,
): Promise<ProjectVoice> {
  return putJson<ProjectVoice>("/api/projects/voice", { root, voiceId, consent });
}

/** Clears the voice and its consent. No consent box is needed to clear. */
export function clearProjectVoice(root: string): Promise<ProjectVoice> {
  return putJson<ProjectVoice>("/api/projects/voice", { root, voiceId: null });
}

/** Lists folders, and media files when `includeFiles` is set, for a browser or picker. */
export function listFolder(
  target?: string,
  options: { includeFiles?: boolean } = {},
): Promise<FsListing> {
  const params: string[] = [];
  if (options.includeFiles === true) {
    params.push("includeFiles=1");
  }
  if (target !== undefined) {
    params.push(`path=${encodeURIComponent(target)}`);
  }
  const query = params.length === 0 ? "" : `?${params.join("&")}`;
  return request<FsListing>(`/api/fs/list${query}`);
}
