import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile as readFileBytes, rm } from "node:fs/promises";
import path from "node:path";
import {
  nodeFileSystem,
  projectPaths,
  resolveContainedFile,
  resolveInsideProject,
  writeFileAtomic,
  ProjectError,
  type FileSystem,
  type JobKind,
  type JobRegistry,
  type RealpathFn,
  type TranscriptDocument,
} from "@verbal/core";
import {
  ProjectDb,
  checkLinkedSource,
  type PreviewPointerRow,
  type SourceRow,
} from "@verbal/core/project-db";
import {
  RESERVED_SCENE_ID_PREFIX,
  STORYBOARD_SCHEMA_VERSION,
  StoryboardError,
  anchorIndexFromTranscript,
  effectiveVisual,
  parseStoryboard,
  serializeStoryboard,
  serializeStoryboardAsRead,
  upgradeStoryboard,
  validateStoryboard,
  type Scene,
  type StoryboardDocument,
  type VisualKind,
} from "@verbal/storyboard";
import {
  assembleStoryboard,
  audioFromBrand,
  describeStepAudioMismatch,
  buildProvenanceManifest,
  type ProvenanceManifest,
  createFileSlideCache,
  createStepRenderer,
  joinSteps,
  type JoinStepsDeps,
  planAssembly,
  plannedFrames,
  planPreview,
  serializeProvenance,
  validateBrandKit,
  PREVIEW_CARD_LABEL,
  type BrandKit,
  type PreviewGeometry,
  type PreviewOutput,
  type PreviewOutputStep,
  type PreviewTier,
  type FfmpegRun,
  type GeneratedStepMedia,
  type SlideRenderer,
  type StepScene,
  type SliceMediaItem,
} from "@verbal/compose";
import {
  ExportError,
  probeMedia,
  readSoundFrames,
  resolveExportDestination,
  resolvePreset,
  runCommand,
  withPresetExtension,
  type Lstat,
  type MediaInfo,
} from "@verbal/media";
import {
  project as projectWords,
  toTranscriptDocument,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import {
  buildPreviewContext,
  buildRecordingContext,
  resolveStoryboard,
  type AnchorContext,
  type AnchorUnresolvedReason,
  type ResolvedStoryboard,
} from "./anchor-resolve";
import { canonicalJson } from "@verbal/storyboard/hash";
import { failure, messageOf } from "./api-errors";
import type { ApiResponse } from "./jobs-api";
import { ensureAnimaticCacheDir, readAnimaticSidecar, resolveAnimaticFile, writeAnimaticSidecar } from "./media-file";
import { requireCurrentProject } from "./project-guard";
import { withProjectLock } from "./project-lock";
import {
  RENDERER_MISSING_MESSAGE,
  rendererDependenciesInstalled,
  resolveRendererPath,
} from "./remotion-renderer";
import { renderFraction, reportJoin } from "./export-job";
import { lostSoundWarnings } from "./lost-sound";
import { provenancePathFor, runStoryboardExport, splitSliceRuns } from "./storyboard-export";
import {
  publishCheck,
  refuseProjectDocument,
  refuseRecordingFile,
  refuseRecordingFolder,
} from "./export-destination";
import { checkRenderedVideo, probeRenderedVideo, type RenderedVideo } from "./render-probe";
import { resolveStoryboardPropsWithCues } from "./generated-cover-context";
import {
  checkCheckedDirectory,
  ensureCheckedDirectory,
  ensureCheckedFile,
} from "./checked-work-directory";
import type { DroppedPropCue } from "./prop-cues";
import { chooseCover, type CoverScene } from "./cover";
import { resolveMatchedAsset } from "./matched-asset";
import { createSpeechRuntime } from "./speech-provider";
import {
  computeSceneSlices,
  type TalkItem,
} from "./talk-ranges";
import { requireReplaceConsent } from "./replace-consent";
import { parseRequest } from "./request-schema";
import { replaceTokenRequest } from "./schemas";
import { asRecord, requireAbsolutePath, requireString } from "./validation";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** Reads `storyboard.json`, treating a missing file as an empty storyboard. */
export async function readStoryboard(fs: FileSystem, root: string): Promise<StoryboardDocument> {
  try {
    return parseStoryboard(await fs.readFile(projectPaths(root).storyboard));
  } catch (error) {
    if (isNotFound(error)) {
      return { schemaVersion: STORYBOARD_SCHEMA_VERSION, scenes: [] };
    }
    throw error;
  }
}

export type StoryboardSnapshot = {
  document: StoryboardDocument;
  version: string;
};

const VERSION_PATTERN = /^[0-9a-f]{64}$/;

/** SHA-256 of the canonical bytes of the document as read, without in-memory binding. */
export function storyboardVersion(document: StoryboardDocument): string {
  return createHash("sha256").update(serializeStoryboardAsRead(document)).digest("hex");
}

/** Reads the document and the version of its serialized form. */
export async function readStoryboardSnapshot(
  fs: FileSystem,
  root: string,
): Promise<StoryboardSnapshot> {
  const document = await readStoryboard(fs, root);
  return { document, version: storyboardVersion(document) };
}

function parseGeometry(value: unknown): PreviewGeometry {
  const record = asRecord(value);
  const fps = typeof record.fps === "number" && record.fps > 0 ? record.fps : 30;
  const width = typeof record.width === "number" && record.width >= 2 ? record.width : 1920;
  const height = typeof record.height === "number" && record.height >= 2 ? record.height : 1080;
  return { fps, width, height };
}

/** The brand the preview shows: the project name as title and no outro. */
export function defaultPreviewBrand(root: string): BrandKit {
  const db = ProjectDb.open(root);
  try {
    return {
      title: { text: db.project().name },
      outro: { text: "" },
      contact: { name: "" },
      lowerThird: { name: "" },
      loudnessLufs: -16,
    };
  } finally {
    db.close();
  }
}

/**
 * The one output timeline the preview plan and the resolver share.
 *
 * The PREVIEW card is first and outside the sequence timeline. Brand cards keep
 * the position and duration `planAssembly` gives them. Cumulative frame
 * boundaries round once, so a step's frames agree with the export's frame grid.
 */
export function planPreviewOutput(input: {
  scenes: readonly { sceneId: string; startSeconds: number; endSeconds: number }[];
  brand: BrandKit;
  includeBrand: boolean;
  preview: boolean;
  fps: number;
}): PreviewOutput {
  const assembly = planAssembly({
    scenes: input.scenes,
    brand: input.brand,
    includeBrand: input.includeBrand,
    preview: input.preview,
  });
  const steps: PreviewOutputStep[] = [];
  let frame = 0;
  let seconds = 0;

  const push = (
    step: Pick<PreviewOutputStep, "kind" | "id" | "label" | "role">,
    durationSeconds: number,
  ): void => {
    const startSeconds = seconds;
    const endSeconds = startSeconds + durationSeconds;
    const endFrame = Math.round(endSeconds * input.fps);
    steps.push({
      ...step,
      startSeconds,
      endSeconds,
      startFrame: frame,
      endFrame,
    });
    frame = endFrame;
    seconds = endSeconds;
  };

  for (const step of assembly) {
    if (step.kind === "preview-card") {
      push({ kind: "preview-card", id: "preview", label: PREVIEW_CARD_LABEL }, step.durationSeconds);
    } else if (step.kind === "brand") {
      push({ kind: "brand", id: step.role, role: step.role }, step.durationSeconds);
    } else if (step.kind === "scene") {
      push({ kind: "scene", id: step.sceneId }, step.durationSeconds);
    } else {
      push({ kind: "scene", id: step.stepId }, step.durationSeconds);
    }
  }

  return { steps, totalFrames: frame, fps: input.fps };
}

/** The sequence state, source words and adapter view of one revision. */
export type SequenceSnapshot = {
  state: SequenceState;
  revision: number;
  words: SourceWord[];
  transcript: TranscriptDocument;
  language: string;
  transcriptVersion: number;
};

/**
 * One media snapshot shared by storyboard preview, export, resolve, look and
 * comments. An absent context keeps the active-recording behaviour of old
 * clients (spec D8).
 */
export type MediaContext = {
  kind: "recording" | "preview";
  sourceId: string;
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  scriptRevision: string;
  /** Required for preview and export; a read may omit it. */
  storyboardVersion?: string;
};

/** The sequence and transcript a request names. */
export type SequenceAt = {
  source?: "active" | "preview";
  sequenceId?: string;
  revision?: number;
  transcriptVersion?: number;
  /** Identity fields checked before revision and transcript lookups (A05). */
  context?: MediaContext;
};

export type SequenceSnapshotResult =
  { ok: true; snapshot: SequenceSnapshot } | { ok: false; response: ApiResponse };

/** The source, pointer and one sequence revision, read in one store session. */
export type ProjectSequence = {
  source: SourceRow | null;
  pointer?: PreviewPointerRow | null;
  snapshot: SequenceSnapshotResult;
};

function requireWholeNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError("invalid-document", `${field} must be a non-negative integer`);
  }
  return value;
}

/**
 * Parses one optional media context. A client may send the object itself in a
 * JSON body or a JSON-encoded string in a GET query. Absent means active
 * recording; a malformed context is refused as an invalid document.
 */
export function parseMediaContext(value: unknown): MediaContext | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new ProjectError("invalid-document", "context must be valid JSON");
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProjectError("invalid-document", "context must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind !== "recording" && record.kind !== "preview") {
    throw new ProjectError("invalid-document", "context.kind must be recording or preview");
  }
  const context: MediaContext = {
    kind: record.kind,
    sourceId: requireString(record.sourceId, "context.sourceId"),
    sequenceId: requireString(record.sequenceId, "context.sequenceId"),
    revision: requireWholeNumber(record.revision, "context.revision"),
    transcriptVersion: requireWholeNumber(record.transcriptVersion, "context.transcriptVersion"),
    scriptRevision: requireString(record.scriptRevision, "context.scriptRevision"),
  };
  if (record.storyboardVersion !== undefined) {
    context.storyboardVersion = requireString(record.storyboardVersion, "context.storyboardVersion");
  }
  return context;
}

