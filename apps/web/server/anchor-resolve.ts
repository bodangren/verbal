import { ProjectError } from "@verbal/core";
import { ProjectDb, type PreviewPointerRow } from "@verbal/core/project-db";
import {
  project,
  type ProjectedWord,
  type SequenceState,
  type SourceWord,
} from "@verbal/sequence";
import type { BeatAnchor, BeatCue, SceneAnchor, StoryboardDocument, WordAnchor } from "@verbal/storyboard";
import {
  alignScriptTokens,
  keptExtent,
  rangesFingerprint,
  tokenize,
  type Beat,
  type ScriptTokenMap,
  type ScriptTokenStep,
  type TakeWord,
} from "@verbal/takes";
import type { PropCueContext } from "./prop-cues";
import { buildTakePlan, type TakePlanAt } from "./review-cards";

/** Every reason a scene, word anchor or cue can fail to resolve. */
export type AnchorUnresolvedReason =
  | "stale-script"
  | "token-missing"
  | "end-token-missing"
  | "beat-skipped"
  | "words-removed"
  | "ambiguous-attempt"
  | "replaced-words"
  | "invalid-anchor"
  | "unbound-words"
  | "stale-words"
  | "recording-words"
  | "stale-cue"
  | "no-script-context";

export type AnchorResolution =
  | {
      ok: true;
      startSeconds: number;
      endSeconds: number;
      startWordId: string;
      endWordId: string;
    }
  | { ok: false; reason: AnchorUnresolvedReason };

export type BeatPlayback = {
  /** One-based attempt that plays now; null only when the beat has no attempt. */
  attempt: number | null;
  /** Token map aligned to the words of the attempt that plays now. */
  tokenMap: ScriptTokenMap;
  /** Set when this beat cannot resolve against one attempt. */
  issue?: "beat-skipped" | "ambiguous-attempt";
};

/** The recording state an anchor resolves against. Never written back to the document. */
export type AnchorContext = {
  kind: "recording" | "preview";
  sourceId: string;
  scriptRevision: string;
  language: string;
  transcriptVersion: number;
  beats: readonly Pick<Beat, "id" | "text">[];
  state: SequenceState;
  projection: readonly ProjectedWord[];
  playback: ReadonlyMap<string, BeatPlayback>;
  /** `<wordId>@<itemId>` keys of words replaced by a punch-in whose generated item remains. */
  replacedWordKeys?: ReadonlySet<string>;
  /** True when the context was built without a take; beat anchors then have no script. */
  wordScopeOnly?: boolean;
};

const invalid: AnchorResolution = { ok: false, reason: "invalid-anchor" };

function wordInfo(context: AnchorContext, wordId: string) {
  const entries = context.projection.filter((entry) => entry.wordId === wordId);
  return {
    exists: entries.length > 0,
    kept: entries.some((entry) => entry.state === "kept"),
    keys: entries.map((entry) => entry.key),
    start: entries[0]?.start,
    end: entries[0]?.end,
  };
}

function lastTokenIndex(context: AnchorContext, beatId: string): number {
  const beat = context.beats.find((candidate) => candidate.id === beatId);
  return beat === undefined ? -1 : tokenize(beat.text, context.language).length - 1;
}

/**
 * Finds a matched step at `index`, then the nearest matched step inside the
 * same beat in `direction`. An unmatched token never borrows a word from
 * another beat.
 */
function resolveStep(
  context: AnchorContext,
  beatId: string,
  index: number,
  direction: "forward" | "backward",
): ScriptTokenStep | undefined {
  const map = context.playback.get(beatId)?.tokenMap ?? [];
  const usable = (step: ScriptTokenStep) => step.matched && step.takeWordIds.length > 0;
  const exact = map.find((step) => step.tokenIndex === index && usable(step));
  if (exact !== undefined) {
    return exact;
  }
  const later = map
    .filter((step) => step.tokenIndex > index && usable(step))
    .sort((left, right) => left.tokenIndex - right.tokenIndex);
  const earlier = map
    .filter((step) => step.tokenIndex < index && usable(step))
    .sort((left, right) => right.tokenIndex - left.tokenIndex);
  return direction === "forward" ? later[0] : earlier[0];
}