function transcriptNotFound(
  code: string,
  sourceId: string,
  version: number | undefined,
): ApiResponse {
  return {
    status: 404,
    body: {
      code,
      error:
        version === undefined
          ? `no transcript for source ${sourceId}`
          : `no transcript version ${version} for source ${sourceId}`,
    },
  };
}

function noPreview(root: string): ApiResponse {
  return {
    status: 404,
    body: { code: "no-preview", error: `no preview has been published at ${root}` },
  };
}

/** A preview writes `preview-<short id>` in the requested export folder. */
function previewOutputPath(outputPath: string, sourceId: string): string {
  const shortId = sourceId.replace(/^src_/, "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "preview";
  return path.join(path.dirname(outputPath), `preview-${shortId}${path.extname(outputPath)}`);
}

function missingPreviewSource(sourceId: string): ApiResponse {
  return {
    status: 409,
    body: {
      code: "preview-source-missing",
      error: `the preview source ${sourceId} is missing; rebuild the preview`,
    },
  };
}

function staleContext(message: string): ApiResponse {
  return { status: 409, body: { code: "stale-context", error: message } };
}

function notFound(root: string): SequenceSnapshotResult {
  return { ok: false, response: { status: 404, body: { error: `no transcript at ${root}` } } };
}

function unknownRevision(revision: number): ApiResponse {
  return {
    status: 422,
    body: { code: "unknown-revision", error: `revision ${revision} does not exist` },
  };
}

/**
 * Reads the active source and one sequence revision in one store session.
 *
 * No async work runs between the two reads, so an edit cannot land between
 * them (spec S6-10). Without an explicit revision the active sequence and its
 * current revision are used. A project without media or transcript gives 404.
 * An unknown sequence or revision, or a sequence of another source, gives 422
 * `unknown-revision` (spec D9a). `source: "preview"` reads the preview pointer
 * instead and never falls back to the active recording (spec D6).
 */
export function readProjectSequence(root: string, at: SequenceAt = {}): ProjectSequence {
  if (at.source === "preview") {
    return readPreviewSequence(root, at);
  }
  const db = ProjectDb.open(root);
  try {
    const view = db.view();
    if (view.sourceId === null || view.sequenceId === null) {
      return { source: null, pointer: null, snapshot: notFound(root) };
    }
    const source = db.source(view.sourceId);
    if (source === null) {
      return { source: null, pointer: null, snapshot: notFound(root) };
    }
    // The revision check runs before the transcript check, so an unknown
    // revision answers 422 even on a source without a transcript (S6-15).
    const sequenceId = at.sequenceId ?? view.sequenceId;
    const revision = at.revision ?? view.revision;
    const state = db.stateAt(sequenceId, revision);
    if (state === null || state.sourceId !== source.id) {
      return { source, pointer: null, snapshot: { ok: false, response: unknownRevision(revision) } };
    }
    const transcript =
      at.transcriptVersion === undefined
        ? db.latestTranscript(source.id)
        : db.transcriptVersion(source.id, at.transcriptVersion);
    if (transcript === null) {
      return {
        source,
        pointer: null,
        snapshot: {
          ok: false,
          response: transcriptNotFound(
            "no-transcript",
            source.id,
            at.transcriptVersion,
          ),
        },
      };
    }
    const projection = projectWords(state, transcript.words);
    return {
      source,
      pointer: null,
      snapshot: {
        ok: true,
        snapshot: {
          state,
          revision,
          words: transcript.words,
          transcript: toTranscriptDocument(state, projection).document,
          language: transcript.language,
          transcriptVersion: transcript.version,
        },
      },
    };
  } finally {
    db.close();
  }
}

/** Reads the pointer's source, sequence and immutable transcript version. */
function readPreviewSequence(root: string, at: SequenceAt): ProjectSequence {
  const db = ProjectDb.open(root);
  try {
    const pointer = db.previewPointer();
    if (pointer === null) {
      return { source: null, pointer: null, snapshot: { ok: false, response: noPreview(root) } };
    }
    const source = db.source(pointer.sourceId);
    if (source === null || source.origin !== "preview") {
      return { source: null, pointer, snapshot: { ok: false, response: missingPreviewSource(pointer.sourceId) } };
    }
    const identity = at.context;
    if (
      identity !== undefined &&
      (identity.sourceId !== pointer.sourceId ||
        identity.sequenceId !== pointer.sequenceId ||
        identity.transcriptVersion !== pointer.transcriptVersion ||
        identity.scriptRevision !== pointer.scriptRevision)
    ) {
      return { source, pointer, snapshot: { ok: false, response: staleContext("the context does not name the published preview") } };
    }
    const history = db.sequenceHistory(source.id);
    if (history === null) {
      return {
        source,
        pointer,
        snapshot: {
          ok: false,
          response: {
            status: 409,
            body: {
              code: "preview-sequence-missing",
              error: `the preview sequence for ${source.id} is missing; rebuild the preview`,
            },
          },
        },
      };
    }
    const sequenceId = at.sequenceId ?? pointer.sequenceId;
    const revision = at.revision ?? history.revision;
    const state = db.stateAt(sequenceId, revision);
    if (
      state === null ||
      state.sourceId !== source.id ||
      sequenceId !== pointer.sequenceId
    ) {
      return { source, pointer, snapshot: { ok: false, response: unknownRevision(revision) } };
    }
    const version = at.transcriptVersion ?? pointer.transcriptVersion;
    const transcript = db.transcriptVersion(source.id, version);
    if (transcript === null) {
      return {
        source,
        pointer,
        snapshot: {
          ok: false,
          response: transcriptNotFound("no-preview-transcript", source.id, version),
        },
      };
    }
    const projection = projectWords(state, transcript.words);
    return {
      source,
      pointer,
      snapshot: {
        ok: true,
        snapshot: {
          state,
          revision,
          words: transcript.words,
          transcript: toTranscriptDocument(state, projection).document,
          language: transcript.language,
          transcriptVersion: transcript.version,
        },
      },
    };
  } finally {
    db.close();
  }
}

/** The source view and anchor context one media reader must use. */
export type MediaContextRead = {
  loaded: ProjectSequence;
  context: MediaContext | null;
  anchor: AnchorContext | null;
  /** Set when the request must be refused before any storyboard work. */
  refused?: ApiResponse;
};

/** Resolves one optional context into a source read and its anchor context. */
export function readMediaContext(
  root: string,
  context: MediaContext | undefined,
  readProject: (root: string, at?: SequenceAt) => ProjectSequence = readProjectSequence,
): MediaContextRead {
  if (context === undefined) {
    const loaded = readProject(root);
    if (!loaded.snapshot.ok) {
      return { loaded, context: null, anchor: null, refused: loaded.snapshot.response };
    }
    return { loaded, context: null, anchor: anchorFromLoaded(root, loaded) };
  }

  if (context.kind === "preview") {
    const loaded = readProject(root, {
      source: "preview",
      sequenceId: context.sequenceId,
      revision: context.revision,
      transcriptVersion: context.transcriptVersion,
      context,
    });
    if (!loaded.snapshot.ok) {
      return { loaded, context, anchor: null, refused: loaded.snapshot.response };
    }
    const pointer = loaded.pointer;
    if (pointer === null || pointer === undefined || loaded.source === null) {
      return { loaded, context, anchor: null, refused: noPreview(root) };
    }
    if (context.sourceId !== pointer.sourceId) {
      return {
        loaded,
        context,
        anchor: null,
        refused: staleContext(`the source ${context.sourceId} is not the preview source`),
      };
    }
    if (
      context.scriptRevision !== pointer.scriptRevision ||
      context.transcriptVersion !== pointer.transcriptVersion
    ) {
      return {
        loaded,
        context,
        anchor: null,
        refused: staleContext("the context does not name the current preview"),
      };
    }
    const snapshot = loaded.snapshot.snapshot;
    const anchor = buildPreviewContext(
      pointer,
      loaded.source.id,
      snapshot.state,
      snapshot.words,
      snapshot.language,
    );
    return { loaded, context, anchor };
  }

  const refusal = recordingContextRefusal(root, context);
  if (refusal !== undefined) {
    return { loaded: readProject(root), context, anchor: null, refused: refusal };
  }
  const loaded = readProject(root, {
    sequenceId: context.sequenceId,
    revision: context.revision,
    transcriptVersion: context.transcriptVersion,
  });
  if (!loaded.snapshot.ok) {
    return { loaded, context, anchor: null, refused: loaded.snapshot.response };
  }
  if (loaded.source === null) {
    return {
      loaded,
      context,
      anchor: null,
      refused: { status: 400, body: { error: "project has no media" } },
    };
  }
  const anchor = contextFor(root, loaded.source.id, {
    sequenceId: context.sequenceId,
    revision: context.revision,
    transcriptVersion: context.transcriptVersion,
    scriptRevision: context.scriptRevision,
  });
  return { loaded, context, anchor };
}

/** The 409 a preview or export answers when its storyboard version is stale. */
export function staleStoryboardVersion(current: StoryboardSnapshot): ApiResponse {
  return {
    status: 409,
    body: {
      code: "stale-version",
      error: "storyboard changed since it was read",
      document: current.document,
      version: current.version,
    },
  };
}

/** A context that carries a version must match the document read for it. */
export function staleStoryboardVersionIfChanged(
  context: MediaContext | null | undefined,
  current: StoryboardSnapshot,
): ApiResponse | undefined {
  if (
    context?.storyboardVersion === undefined ||
    context.storyboardVersion === current.version
  ) {
    return undefined;
  }
  return staleStoryboardVersion(current);
}

/** Reads a required revision field; it must be a whole revision. */
function requireRevisionField(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectError("invalid-document", "revision must be a non-negative integer");
  }
  return value;
}

/** A 422 that names every unresolved scene and its reason. */
export function unresolvedAnchorResponse(
  reasons: Map<string, AnchorUnresolvedReason>,
): ApiResponse | undefined {
  if (reasons.size === 0) {
    return undefined;
  }
  const sceneIds = [...reasons.keys()];
  return {
    status: 422,
    body: {
      code: "unresolved-anchor",
      error: `unresolved scenes: ${sceneIds.join(", ")}`,
      sceneIds,
      reasons: Object.fromEntries(reasons),
    },
  };
}

/** The context of one media reader at the requested media snapshot. */
function contextFor(
  root: string,
  sourceId: string | undefined,
  at?: Parameters<typeof buildRecordingContext>[2],
): AnchorContext | null {
  return sourceId === undefined ? null : buildRecordingContext(root, sourceId, at);
}

/** The script revision a take or the editor snapshot uses for one source. */
function snapshotRevisionForSource(root: string, sourceId: string): string | null {
  const db = ProjectDb.open(root);
  try {
    const take = db
      .listTakes()
      .find((candidate) => candidate.sourceId === sourceId && candidate.draftStep === "drafted");
    return take?.scriptRevision ?? db.editorScript()?.scriptRevision ?? null;
  } finally {
    db.close();
  }
}

/**
 * Builds the anchor context from the snapshot one reader already loaded.
 *
 * A legacy preview or export reads the active source, sequence revision and
 * transcript once, then passes those facts to the anchor context. An edit that
 * lands after the read cannot split the slice timing from the anchor state (A04).
 */
function anchorFromLoaded(root: string, loaded: ProjectSequence): AnchorContext | null {
  if (!loaded.snapshot.ok || loaded.source === null) {
    return null;
  }
  const { state, revision, transcriptVersion } = loaded.snapshot.snapshot;
  const scriptRevision = snapshotRevisionForSource(root, loaded.source.id);
  return contextFor(root, loaded.source.id, {
    sequenceId: state.sequenceId,
    revision,
    transcriptVersion,
    ...(scriptRevision === null ? {} : { scriptRevision }),
  });
}

/**
 * Validates every identity field of a recording context.
 *
 * Final refusal table: a foreign source, a sequence of another source, an
 * unknown transcript version or a different script revision answers 409
 * `stale-context`; an unknown revision of the right sequence answers 422
 * `unknown-revision`; a project without a preview pointer answers 404
 * `no-preview`. A snapshot with no take or editor revision is accepted and its
 * beat anchors later resolve as `stale-script`.
 */
function recordingContextRefusal(root: string, context: MediaContext): ApiResponse | undefined {
  const db = ProjectDb.open(root);
  try {
    const source = db.source(context.sourceId);
    if (source === null || source.origin !== "recording") {
      return staleContext("the context names a source that is not a recording");
    }
    const active = db.activeSource();
    if (active === null || active.id !== context.sourceId) {
      return staleContext("the context names a different source than the active recording");
    }
    if (db.sequenceIdForSource(source.id) !== context.sequenceId) {
      return staleContext("the context names a sequence of another source");
    }
    if (db.stateAt(context.sequenceId, context.revision) === null) {
      return unknownRevision(context.revision);
    }
    if (db.transcriptVersion(source.id, context.transcriptVersion) === null) {
      return staleContext("the context names an unknown transcript version");
    }
    const take = db
      .listTakes()
      .find((candidate) => candidate.sourceId === source.id && candidate.draftStep === "drafted");
    const snapshotRevision = take?.scriptRevision ?? db.editorScript()?.scriptRevision ?? null;
    if (snapshotRevision !== null && snapshotRevision !== context.scriptRevision) {
      return staleContext("the context names a different script revision");
    }
    return undefined;
  } finally {
    db.close();
  }
}

/** The camera card text of one scene in a synthetic-voice preview. */
function cameraText(scene: Scene, context: AnchorContext | null): string {
  const anchor = scene.anchor;
  if (anchor.kind === "beats" && context !== null) {
    const beat = context.beats.find((candidate) => candidate.id === anchor.startBeatId);
    if (beat !== undefined) {
      return `Camera: ${beat.text}`;
    }
  }
  return "Camera: this beat";
}

/** Beats of one stored script snapshot, or null when the snapshot is unusable. */
function snapshotBeats(json: string): { id: string; text: string }[] | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed.map((entry) => {
      const record = entry as { beatId?: unknown; text?: unknown };
      if (typeof record.beatId !== "string" || typeof record.text !== "string") {
        throw new Error("invalid beat");
      }
      return { id: record.beatId, text: record.text };
    });
  } catch {
    return null;
  }
}

/**
 * Refuses a beat anchor whose start beat comes after its end beat.
 *
 * The order comes from the script snapshot with the anchor's revision: the
 * editor snapshot or a take snapshot with that revision. With no snapshot of
 * that revision the anchor is accepted; the resolver then reports `stale-script`.
 */