function replaced(context: AnchorContext, wordIds: readonly string[]): boolean {
  if (context.replacedWordKeys === undefined || context.replacedWordKeys.size === 0) {
    return false;
  }
  return wordIds.some((wordId) =>
    wordInfo(context, wordId).keys.some((key) => context.replacedWordKeys!.has(key)),
  );
}

/** Resolves a script beat anchor against one recording context. */
export function resolveBeatAnchor(
  anchor: BeatAnchor,
  context: AnchorContext | null,
): AnchorResolution {
  if (context === null || context.wordScopeOnly === true) {
    return { ok: false, reason: "no-script-context" };
  }
  if (
    anchor.startBeatId === anchor.endBeatId &&
    anchor.startTokenIndex !== undefined &&
    anchor.endTokenIndex !== undefined &&
    anchor.startTokenIndex > anchor.endTokenIndex
  ) {
    return invalid;
  }
  if (anchor.scriptRevision !== context.scriptRevision) {
    return { ok: false, reason: "stale-script" };
  }

  const startBeat = context.beats.findIndex((beat) => beat.id === anchor.startBeatId);
  const endBeat = context.beats.findIndex((beat) => beat.id === anchor.endBeatId);
  if (startBeat < 0 || endBeat < 0 || startBeat > endBeat) {
    return invalid;
  }

  const issues = [
    context.playback.get(anchor.startBeatId)?.issue,
    context.playback.get(anchor.endBeatId)?.issue,
  ];
  if (issues.includes("beat-skipped")) {
    return { ok: false, reason: "beat-skipped" };
  }
  if (issues.includes("ambiguous-attempt")) {
    return { ok: false, reason: "ambiguous-attempt" };
  }

  const startIndex = anchor.startTokenIndex ?? 0;
  const endIndex = anchor.endTokenIndex ?? lastTokenIndex(context, anchor.endBeatId);
  const sameBeat = anchor.startBeatId === anchor.endBeatId;
  if (sameBeat && startIndex > endIndex) {
    return invalid;
  }

  const startStep = resolveStep(context, anchor.startBeatId, startIndex, "forward");
  if (startStep === undefined) {
    return { ok: false, reason: "token-missing" };
  }
  const endStep = resolveStep(context, anchor.endBeatId, endIndex, "backward");
  if (endStep === undefined) {
    return { ok: false, reason: "end-token-missing" };
  }
  if (sameBeat && startStep.tokenIndex > endStep.tokenIndex) {
    return invalid;
  }

  const startWordId = startStep.takeWordIds[0]!;
  const endWordId = endStep.takeWordIds[endStep.takeWordIds.length - 1]!;
  const stepWords = [...startStep.takeWordIds, ...endStep.takeWordIds];
  if (replaced(context, stepWords)) {
    return { ok: false, reason: "replaced-words" };
  }

  const start = wordInfo(context, startWordId);
  const end = wordInfo(context, endWordId);
  if (!start.kept && !end.kept) {
    return { ok: false, reason: "words-removed" };
  }

  return {
    ok: true,
    startSeconds: startStep.startSeconds ?? start.start ?? 0,
    endSeconds: endStep.endSeconds ?? end.end ?? 0,
    startWordId,
    endWordId,
  };
}

/**
 * Resolves a word anchor without rewriting the document. A schema 1 anchor
 * binds in memory only when both word ids exist in the context version.
 */
export function resolveWordAnchor(
  anchor: WordAnchor,
  context: AnchorContext | null,
): AnchorResolution {
  if (context === null) {
    // Without a drafted take there is no scope to bind against. Keep the
    // legacy placement by word id, exactly as a read and a preview do today.
    return {
      ok: true,
      startSeconds: 0,
      endSeconds: 0,
      startWordId: anchor.startWordId,
      endWordId: anchor.endWordId,
    };
  }
  if (context.kind === "preview") {
    return { ok: false, reason: "recording-words" };
  }
  const bound = anchor.sourceId !== "" || anchor.transcriptVersion !== 0;
  if (
    bound &&
    (anchor.sourceId !== context.sourceId || anchor.transcriptVersion !== context.transcriptVersion)
  ) {
    return { ok: false, reason: "stale-words" };
  }

  if (replaced(context, [anchor.startWordId, anchor.endWordId])) {
    return { ok: false, reason: "replaced-words" };
  }
  const start = wordInfo(context, anchor.startWordId);
  const end = wordInfo(context, anchor.endWordId);
  if (!start.exists || !end.exists) {
    return { ok: false, reason: "unbound-words" };
  }
  // A schema 1 anchor has no stored scope: D7 binds it in memory by word id
  // existence. A later cut must not invalidate that legacy placement. A bound
  // schema 2 anchor names its source and version, so it honours the kept state.
  if (bound && !start.kept && !end.kept) {
    return { ok: false, reason: "words-removed" };
  }
  return {
    ok: true,
    startSeconds: start.start ?? 0,
    endSeconds: end.end ?? 0,
    startWordId: anchor.startWordId,
    endWordId: anchor.endWordId,
  };
}

/** Resolves either anchor kind through the one context. */
export function resolveSceneAnchor(
  anchor: SceneAnchor,
  context: AnchorContext | null,
): AnchorResolution {
  return anchor.kind === "beats"
    ? resolveBeatAnchor(anchor, context)
    : resolveWordAnchor(anchor, context);
}

export type CueResolution =
  | { ok: true; wordId: string }
  | { ok: false; reason: AnchorUnresolvedReason };

/** Resolves one script-token cue against a revision and its per-beat token maps. */
export function cueWordOf(
  cue: BeatCue,
  scriptRevision: string,
  tokenMaps: ReadonlyMap<string, ScriptTokenMap>,
  beatIssues?: ReadonlyMap<string, "beat-skipped" | "ambiguous-attempt">,
): CueResolution {
  if (cue.cueScriptRevision !== scriptRevision) {
    return { ok: false, reason: "stale-cue" };
  }
  const issue = beatIssues?.get(cue.cueBeatId);
  if (issue !== undefined) {
    return { ok: false, reason: issue };
  }
  const map = tokenMaps.get(cue.cueBeatId);
  const index = cue.cueTokenIndex ?? 0;
  const usable = (step: ScriptTokenStep) => step.matched && step.takeWordIds.length > 0;
  const step =
    map?.find((candidate) => candidate.tokenIndex === index && usable(candidate)) ??
    map?.find((candidate) => candidate.tokenIndex > index && usable(candidate));
  if (step === undefined) {
    return { ok: false, reason: "token-missing" };
  }
  // A generated word has no take-token identity, so a cue cannot name one yet.
  return { ok: true, wordId: step.takeWordIds[0]! };
}

/** Resolves one script-token cue through the recording context. */
export function resolveCueWordId(cue: BeatCue, context: AnchorContext | null): CueResolution {
  if (context === null) {
    return { ok: false, reason: "stale-cue" };
  }
  const maps = new Map<string, ScriptTokenMap>();
  const issues = new Map<string, "beat-skipped" | "ambiguous-attempt">();
  for (const [beatId, playback] of context.playback) {
    maps.set(beatId, playback.tokenMap);
    if (playback.issue !== undefined) {
      issues.set(beatId, playback.issue);
    }
  }
  return cueWordOf(cue, context.scriptRevision, maps, issues);
}

/** Per-scene reasons for the scenes that cannot resolve. Resolved scenes are absent. */
export function unresolvedSceneReasons(
  document: { scenes: readonly { id: string; anchor: SceneAnchor }[] },
  context: AnchorContext | null,
): Map<string, AnchorUnresolvedReason> {
  const reasons = new Map<string, AnchorUnresolvedReason>();
  for (const scene of document.scenes) {
    const resolution = resolveSceneAnchor(scene.anchor, context);
    if (!resolution.ok) {
      reasons.set(scene.id, resolution.reason);
    }
  }
  return reasons;
}