function beatOrderRefusal(document: StoryboardDocument, root: string): ApiResponse | undefined {
  const db = ProjectDb.open(root);
  try {
    const snapshots = new Map<string, { id: string; text: string }[]>();
    const editor = db.editorScript();
    if (editor !== null) {
      snapshots.set(editor.scriptRevision, snapshotBeats(editor.snapshotJson) ?? []);
    }
    for (const take of db.listTakes()) {
      if (!snapshots.has(take.scriptRevision)) {
        snapshots.set(take.scriptRevision, snapshotBeats(take.scriptJson) ?? []);
      }
    }
    const pointer = db.previewPointer();
    if (pointer !== null && !snapshots.has(pointer.scriptRevision)) {
      snapshots.set(pointer.scriptRevision, snapshotBeats(pointer.snapshotJson) ?? []);
    }
    for (const scene of document.scenes) {
      const anchor = scene.anchor;
      if (anchor.kind !== "beats") {
        continue;
      }
      const beats = snapshots.get(anchor.scriptRevision);
      if (beats === undefined) {
        continue;
      }
      const start = beats.findIndex((beat) => beat.id === anchor.startBeatId);
      const end = beats.findIndex((beat) => beat.id === anchor.endBeatId);
      if (start >= 0 && end >= 0 && start > end) {
        return {
          status: 422,
          body: {
            code: "invalid-anchor",
            error: `scene ${scene.id}: the start beat comes after the end beat`,
          },
        };
      }
    }
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * Binds unbound word anchors on an explicit save. Binding uses the active
 * recording and its latest transcript, and only when both word ids exist there.
 * A read never writes this binding back to the document.
 */
function bindWordAnchors(document: StoryboardDocument, root: string): StoryboardDocument {
  const loaded = readProjectSequence(root);
  if (!loaded.snapshot.ok || loaded.source === null) {
    return document;
  }
  const { words, transcriptVersion } = loaded.snapshot.snapshot;
  const ids = new Set(words.map((word) => word.id));
  return {
    ...document,
    scenes: document.scenes.map((scene) => {
      const anchor = scene.anchor;
      if (anchor.kind !== "words" || anchor.sourceId !== "" || anchor.transcriptVersion !== 0) {
        return scene;
      }
      if (!ids.has(anchor.startWordId) || !ids.has(anchor.endWordId)) {
        return scene;
      }
      return {
        ...scene,
        anchor: { ...anchor, sourceId: loaded.source!.id, transcriptVersion },
      };
    }),
  };
}

/**
 * Rewrites scene props with resolved cues and collects the dropped ones.
 *
 * Cues use the same frame-rounded slices as the export, never an even
 * schedule. A cue that cannot resolve is reported, not guessed.
 */
function cueProps(
  resolved: ResolvedStoryboard,
  state: SequenceState,
  words: readonly SourceWord[],
  slices: ReturnType<typeof computeSceneSlices>,
  context: AnchorContext | null,
): { document: StoryboardDocument; dropped: (DroppedPropCue & { sceneId: string })[] } {
  return resolveStoryboardPropsWithCues(resolved.document, state, words, slices, context);
}

/** The slice audio for assembly: source runs only, so no source audio ever plays over a generated run. */
export function sliceAudioItems(items: readonly TalkItem[]): SliceMediaItem[] {
  return items.map((item) => {
    if (item.kind === "generated") {
      throw new StoryboardError(
        "invalid-document",
        "a generated run needs its own step with the matched audio",
      );
    }
    return item;
  });
}

/** The matched audio of every generated item, resolved before the job. */
type MatchedAudio = {
  /** The first item whose asset is missing, or null. */
  missing: string | null;
  /** The resolved matched file of every found asset id. */
  paths: Map<string, string>;
};

/**
 * Resolves the matched-audio file of every generated item in the state.
 *
 * A missing row or file names the first item that needs it, so the export
 * refuses before the job with one sentence (spec D10). An escaping path
 * propagates, as for every other input.
 */
async function resolveMatchedAudio(
  root: string,
  state: SequenceState,
): Promise<MatchedAudio> {
  const wanted = new Map<string, string>();
  for (const item of state.items) {
    if (item.kind === "generated" && !wanted.has(item.assetId)) {
      wanted.set(item.assetId, item.id);
    }
  }
  const paths = new Map<string, string>();
  if (wanted.size === 0) {
    return { missing: null, paths };
  }
  const db = ProjectDb.open(root);
  try {
    for (const [assetId, itemId] of wanted) {
      const row = db.speechAsset(assetId);
      if (row === null) {
        return { missing: itemId, paths };
      }
      const expectedProvider = createSpeechRuntime(root).provider.id;
      const resolved = await resolveMatchedAsset(root, row, expectedProvider);
      if (resolved === null) return { missing: itemId, paths };
      paths.set(assetId, resolved);
    }
    return { missing: null, paths };
  } finally {
    db.close();
  }
}

/** One scene's D12 cover input with its resolved asset file, when it exists. */
type SceneCoverInput = CoverScene & { assetPath?: string };

/**
 * Resolves every scene's cover input and its asset file.
 *
 * A scene whose asset file is gone keeps its asset id but no path, so the
 * cover falls back to a text card with a warning (spec D12). An escaping
 * asset id propagates, as before.
 */
async function resolveSceneCovers(
  root: string,
  scenes: readonly Scene[],
  realpath: RealpathFn | undefined,
): Promise<Map<string, SceneCoverInput>> {
  const covers = new Map<string, SceneCoverInput>();
  for (const scene of scenes) {
    const cover: SceneCoverInput = {
      visual: scene.visual,
      ...(scene.disabled === undefined ? {} : { disabled: scene.disabled }),
      ...(scene.template === undefined ? {} : { template: scene.template }),
      ...(scene.props === undefined ? {} : { props: scene.props }),
      ...(scene.assetId === undefined ? {} : { assetId: scene.assetId }),
    };
    if (
      (scene.visual === "generated-image" || scene.visual === "generated-video") &&
      scene.assetId !== undefined
    ) {
      try {
        cover.assetPath = await resolveContainedFile(
          root,
          `assets/generated/${scene.assetId}`,
          realpath,
        );
      } catch (error) {
        if (!(error instanceof ProjectError && error.code === "not-found")) {
          throw error;
        }
      }
    }
    covers.set(scene.id, cover);
  }
  return covers;
}

function sliceDurationSeconds(  items: readonly {
    kind: string;
    startSeconds?: number;
    endSeconds?: number;
    durationSeconds?: number;
  }[],
): number {
  return items.reduce(
    (sum, item) =>
      sum +
      (item.kind === "video"
        ? (item.endSeconds ?? 0) - (item.startSeconds ?? 0)
        : (item.durationSeconds ?? 0)),
    0,
  );
}

export type StoryboardApiDeps = {
  fs: FileSystem;
  /** Reads the active source and one sequence revision. */
  readProject?: (root: string, at?: SequenceAt) => ProjectSequence;
  /** Reads source streams. Defaults to ffprobe; injected in tests. */
  probe?: (file: string) => Promise<MediaInfo>;
};

/** Storyboard document and preview endpoints. */
export function createStoryboardApi(overrides: Partial<StoryboardApiDeps> = {}) {
  const fs = overrides.fs ?? nodeFileSystem;
  const readProject = overrides.readProject ?? readProjectSequence;
  const probe = overrides.probe ?? ((file: string) => probeMedia(runCommand, file));

  return {
    async load(input: unknown): Promise<ApiResponse> {
      try {
        const root = requireAbsolutePath(asRecord(input).root, "root");
        return { status: 200, body: await readStoryboardSnapshot(fs, root) };
      } catch (error) {
        return failure(error);
      }
    },

    async save(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const expectedVersion = body.expectedVersion;
        if (
          typeof expectedVersion !== "string" ||
          !VERSION_PATTERN.test(expectedVersion)
        ) {
          return {
            status: 400,
            body: {
              code: "invalid-version",
              error: "expectedVersion must be a 64-character lowercase sha256",
            },
          };
        }
        const guard = await requireCurrentProject(root);
        if (guard !== null) {
          return guard;
        }

        const parsed = upgradeStoryboard(validateStoryboard(body.document));
        const order = beatOrderRefusal(parsed, root);
        if (order !== undefined) {
          return order;
        }

        const outcome = await withProjectLock(root, async () => {
          const current = await readStoryboardSnapshot(fs, root);
          if (current.version !== expectedVersion) {
            return { conflict: true as const, current };
          }
          const document = bindWordAnchors(parsed, root);
          const serialized = serializeStoryboard(document);
          const version = storyboardVersion(document);
          await writeFileAtomic(fs, projectPaths(root).storyboard, serialized);
          return { conflict: false as const, document, version };
        });

        if (outcome.conflict) {
          return {
            status: 409,
            body: {
              code: "stale-version",
              error: "storyboard changed since it was read",
              document: outcome.current.document,
              version: outcome.current.version,
            },
          };
        }
        return {
          status: 200,
          body: { document: outcome.document, version: outcome.version },
        };
      } catch (error) {
        return failure(error);
      }
    },

    async preview(input: unknown): Promise<ApiResponse> {
      try {
        const body = asRecord(input);
        const root = requireAbsolutePath(body.root, "root");
        const tier: PreviewTier = body.tier === "full" ? "full" : "fast";
        const version =
          typeof body.version === "number" && Number.isInteger(body.version) ? body.version : 1;
        const includeBrand = body.includeBrand !== false;
        const geometry = parseGeometry(body.geometry);
        let brand: BrandKit;
        try {
          brand = body.brand === undefined ? defaultPreviewBrand(root) : validateBrandKit(body.brand);
        } catch (error) {
          return { status: 400, body: { error: messageOf(error) } };
        }
        const contextValue = parseMediaContext(body.context);
        if (contextValue !== undefined && contextValue.storyboardVersion === undefined) {
          return {
            status: 422,
            body: {
              code: "storyboard-version-required",
              error: "a context must carry the storyboardVersion it read",
            },
          };
        }
        const media = readMediaContext(root, contextValue, readProject);
        if (media.refused !== undefined) {
          return media.refused;
        }
        if (!media.loaded.snapshot.ok) {
          return media.loaded.snapshot.response;
        }
        const { state, words, transcript } = media.loaded.snapshot.snapshot;
        const source = media.loaded.source;
        const timing = source === null
          ? { hasAudio: true }
          : await readSourceTiming(probe, root, source);
        const storyboard = await readStoryboardSnapshot(fs, root);
        const stale = staleStoryboardVersionIfChanged(media.context, storyboard);
        if (stale !== undefined) {
          return stale;
        }
        const context = media.anchor;
        const resolved = resolveStoryboard(storyboard.document, context);
        const unresolved = unresolvedAnchorResponse(resolved.reasons);
        if (unresolved !== undefined) {
          return unresolved;
        }
        const cache = createFileSlideCache(fs, path.join(root, "cache", "slides"));

        // Each scene plays its compiled slice, the same length the export uses,
        // so the preview timeline and the exported frame count agree. A scene
        // with no slice is dropped by the export, so it plays for zero seconds.
        const slices = computeSceneSlices({
          state,
          words,
          scenes: resolved.anchors,
          fps: geometry.fps,
          ...(timing.videoDurationSeconds === undefined
            ? {}
            : { sourceVideoDurationSeconds: timing.videoDurationSeconds }),
          ...(timing.fps === undefined ? {} : { sourceFps: timing.fps }),
        });
        const cued = cueProps(resolved, state, words, slices, context);
        const playSeconds = new Map(
          storyboard.document.scenes.map((scene) => {
            const slice = slices.find((candidate) => candidate.id === scene.id);
            return [scene.id, slice === undefined ? 0 : sliceDurationSeconds(slice.items)] as const;
          }),
        );

        const plan = await planPreview({
          storyboard: cued.document,
          anchors: anchorIndexFromTranscript(transcript),
          cache,
          tier,
          version,
          geometry,
          playSeconds,
        });

        const preview = media.context?.kind === "preview";
        const planned = plan.scenes.map((entry) => {
          const scene = storyboard.document.scenes.find((candidate) => candidate.id === entry.sceneId);
          if (scene === undefined || !preview) {
            return entry;
          }
          const visual = effectiveVisual(scene);
          if (visual === "talk" || scene.disabled === true) {
            return {
              ...entry,
              source: "placeholder" as const,
              placeholderText: cameraText(scene, media.anchor),
            };
          }
          if (scene.layer === "speaker-inset" || scene.layer === "side-by-side") {
            return { ...entry, previewLayout: "full-frame" as const };
          }
          return entry;
        });
        const output = preview
          ? planPreviewOutput({
              scenes: slices.flatMap((slice) => {
                const duration = sliceDurationSeconds(slice.items);
                return duration > 0
                  ? [{ sceneId: slice.id, startSeconds: 0, endSeconds: duration }]
                  : [];
              }),
              brand,
              includeBrand,
              preview: true,
              fps: geometry.fps,
            })
          : undefined;

        return {
          status: 200,
          body: {
            ...plan,
            scenes: planned,
            ...(output === undefined ? {} : { output }),
            droppedCues: cued.dropped,
          },
        };
      } catch (error) {
        return failure(error);
      }
    },
  };
}

export type StartStoryboardExportDeps = {
  fs: FileSystem;
  /** Reads the active source and one sequence revision. */
  readProject?: (root: string, at?: SequenceAt) => ProjectSequence;
  registry: JobRegistry;
  renderer: SlideRenderer;
  run: FfmpegRun;
  now: () => Date;
  rendererReady?: () => boolean;
  /** Removes a job's private work directory. Defaults to a recursive remove. */
  removeDirectory?: (directory: string) => Promise<void>;
  /** Resolves asset and music files to their real paths. Defaults to `fs.realpath`. */
  realpath?: RealpathFn;
  /** Reads the entry at the export destination. Defaults to `fs.lstat`. */
  lstat?: Lstat;
  /** Reads a source's streams. Defaults to ffprobe. */
  probe?: (file: string) => Promise<MediaInfo>;
  /** Reads the joined video before it replaces anything. Defaults to ffprobe. */
  probeOutput?: (file: string, signal?: AbortSignal) => Promise<RenderedVideo>;
  /** Reads a rendered step's streams before the join. Defaults to ffprobe. */
  probeStep?: (file: string) => Promise<MediaInfo>;
  /** Reads a rendered step's sound frames for the join. Defaults to ffprobe. */
  soundFrames?: JoinStepsDeps["soundFrames"];
};

/** The source timing facts every media reader uses for frame rounding (A09). */
export type SourceTiming = {
  hasAudio: boolean;
  /** The source video's own frame rate, for the last-frame rule (spec S6-13). */
  fps?: number;
  /** The video stream's own length, not the container's (spec S6-20). */
  videoDurationSeconds?: number;
};

/** The playable path of one stored source. */
export function sourceMediaPath(root: string, source: SourceRow): string {
  return source.mode === "copy" ? resolveInsideProject(root, source.path) : source.path;
}

/**
 * Reads one source's timing facts through one probe.
 *
 * All five media readers call this helper, so preview, resolve, look and export
 * split the compiled timeline at the same frame boundaries. A failed probe
 * falls back to the stored source duration and the output frame rate.
 */
export async function readSourceTiming(
  probe: (file: string) => Promise<MediaInfo>,
  root: string,
  source: SourceRow,
): Promise<SourceTiming> {
  try {
    const info = await probe(sourceMediaPath(root, source));
    const video = info.streams.find((stream) => stream.kind === "video");
    return {
      hasAudio: info.streams.some((stream) => stream.kind === "audio"),
      ...(video?.frameRate === undefined ? {} : { fps: video.frameRate }),
      videoDurationSeconds: video?.durationSeconds ?? source.durationSeconds,
    };
  } catch {
    return { hasAudio: true, videoDurationSeconds: source.durationSeconds };
  }
}

/** Scene kinds the export renders. Add a kind here only after its export branch exists. */
export const EXPORTABLE_VISUAL_KINDS: readonly VisualKind[] = [
  "talk",
  "slide",
  "generated-image",
  "generated-video",
];

/**
 * Throws when the export cannot render a scene.
 *
 * A slide renders from its template. A generated scene renders from its asset.
 */
export function assertExportable(scene: Scene): void {
  const visual = effectiveVisual(scene);
  if (!EXPORTABLE_VISUAL_KINDS.includes(visual)) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${scene.id}: ${visual} scenes cannot be exported`,
    );
  }
  if (visual === "slide" && scene.template === undefined) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${scene.id}: a slide needs a template to be exported`,
    );
  }
  if (
    (visual === "generated-image" || visual === "generated-video") &&
    scene.assetId === undefined
  ) {
    throw new StoryboardError(
      "invalid-document",
      `scene ${scene.id}: ${visual} needs an assetId to be exported`,
    );
  }
}