function alignBeat(
  beat: Pick<Beat, "id" | "text"> | undefined,
  words: readonly TakeWord[],
  language: string,
): ScriptTokenMap {
  if (beat === undefined) {
    return [];
  }
  return alignScriptTokens([beat], words, { language })[0] ?? [];
}

/**
 * Builds the recording context for the requested media snapshot.
 *
 * Beat anchors need the drafted take that owns the source. Word anchors do not:
 * they resolve against the requested sequence revision and transcript version
 * even when no take owns the source. The take plan reuses `review-cards.ts`, so
 * a historical revision selects the attempt that played at that revision.
 */
export function buildRecordingContext(
  root: string,
  sourceId: string,
  at: TakePlanAt & { scriptRevision?: string } = {},
): AnchorContext | null {
  const db = ProjectDb.open(root);
  try {
    const take = db
      .listTakes()
      .find((candidate) => candidate.sourceId === sourceId && candidate.draftStep === "drafted");
    if (take !== undefined) {
      const planned = buildTakePlan(db, take, at);
      if (planned.kind === "ok") {
        const { bundle } = planned;
        const playback = new Map<string, BeatPlayback>();

        for (const decision of bundle.plan.beats) {
          const beat = bundle.beats[decision.beatIndex];
          const usable = bundle.plan.attempts.filter(
            (attempt) => attempt.beatId === decision.beatId && attempt.usable,
          );
          if (decision.attempt === null || usable.length === 0) {
            playback.set(decision.beatId, { attempt: null, tokenMap: [], issue: "beat-skipped" });
            continue;
          }

          const keeping = usable.filter((attempt) => {
            const extent = keptExtent(attempt);
            return extent !== null && rangesFingerprint([extent], bundle.state) !== "none";
          });
          if (keeping.length > 1) {
            playback.set(decision.beatId, {
              attempt: decision.attempt.attempt,
              tokenMap: alignBeat(beat, decision.attempt.words, bundle.language),
              issue: "ambiguous-attempt",
            });
            continue;
          }
          const playing = keeping[0] ?? decision.attempt;
          playback.set(decision.beatId, {
            attempt: playing.attempt,
            tokenMap: alignBeat(beat, playing.words, bundle.language),
          });
        }

        return {
          kind: "recording",
          sourceId,
          scriptRevision: take.scriptRevision,
          language: bundle.language,
          transcriptVersion: bundle.transcriptVersion,
          beats: bundle.beats,
          state: bundle.state,
          projection: project(bundle.state, bundle.words),
          playback,
        };
      }
    }
    return wordOnlyContext(db, sourceId, at);
  } finally {
    db.close();
  }
}

/** A recording scope for word anchors when no drafted take owns the source. */
function wordOnlyContext(
  db: ProjectDb,
  sourceId: string,
  at: TakePlanAt & { scriptRevision?: string },
): AnchorContext | null {
  const sequenceId = at.sequenceId ?? db.sequenceIdForSource(sourceId);
  if (sequenceId === null) {
    return null;
  }
  const revision = at.revision ?? db.sequenceHistory(sourceId)?.revision ?? 0;
  const state = db.stateAt(sequenceId, revision);
  if (state === null) {
    return null;
  }
  const version = at.transcriptVersion ?? db.latestTranscript(sourceId)?.version;
  if (version === undefined) {
    return null;
  }
  const transcript = db.transcriptVersion(sourceId, version);
  if (transcript === null) {
    return null;
  }
  const language = transcript.language === "th" || transcript.language === "en"
    ? transcript.language
    : "en";
  return {
    kind: "recording",
    sourceId,
    scriptRevision: at.scriptRevision ?? db.editorScript()?.scriptRevision ?? "",
    language,
    transcriptVersion: version,
    beats: [],
    wordScopeOnly: true,
    state,
    projection: project(state, transcript.words),
    playback: new Map(),
  };
}

/**
 * Builds the anchor context of a published preview.
 *
 * The preview has no take and no attempts: its transcript is the synthetic
 * speech itself. Beats come from the pointer's immutable snapshot, so a later
 * editor save cannot move an anchor. One alignment pass over the whole script
 * maps beat tokens to transcript word ids (spec D6, D8).
 */