/**
 * Checks that the export destination does not alias an input file.
 *
 * Returns undefined when the destination is safe, or a 400 response otherwise.
 * An unexpected filesystem error fails closed with a clear message.
 */
async function checkDestination(
  inputPath: string,
  outputPath: string,
  realpath: RealpathFn | undefined,
  aliasMessage?: string,
): Promise<ApiResponse | undefined> {
  try {
    await resolveExportDestination(inputPath, outputPath, realpath, { aliasMessage });
    return undefined;
  } catch (error) {
    if (error instanceof ExportError) {
      return { status: 400, body: { error: error.message } };
    }
    return failure(error);
  }
}

export type StartStoryboardExportOptions = {
  /** The registry kind of the created job. Defaults to "export". */
  jobKind?: JobKind;
  /**
   * Keeps the requested output name for a preview context. Internal only:
   * the animatic render passes it so the cached file keeps its hashed name.
   * The public export handler never reads this from the HTTP body, so a
   * preview export cannot bypass the `preview-<8 hex>` naming rule.
   */
  keepOutputName?: boolean;
  /**
   * Receives the planned total duration (the export plan's total frames at
   * the output frame rate) before the job starts. Internal only: the
   * animatic render pins its sidecar to the plan, never to the rendered file.
   */
  onPlanned?: (durationSeconds: number) => void;
  /**
   * Runs after the publication, before the job completes. A throw fails
   * the job with its message. It replaces the check of the joined video.
   * Internal only, never read from the HTTP body:
   * the animatic render verifies the output against the plan and pins the
   * sidecar inside the job, so `done` always means file valid and pinned.
   */
  verifyRender?: (outputPath: string) => Promise<void>;
  /**
   * The path the verified render is published at, when it differs from the
   * render path. Internal only: the animatic renders into a private file and
   * renames it over the cache file, so the job result and the provenance name
   * the published file, never the private one.
   */
  publishedPath?: string;
};

/**
 * The total frames of an export plan at the output frame rate.
 *
 * Boundaries round cumulatively, exactly like the preview plan's output, so
 * the planned duration is the same value the preview reports.
 */
function planTotalFrames(plan: readonly { durationSeconds: number }[], fps: number): number {
  let frame = 0;
  let seconds = 0;
  for (const step of plan) {
    seconds += step.durationSeconds;
    frame = Math.round(seconds * fps);
  }
  return frame;
}

/**
 * Starts a storyboard export as a job.
 *
 * Slides, generated assets, and talk ranges are rendered. A storyboard with
 * an unsupported scene is rejected before the job starts, and so is one with
 * no renderable scenes.
 */