export function buildPreviewContext(
  pointer: PreviewPointerRow,
  sourceId: string,
  state: SequenceState,
  words: readonly SourceWord[],
  language: string,
): AnchorContext {
  let parsed: unknown;
  try {
    parsed = JSON.parse(pointer.snapshotJson);
  } catch {
    throw new ProjectError("invalid-document", "the preview snapshot is not valid JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new ProjectError("invalid-document", "the preview snapshot must be a beat list");
  }
  const beats = parsed.map((entry) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as { beatId?: unknown }).beatId !== "string" ||
      typeof (entry as { text?: unknown }).text !== "string"
    ) {
      throw new ProjectError("invalid-document", "the preview snapshot has an invalid beat");
    }
    const beat = entry as { beatId: string; text: string };
    return { id: beat.beatId, text: beat.text };
  });
  const maps = alignScriptTokens(beats, words, { language });
  const playback = new Map<string, BeatPlayback>();
  beats.forEach((beat, index) => {
    playback.set(beat.id, { attempt: 1, tokenMap: maps[index] ?? [] });
  });
  return {
    kind: "preview",
    sourceId,
    scriptRevision: pointer.scriptRevision,
    language,
    transcriptVersion: pointer.transcriptVersion,
    beats,
    state,
    projection: project(state, words),
    playback,
  };
}

/** The token maps and word starts a beat cue needs, from the one context. */
export function cueContextOf(context: AnchorContext | null): PropCueContext | undefined {
  if (context === null) {
    return undefined;
  }
  return {
    scriptRevision: context.scriptRevision,
    tokenMaps: new Map(
      [...context.playback].map(([beatId, playback]) => [beatId, playback.tokenMap]),
    ),
    beatIssues: new Map(
      [...context.playback]
        .filter((entry): entry is [string, BeatPlayback & { issue: NonNullable<BeatPlayback["issue"]> }] =>
          entry[1].issue !== undefined,
        )
        .map(([beatId, playback]) => [beatId, playback.issue]),
    ),
    wordStarts: new Map(
      context.projection
        .filter((entry) => entry.state === "kept")
        .map((entry) => [entry.wordId, entry.start]),
    ),
  };
}

/** One storyboard after every scene has been resolved in memory. */
export type ResolvedStoryboard = {
  /** The document with beat anchors replaced by the word ids they resolved to. */
  document: StoryboardDocument;
  /** Placement anchors for `computeSceneSlices`; unresolved scenes are absent. */
  anchors: { id: string; startWordId: string; endWordId: string }[];
  resolutions: Map<string, AnchorResolution>;
  reasons: Map<string, AnchorUnresolvedReason>;
};

/**
 * Resolves every scene once. Reads and saves still use the stored document;
 * only media readers use the resolved copy. A scene that cannot resolve is
 * left out of the placement anchors and named with its reason.
 */
export function resolveStoryboard(
  document: StoryboardDocument,
  context: AnchorContext | null,
): ResolvedStoryboard {
  const resolutions = new Map<string, AnchorResolution>();
  const anchors: ResolvedStoryboard["anchors"] = [];

  const scenes = document.scenes.map((scene) => {
    const resolution = resolveSceneAnchor(scene.anchor, context);
    resolutions.set(scene.id, resolution);
    if (!resolution.ok) {
      return scene;
    }
    anchors.push({
      id: scene.id,
      startWordId: resolution.startWordId,
      endWordId: resolution.endWordId,
    });
    if (scene.anchor.kind !== "beats" || context === null) {
      return scene;
    }
    return {
      ...scene,
      anchor: {
        kind: "words" as const,
        sourceId: context.sourceId,
        transcriptVersion: context.transcriptVersion,
        startWordId: resolution.startWordId,
        endWordId: resolution.endWordId,
      },
    };
  });

  return {
    document: { ...document, scenes },
    anchors,
    resolutions,
    reasons: unresolvedSceneReasons(document, context),
  };
}