export async function startStoryboardExport(
  deps: StartStoryboardExportDeps,
  input: unknown,
  options: StartStoryboardExportOptions = {},
): Promise<ApiResponse> {
  try {
    const body = asRecord(input);
    const root = requireAbsolutePath(body.root, "root");
    const requestedOutput = requireAbsolutePath(body.outputPath, "outputPath");
    const keepOutputName = options.keepOutputName === true;
    const preset = resolvePreset(typeof body.preset === "string" ? body.preset : undefined);
    if (preset.id === "podcast-audio") {
      return { status: 400, body: { error: "storyboard export needs a video preset" } };
    }
    if (body.includeBrand !== undefined && typeof body.includeBrand !== "boolean") {
      return { status: 400, body: { error: "includeBrand must be a boolean" } };
    }
    let brand: BrandKit;
    try {
      brand = validateBrandKit(body.brand);
    } catch (error) {
      return { status: 400, body: { error: messageOf(error) } };
    }
    const geometry = parseGeometry(body.geometry);
    const mediaContext = parseMediaContext(body.context);
    if (mediaContext !== undefined && mediaContext.storyboardVersion === undefined) {
      return {
        status: 422,
        body: {
          code: "storyboard-version-required",
          error: "a context must carry the storyboardVersion it read",
        },
      };
    }
    const preview = mediaContext?.kind === "preview";
    // A preview must never write a name that a recording export could claim.
    // The animatic keeps its hashed name so a render is reusable by its inputs.
    const outputPath = withPresetExtension(
      preview && !keepOutputName ? previewOutputPath(requestedOutput, mediaContext!.sourceId) : requestedOutput,
      preset,
    );
    // Every storyboard export names the revision that the Edit view shows (spec D9a).
    const requestedSequence = requireString(body.sequenceId, "sequenceId");
    const requestedRevision = requireRevisionField(body.revision);
    const { replaceToken } = parseRequest(
      replaceTokenRequest,
      body,
      "storyboard export request",
    );
    if (
      mediaContext !== undefined &&
      (mediaContext.sequenceId !== requestedSequence ||
        mediaContext.revision !== requestedRevision)
    ) {
      return staleContext("the context names a different sequence or revision than the export");
    }

    const readProject = deps.readProject ?? readProjectSequence;
    let media: MediaContextRead;
    if (mediaContext === undefined) {
      const loaded = readProject(root, {
        sequenceId: requestedSequence,
        revision: requestedRevision,
      });
      media = {
        loaded,
        context: null,
        anchor: anchorFromLoaded(root, loaded),
      };
    } else {
      media = readMediaContext(root, mediaContext, readProject);
    }
    if (media.refused !== undefined && (preview || media.loaded.snapshot.ok)) {
      return media.refused;
    }
    const loaded = media.loaded;

    // The D3 check still runs first: a changed linked source answers 409
    // before an unknown revision answers 422.
    if (loaded.source === null) {
      return { status: 400, body: { error: "project has no media" } };
    }
    const linked = await checkLinkedSource(root, loaded.source);
    if (!linked.ok) {
      return { status: 409, body: { code: "source-changed", error: linked.message } };
    }
    const mediaPath = sourceMediaPath(root, loaded.source);
    const sourceConflict = await checkDestination(mediaPath, outputPath, deps.realpath);
    if (sourceConflict !== undefined) {
      return sourceConflict;
    }
    const documentConflict = await refuseProjectDocument(
      root,
      [requestedOutput, outputPath],
      deps.realpath,
    );
    if (documentConflict !== undefined) {
      return documentConflict;
    }
    const snapshot = loaded.snapshot;
    if (!snapshot.ok) {
      return snapshot.response;
    }
    const { state, words } = snapshot.snapshot;

    const storyboardSnapshot = await readStoryboardSnapshot(deps.fs, root);
    const stale = staleStoryboardVersionIfChanged(media.context, storyboardSnapshot);
    if (stale !== undefined) {
      return stale;
    }
    const storyboard = storyboardSnapshot.document;
    const context = media.anchor;
    const anchored = resolveStoryboard(storyboard, context);
    const unresolved = unresolvedAnchorResponse(anchored.reasons);
    if (unresolved !== undefined) {
      return unresolved;
    }
    for (const scene of anchored.document.scenes) {
      assertExportable(scene);
    }
    const otherInputs: string[] = [];
    const audioBrand =
      brand.music === undefined
        ? brand
        : {
            ...brand,
            music: {
              ...brand.music,
              assetPath: await resolveContainedFile(root, brand.music.assetPath, deps.realpath),
            },
          };
    if (audioBrand.music !== undefined) {
      otherInputs.push(audioBrand.music.assetPath);
    }

    const probe = deps.probe ?? ((file: string) => probeMedia(runCommand, file));
    // A preview's source is synthetic audio with no camera picture, so frame
    // boundaries come from the project geometry and no source probe is needed.
    const streams: SourceTiming = preview
      ? { hasAudio: true }
      : await readSourceTiming(probe, root, loaded.source);
    const hasAudio = streams.hasAudio;

    const scenes = new Map<string, StepScene>();
    const resolved: {
      sceneId: string;
      startSeconds: number;
      endSeconds: number;
      generated?: GeneratedStepMedia;
    }[] = [];
    let talkPieces = 0;
    // The requested revision compiles once; the scenes only cut that timeline.
    // Slices come back in sequence order, so the assembly follows the sequence,
    // not the document order (spec S6-12, S6-14).
    const plainSlices = computeSceneSlices({
      state,
      words,
      scenes: anchored.anchors,
      fps: geometry.fps,
      ...(streams.videoDurationSeconds === undefined
        ? {}
        : { sourceVideoDurationSeconds: streams.videoDurationSeconds }),
      ...(streams.fps === undefined ? {} : { sourceFps: streams.fps }),
    });
    const cued = cueProps(anchored, state, words, plainSlices, context);

    // A generated run plays its matched audio under its D12 cover. A missing
    // matched asset refuses before the job with one sentence (spec D10).
    const matched = await resolveMatchedAudio(root, state);
    if (matched.missing !== null) {
      return {
        status: 409,
        body: {
          code: "asset-missing",
          error: `The generated clip in ${matched.missing} is missing. Undo the punch-in.`,
        },
      };
    }

    const sceneCovers = await resolveSceneCovers(root, cued.document.scenes, deps.realpath);
    const coverWarnings: string[] = [];
    // A preview has synthetic audio and no camera picture, so a keep-picture
    // cover falls back to a text card there.
    const coverSourceDurationSeconds = preview
      ? 0
      : (streams.videoDurationSeconds ?? loaded.source.durationSeconds);
    const slices = computeSceneSlices({
      state,
      words,
      scenes: anchored.anchors,
      fps: geometry.fps,
      ...(streams.videoDurationSeconds === undefined
        ? {}
        : { sourceVideoDurationSeconds: streams.videoDurationSeconds }),
      ...(streams.fps === undefined ? {} : { sourceFps: streams.fps }),
      resolveCover: (item, sceneId) => {
        const scene = sceneId === null ? null : sceneCovers.get(sceneId) ?? null;
        const result = chooseCover({
          cover: item.cover,
          coverSourceSeconds: item.coverSourceSeconds,
          visualOffsetSeconds: item.visualOffsetSeconds,
          sourceDurationSeconds: coverSourceDurationSeconds,
          scene,
          hasSceneAsset: scene?.assetPath !== undefined,
          punchedText: item.punchedText,
        });
        if (result.warning !== null) {
          coverWarnings.push(result.warning);
        }
        return result.cover;
      },
    });
    for (const [sceneId, cover] of sceneCovers) {
      if (cover.assetPath !== undefined) {
        otherInputs.push(cover.assetPath);
        continue;
      }
      if (
        (cover.visual === "generated-image" || cover.visual === "generated-video") &&
        cover.assetId !== undefined
      ) {
        coverWarnings.push(
          `Scene ${sceneId} plays as talk because its picture ${cover.assetId} is missing.`,
        );
      }
    }
    for (const audioPath of matched.paths.values()) {
      otherInputs.push(audioPath);
    }

    const sceneAssetById = new Map<string, string>();
    for (const cover of sceneCovers.values()) {
      if (cover.assetId !== undefined && cover.assetPath !== undefined) {
        sceneAssetById.set(cover.assetId, cover.assetPath);
      }
    }

    /** Records one generated run as its own step with the matched audio. */
    let generatedPieces = 0;
    const addGeneratedStep = (item: Extract<TalkItem, { kind: "generated" }>): void => {
      generatedPieces += 1;
      const sceneId = `${RESERVED_SCENE_ID_PREFIX}generated-${generatedPieces}`;
      const audioPath = matched.paths.get(item.assetId);
      if (audioPath === undefined) {
        throw new ExportError(
          "output-failed",
          `The generated clip in ${item.itemId} is missing. Undo the punch-in.`,
        );
      }
      const media: GeneratedStepMedia = {
        cover: item.cover,
        matchedAudioPath: audioPath,
        inSeconds: item.inSeconds,
        visualOffsetSeconds: item.visualOffsetSeconds,
        coverDurationSeconds: item.coverDurationSeconds,
      };
      if (item.cover.kind === "source-video") {
        media.sourcePath = mediaPath;
        media.sourceDurationSeconds = coverSourceDurationSeconds;
        if (streams.fps !== undefined) {
          media.sourceFps = streams.fps;
        }
      } else if (item.cover.kind === "asset") {
        const coverPath = sceneAssetById.get(item.cover.assetId);
        if (coverPath === undefined) {
          throw new ExportError(
            "output-failed",
            `The scene picture ${item.cover.assetId} is missing.`,
          );
        }
        media.coverAssetPath = coverPath;
      }
      scenes.set(sceneId, { generated: media });
      resolved.push({ sceneId, startSeconds: 0, endSeconds: item.durationSeconds, generated: media });
    };

    let splitPieces = 0;
    const splitSceneId = (): string => {
      splitPieces += 1;
      return `${RESERVED_SCENE_ID_PREFIX}piece-${splitPieces}`;
    };

    for (const slice of slices) {
      const scene = cued.document.scenes.find((candidate) => candidate.id === slice.id);
      if (scene === undefined || slice.items.length === 0) {
        continue;
      }
      // A scene whose picture file is gone plays as talk; the generated cover
      // already fell back to a text card with a warning (spec D12).
      const missingPicture =
        (scene.visual === "generated-image" || scene.visual === "generated-video") &&
        sceneCovers.get(scene.id)?.assetPath === undefined;
      const visual = missingPicture ? "talk" : effectiveVisual(scene);

      // In a preview there is no camera picture. Talk and disabled scenes show
      // a camera card, and every scene fills the frame over the synthetic audio.
      if (preview) {
        for (const run of splitSliceRuns(slice.items)) {
          if (run.kind === "generated") {
            addGeneratedStep(run.item);
            continue;
          }
          const runMedia = {
            input: mediaPath,
            items: sliceAudioItems(run.items),
            hasAudio,
            hasVideo: false,
          };
          const sceneId = slice.items.length === 1 ? scene.id : splitSceneId();
          if (visual === "talk") {
            scenes.set(sceneId, {
              template: "title",
              // The cued scene carries a resolved word anchor; the beat text comes from the saved one.
              props: {
                title: cameraText(
                  storyboard.scenes.find((candidate) => candidate.id === scene.id) ?? scene,
                  context,
                ),
              },
              layout: "full-frame",
              sliceMedia: runMedia,
            });
          } else if (
            (visual === "generated-image" || visual === "generated-video") &&
            scene.assetId !== undefined
          ) {
            const assetPath = sceneCovers.get(scene.id)?.assetPath;
            if (assetPath === undefined) {
              throw new ExportError(
                "output-failed",
                `The scene picture ${scene.assetId} is missing.`,
              );
            }
            scenes.set(sceneId, {
              assetPath,
              assetKind: visual === "generated-video" ? "video" : "image",
              layout: "full-frame",
              sliceMedia: runMedia,
            });
          } else {
            scenes.set(sceneId, {
              template: scene.template,
              props: scene.props ?? {},
              layout: "full-frame",
              sliceMedia: runMedia,
            });
          }
          resolved.push({
            sceneId,
            startSeconds: 0,
            endSeconds: sliceDurationSeconds(run.items),
          });
        }
        continue;
      }

      // A talk scene is the source video itself: cut the slice's ranges and
      // let the assembly concatenate them with the rendered slides.
      if (visual === "talk") {
        for (const run of splitSliceRuns(slice.items)) {
          if (run.kind === "generated") {
            addGeneratedStep(run.item);
            continue;
          }
          run.items.forEach((item) => {
            talkPieces += 1;
            const sceneId =
              slice.items.length === 1
                ? scene.id
                : `${RESERVED_SCENE_ID_PREFIX}talk-piece-${talkPieces}`;
            if (item.kind === "silence") {
              scenes.set(sceneId, { silence: true });
              resolved.push({
                sceneId,
                startSeconds: 0,
                endSeconds: item.durationSeconds,
              });
              return;
            }
            if (item.kind === "generated") {
              throw new ExportError("output-failed", "a generated run needs its own step");
            }
            scenes.set(sceneId, {
              videoRange: {
                input: mediaPath,
                startSeconds: item.startSeconds,
                durationSeconds: item.endSeconds - item.startSeconds,
              },
            });
            resolved.push({
              sceneId,
              startSeconds: item.startSeconds,
              endSeconds: item.endSeconds,
            });
          });
        }
        continue;
      }

      // A slide or generated scene shows its visual for the run's duration
      // over the run's audio, so no speech plays twice (spec S6-14). A
      // generated run becomes its own step with the matched audio (spec D10).
      if (visual === "slide" && scene.template !== undefined) {
        for (const run of splitSliceRuns(slice.items)) {
          if (run.kind === "generated") {
            addGeneratedStep(run.item);
            continue;
          }
          const sceneId = slice.items.length === 1 ? scene.id : splitSceneId();
          scenes.set(sceneId, {
            template: scene.template,
            // Items that name a cue word or beat token reveal on that word (`cueSeconds`).
            props: scene.props ?? {},
            layout: scene.layer,
            sliceMedia: { input: mediaPath, items: sliceAudioItems(run.items), hasAudio },
          });
          resolved.push({
            sceneId,
            startSeconds: 0,
            endSeconds: sliceDurationSeconds(run.items),
          });
        }
        continue;
      }

      if (
        (visual === "generated-image" || visual === "generated-video") &&
        scene.assetId !== undefined
      ) {
        const assetPath = sceneCovers.get(scene.id)?.assetPath;
        if (assetPath === undefined) {
          throw new ExportError(
            "output-failed",
            `The scene picture ${scene.assetId} is missing.`,
          );
        }
        for (const run of splitSliceRuns(slice.items)) {
          if (run.kind === "generated") {
            addGeneratedStep(run.item);
            continue;
          }
          const sceneId = slice.items.length === 1 ? scene.id : splitSceneId();
          scenes.set(sceneId, {
            assetPath,
            assetKind: visual === "generated-video" ? "video" : "image",
            layout: scene.layer,
            sliceMedia: { input: mediaPath, items: sliceAudioItems(run.items), hasAudio },
          });
          resolved.push({
            sceneId,
            startSeconds: 0,
            endSeconds: sliceDurationSeconds(run.items),
          });
        }
      }
    }

    if (resolved.length === 0) {
      return { status: 400, body: { error: "storyboard has no renderable scenes" } };
    }

    for (const inputPath of otherInputs) {
      const conflict = await checkDestination(
        inputPath,
        outputPath,
        deps.realpath,
        "outputPath must not be an input file of this storyboard",
      );
      if (conflict !== undefined) {
        return conflict;
      }
    }

    const plan = planAssembly({
      scenes: resolved,
      brand,
      includeBrand: body.includeBrand !== false,
      preview,
    });
    options.onPlanned?.(planTotalFrames(plan, geometry.fps) / geometry.fps);
    const needsRenderer = plan.some((step) => {
      if (step.kind === "brand" || step.kind === "preview-card") {
        return true;
      }
      // A generated step with a source-video or asset cover plays its files
      // directly; a slide or text-card cover renders frames first.
      if (step.kind === "generated") {
        return step.media.cover.kind === "slide" || step.media.cover.kind === "text-card";
      }
      const scene = scenes.get(step.sceneId);
      return scene?.silence !== true && scene?.videoRange === undefined;
    });
    const rendererReady =
      deps.rendererReady ??
      (() => rendererDependenciesInstalled(resolveRendererPath(), existsSync));

    if (needsRenderer && !rendererReady()) {
      return {
        status: 503,
        body: {
          error: RENDERER_MISSING_MESSAGE,
        },
      };
    }

    const cache = createFileSlideCache(deps.fs, path.join(root, "cache", "slides"));

    // The consent check is the last check before the job. The animatic renders
    // into its own private cache file, so it needs no consent.
    let checkReplacement: (() => Promise<void>) | undefined;
    if (!keepOutputName) {
      const destinations = [requestedOutput, outputPath];
      // The export also renames over the provenance file of the written path.
      const written = [...destinations, provenancePathFor(outputPath)];
      const recordings =
        (await refuseRecordingFolder(root, destinations, deps.realpath)) ??
        (await refuseRecordingFile(root, written, deps.realpath));
      if (recordings !== undefined) {
        return recordings;
      }
      const consent = await requireReplaceConsent(outputPath, replaceToken, deps.lstat);
      if (!consent.ok) {
        return consent.response;
      }
      checkReplacement = publishCheck(root, written, consent.check, deps.realpath);
    }

    const job = await deps.registry.create(options.jobKind ?? "export");
    const signal = deps.registry.signalOf(job.id);
    const workDirectory = path.join(root, "cache", "assembly", job.id);
    let workDirectoryReady = false;
    const removeDirectory =
      deps.removeDirectory ??
      ((directory: string) => rm(directory, { recursive: true, force: true }));

    const renderStep = createStepRenderer({
      renderer: deps.renderer,
      cache,
      run: deps.run,
      workDirectory,
      ensureDirectory: (directory) => ensureCheckedDirectory(root, directory),
      ensureFile: (file) => ensureCheckedFile(root, file),
      geometry,
      speaker: { input: mediaPath, hasAudio },
      audio: audioFromBrand(audioBrand),
      scenes,
      codecs: preset.codecs,
      signal,
    });

    // The animatic has its own check of the render (`animatic-off-plan`).
    const verifies = options.verifyRender === undefined;
    let reportJob: (fraction: number, message?: string) => void = () => undefined;

    void runStoryboardExport({
      registry: deps.registry,
      jobId: job.id,
      plan,
      outputPath,
      checkDestination: checkReplacement,
      sequenceId: state.sequenceId,
      revision: snapshot.snapshot.revision,
      rename: (from, to) => deps.fs.rename(from, to),
      unlink: (path) => deps.fs.unlink(path),
      assemble: async (steps, target, report, signal) => {
        reportJob = report;
        await ensureCheckedDirectory(root, workDirectory);
        workDirectoryReady = true;
        const renderWithProgress: typeof renderStep = async (step, index) => {
          if (signal.aborted) {
            throw new ExportError("cancelled", "export cancelled");
          }

          report(renderFraction(index, steps.length), `Rendering step ${index + 1} of ${steps.length}`);
          const file = await renderStep(step, index);
          report(renderFraction(index + 1, steps.length), `Rendered step ${index + 1} of ${steps.length}`);
          return file;
        };

        let warnings: string[] = [];
        const result = await assembleStoryboard(
          {
            renderStep: renderWithProgress,
            concat: async (files, out) => {
              if (signal.aborted) {
                throw new ExportError("cancelled", "export cancelled");
              }

              // The join copies the streams, so every step must carry the same
              // audio format; a mismatch would play noise to the end.
              const probeStep = deps.probeStep ?? ((file: string) => probeMedia(runCommand, file));
              const formats = await Promise.all(
                files.map(async (file) => {
                  const audio = (await probeStep(file)).streams.find(
                    (stream) => stream.kind === "audio",
                  );
                  return {
                    codec: audio?.codec ?? null,
                    sampleRate: audio?.sampleRate ?? null,
                    channels: audio?.channels ?? null,
                  };
                }),
              );
              // A step from the source has no sound stream when the source
              // sound starts after the step ends. The join writes its silence.
              const fromSource = (index: number) => steps[index]?.kind === "scene";
              const mismatch = describeStepAudioMismatch(formats, fromSource);
              if (mismatch !== null) {
                throw new ExportError("output-failed", mismatch);
              }

              warnings = await lostSoundWarnings(
                steps,
                scenes,
                formats.map((format) => format.codec === null),
              );
              const joined = await joinSteps(
                {
                  run: deps.run,
                  writeFile: (file, content) => writeFileAtomic(deps.fs, file, content),
                  soundFrames: deps.soundFrames ?? readSoundFrames,
                },
                {
                  steps: files.map((file, index) => ({
                    file,
                    durationSeconds:
                      plannedFrames(steps[index]!.durationSeconds, geometry.fps) / geometry.fps,
                    silent: formats[index]!.codec === null && fromSource(index),
                  })),
                  listPath: path.join(workDirectory, "concat.txt"),
                  outputPath: out,
                  codecs: preset.codecs,
                  signal,
                  onSound: reportJoin(report),
                },
              );
              warnings = [...warnings, ...joined.warnings];
            },
          },
          steps,
          target,
        );

        // The files do not have their names yet, so the job says no "complete".
        if (!verifies) report(1, "Saving the export");
        return { files: result.files, warnings };
      },
      ...(verifies
        ? {
            verifyPartial: async (partialPath: string) => {
              reportJob(0.95, "Checking the export");
              const probeOutput = deps.probeOutput ?? probeRenderedVideo;
              const rendered = await probeOutput(partialPath, signal);
              // Each step renders its own whole frames, and the join copies them.
              const frames = plan.reduce(
                (total, step) => total + plannedFrames(step.durationSeconds, geometry.fps),
                0,
              );
              const warning = checkRenderedVideo(rendered, frames, geometry.fps);
              reportJob(1, "Saving the export");
              return warning;
            },
          }
        : {}),
      writeProvenance: async (out, sidecarPartial) => {
        // The type names each field: the next export replaces only these.
        const manifest: ProvenanceManifest = {
          ...buildProvenanceManifest({
            createdAt: deps.now().toISOString(),
            outputPath: options.publishedPath ?? out,
            brandKit: brand,
            scenes: [...scenes.entries()].map(([sceneId, scene]) => ({
              sceneId,
              template: scene.template,
            })),
            ...(preview && loaded.pointer != null
              ? {
                  preview: {
                    label: PREVIEW_CARD_LABEL,
                    sourceId: loaded.pointer.sourceId,
                    scriptRevision: loaded.pointer.scriptRevision,
                    pointerIdentity: loaded.pointer.previewIdentity,
                    storyboardVersion: mediaContext!.storyboardVersion,
                  },
                }
              : {}),
          }),
          droppedCues: cued.dropped,
        };
        if (coverWarnings.length > 0) manifest.coverWarnings = [...new Set(coverWarnings)];
        await deps.fs.writeFileDurable(sidecarPartial, serializeProvenance(manifest));
      },
      ...(options.verifyRender === undefined ? {} : { verifyRender: options.verifyRender }),
      ...(options.publishedPath === undefined ? {} : { publishedPath: options.publishedPath }),
    }).finally(async () => {
      if (!workDirectoryReady) {
        return;
      }
      try {
        await checkCheckedDirectory(root, workDirectory);
      } catch {
        return;
      }
      await removeDirectory(workDirectory).catch(() => undefined);
    });

    return { status: 202, body: job };
  } catch (error) {
    return failure(error);
  }
}

/** The directory inside a project that holds rendered animatics. */
const ANIMATIC_DIR = "animatic";

/** The fixed export preset of an animatic render. */
export const ANIMATIC_PRESET_ID = "web-h264";

/** The renderer pipeline version. Bump when the renderer changes. */
export const ANIMATIC_RENDERER_VERSION = "2";

/** The cache file of one animatic render, named by the hash of its inputs. */
export function animaticFileFor(root: string, animaticId: string): string {
  return path.join(root, "cache", ANIMATIC_DIR, `${animaticId}.mp4`);
}

/**
 * The private file one animatic job renders into. The media route serves only
 * `<sha256>.mp4`, so a private file is never played; it becomes the cache file
 * only after it matches the plan.
 */
function privateAnimaticFile(root: string, animaticId: string): string {
  return path.join(root, "cache", ANIMATIC_DIR, `${animaticId}.${randomUUID()}.render.mp4`);
}

/** The running animatic job of each project and cache key. */
const animaticJobs = new Map<string, string>();

/**
 * The start of each project and cache key that has not answered yet. A
 * request reserves its key here before its first await, so simultaneous first
 * requests share one start and one job.
 */
const animaticStarts = new Map<string, Promise<ApiResponse>>();

/** The job still rendering this cache key, if any. */
function runningAnimaticJob(registry: JobRegistry, key: string): string | undefined {
  const jobId = animaticJobs.get(key);
  if (jobId === undefined) return undefined;
  const status = registry.get(jobId)?.status;
  if (status === "queued" || status === "running") return jobId;
  animaticJobs.delete(key);
  return undefined;
}

/** The sidecar next to a cached animatic: the inputs key and expected duration. */
export function animaticSidecarFor(root: string, animaticId: string): string {
  return path.join(root, "cache", ANIMATIC_DIR, `${animaticId}.json`);
}

/** The exact inputs one animatic render reads. A repeat render is a cache hit. */
export type AnimaticInputs = {
  previewIdentity: string;
  brand: BrandKit;
  /**
   * The sha256 of the music bed bytes, or null without music. The finding
   * chose content hashing over size/mtime because a bed can change without
   * touching its path. The path alone can hide changed bytes.
   */
  musicSha256: string | null;
  includeBrand: boolean;
  geometry: PreviewGeometry;
  storyboardVersion: string;
  /** The preview sequence and its revision: an edit to the sequence renders anew. */
  sequenceId: string;
  revision: number;
  /** The fixed export preset of an animatic render. */
  preset: typeof ANIMATIC_PRESET_ID;
  /** The renderer pipeline version. */
  renderer: string;
};

/**
 * Hashes the exact inputs one animatic render reads, so the same plan, brand
 * (with its music bytes), geometry, preset and renderer reuse one cached
 * file and any change renders a new one.
 */
export function animaticIdFor(input: AnimaticInputs): string {
  return createHash("sha256").update(`animatic-v2\n${canonicalJson(input)}`).digest("hex");
}

/**
 * Answers whether the cached animatic is fresh enough to reuse.
 *
 * Reuse needs all three: the mp4 passes the canonical cache check, the
 * sidecar passes the same check and names this exact inputs key with a
 * valid duration, and ffprobe reads that duration within one frame. Anything
 * else renders again.
 */
async function isAnimaticFresh(input: {
  fs: FileSystem;
  root: string;
  animaticId: string;
  fps: number;
  probe: (file: string) => Promise<MediaInfo>;
  realpath?: RealpathFn;
}): Promise<boolean> {
  try {
    const resolved = await resolveAnimaticFile(input.root, input.animaticId, {
      ...(input.realpath === undefined ? {} : { realpath: input.realpath }),
    });
    const sidecar = await readAnimaticSidecar(input.root, input.animaticId, {
      ...(input.realpath === undefined ? {} : { realpath: input.realpath }),
      fs: input.fs,
    });
    const probed = await input.probe(resolved.path);
    if (probed.durationSeconds === null || !Number.isFinite(probed.durationSeconds)) return false;
    return Math.abs(probed.durationSeconds - sidecar.durationSeconds) <= 1 / input.fps;
  } catch {
    return false;
  }
}

/**
 * Renders the synthetic-voice preview through the export pipeline into the
 * project cache and plays it back from there.
 *
 * The animatic reads the same preview context, brand, includeBrand flag and
 * geometry as the export, so its frames are the export's frames. A repeat
 * request for unchanged inputs answers ready without starting a job; any
 * failure is the export pipeline's failure, reported the same way.
 */
export async function startAnimaticRender(
  deps: StartStoryboardExportDeps,
  input: unknown,
): Promise<ApiResponse> {
  try {
    const body = asRecord(input);
    const root = requireAbsolutePath(body.root, "root");
    const mediaContext = parseMediaContext(body.context);
    if (mediaContext === undefined || mediaContext.kind !== "preview") {
      return {
        status: 422,
        body: {
          code: "animatic-preview-required",
          error: "the animatic renders the synthetic-voice preview only",
        },
      };
    }
    if (mediaContext.storyboardVersion === undefined) {
      return {
        status: 422,
        body: {
          code: "storyboard-version-required",
          error: "a context must carry the storyboardVersion it read",
        },
      };
    }
    let brand: BrandKit;
    try {
      brand = body.brand === undefined ? defaultPreviewBrand(root) : validateBrandKit(body.brand);
    } catch (error) {
      return { status: 400, body: { error: messageOf(error) } };
    }
    if (body.includeBrand !== undefined && typeof body.includeBrand !== "boolean") {
      return { status: 400, body: { error: "includeBrand must be a boolean" } };
    }
    const includeBrand = body.includeBrand !== false;
    const geometry = parseGeometry(body.geometry);
    const media = readMediaContext(
      root,
      mediaContext,
      deps.readProject ?? readProjectSequence,
    );
    if (media.refused !== undefined) {
      return media.refused;
    }
    if (!media.loaded.snapshot.ok) {
      return media.loaded.snapshot.response;
    }
    const pointer = media.loaded.pointer;
    if (pointer == null) {
      return noPreview(root);
    }
    const storyboard = await readStoryboardSnapshot(deps.fs, root);
    const stale = staleStoryboardVersionIfChanged(media.context, storyboard);
    if (stale !== undefined) {
      return stale;
    }
    // The music bed can change without touching its path, so the cache key
    // binds the bed's content hash, not its path.
    let musicSha256: string | null = null;
    if (brand.music !== undefined) {
      const musicPath = await resolveContainedFile(root, brand.music.assetPath, deps.realpath);
      musicSha256 = createHash("sha256").update(await readFileBytes(musicPath)).digest("hex");
    }
    const animaticId = animaticIdFor({
      previewIdentity: pointer.previewIdentity,
      brand,
      musicSha256,
      includeBrand,
      geometry,
      storyboardVersion: mediaContext.storyboardVersion,
      sequenceId: mediaContext.sequenceId,
      revision: mediaContext.revision,
      preset: ANIMATIC_PRESET_ID,
      renderer: ANIMATIC_RENDERER_VERSION,
    });
    const outPath = animaticFileFor(root, animaticId);
    const jobKey = `${path.resolve(root)}\0${animaticId}`;
    // Reserve the key before the first await: a simultaneous request for the
    // same inputs joins this start instead of rendering a second time.
    const pending = animaticStarts.get(jobKey);
    if (pending !== undefined) {
      return await pending;
    }
    const start = (async (): Promise<ApiResponse> => {
      try {
            const realpathOpts = {
              ...(deps.realpath === undefined ? {} : { realpath: deps.realpath }),
            };
            const probe = deps.probe ?? ((file: string) => probeMedia(runCommand, file));
            if (
              await isAnimaticFresh({
                fs: deps.fs,
                root,
                animaticId,
                fps: geometry.fps,
                probe,
                ...realpathOpts,
              })
            ) {
              return { status: 200, body: { ready: true as const, animaticId } };
            }
            // The concat writes a partial sibling next to the destination, so the
            // cache directory must exist before the job starts. Missing components
            // are created one level at a time; a symlinked cache refuses before
            // anything is created outside the project.
            try {
              await ensureAnimaticCacheDir(root, realpathOpts);
            } catch (error) {
              if (error instanceof ProjectError) {
                return {
                  status: 409,
                  body: {
                    code: "animatic-cache-invalid",
                    error: "the animatic cache is not a directory inside the project",
                  },
                };
              }
              return failure(error);
            }
            // Identical inputs share one job: a second request joins the running
            // render instead of writing the same cache file at the same time.
            const running = runningAnimaticJob(deps.registry, jobKey);
            if (running !== undefined) {
              return { status: 202, body: { jobId: running, animaticId } };
            }
            // Each job renders into its own private file; only a render that matches
            // the plan is renamed over the cache file, so a failed job never removes
            // or replaces another job's valid output.
            const renderPath = privateAnimaticFile(root, animaticId);
            let plannedDurationSeconds = 0;
            const started = await startStoryboardExport(
              deps,
              {
                root,
                outputPath: renderPath,
                // The animatic is a fixed web-h264 preview render, whatever the
                // export preset is; the frames are what the preview and export share.
                // keepOutputName is internal: the cached file keeps its hashed name.
                preset: ANIMATIC_PRESET_ID,
                includeBrand,
                brand,
                geometry,
                context: body.context,
                sequenceId: mediaContext.sequenceId,
                revision: mediaContext.revision,
              },
              {
                jobKind: "animatic",
                keepOutputName: true,
                publishedPath: outPath,
                onPlanned: (durationSeconds) => {
                  plannedDurationSeconds = durationSeconds;
                },
                verifyRender: async (outputPath) => {
                  // Inside the job, before it completes: the render must match the
                  // plan within one frame, or the job ends failed and the off-plan
                  // file is removed, never served or reused.
                  const removeOutput = async (): Promise<void> => {
                    await deps.fs.unlink(outputPath).catch(() => undefined);
                    await deps.fs.unlink(provenancePathFor(outputPath)).catch(() => undefined);
                  };
                  let probed: MediaInfo;
                  try {
                    probed = await probe(outputPath);
                  } catch {
                    await removeOutput();
                    throw new Error("animatic-off-plan: the rendered animatic could not be probed.");
                  }
                  const reachable =
                    probed.durationSeconds !== null &&
                    Number.isFinite(probed.durationSeconds) &&
                    Math.abs(probed.durationSeconds - plannedDurationSeconds) <= 1 / geometry.fps;
                  if (!reachable) {
                    await removeOutput();
                    throw new Error(
                      `animatic-off-plan: the render is ${probed.durationSeconds} s, the plan is ${plannedDurationSeconds} s.`,
                    );
                  }
                  // Publish: the verified private render replaces the cache file,
                  // then the sidecar pins it.
                  await deps.fs.rename(outputPath, outPath);
                  await deps.fs
                    .rename(provenancePathFor(outputPath), provenancePathFor(outPath))
                    .catch(() => undefined);
                  await writeAnimaticSidecar(root, animaticId, plannedDurationSeconds, {
                    ...realpathOpts,
                    fs: deps.fs,
                  });
                },
              },
            );
            if (started.status !== 202) {
              return started;
            }
            const startedJob = started.body as { id?: unknown };
            if (typeof startedJob.id !== "string") {
              throw new Error("the animatic job did not start");
            }
            animaticJobs.set(jobKey, startedJob.id);
            // Done now means the file matched the plan and the sidecar is pinned:
            // the verification ran inside the job, before it completed.
            return { status: 202, body: { jobId: startedJob.id, animaticId } };
      } catch (error) {
        return failure(error);
      }
    })();
    animaticStarts.set(jobKey, start);
    try {
      return await start;
    } finally {
      animaticStarts.delete(jobKey);
    }
  } catch (error) {
    return failure(error);
  }
}
