import { createHash } from "node:crypto";
import {
  DEFAULT_SPEECH_MODEL,
  resolveSpeechRequest,
  type SpeechLanguage,
  type SpeechRequest,
  type SpeechSettings,
} from "@verbal/ai";
import { canonicalJson } from "@verbal/storyboard/hash";
import { countWords, splitBeats } from "@verbal/takes";

export type PreviewPlanErrorCode =
  | "empty-script"
  | "empty-text"
  | "limit-words"
  | "limit-sentences"
  | "invalid-request";

export class PreviewPlanError extends Error {
  readonly code: PreviewPlanErrorCode;
  readonly status: number;

  constructor(code: PreviewPlanErrorCode, message: string, status: number) {
    super(message);
    this.name = "PreviewPlanError";
    this.code = code;
    this.status = status;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type ResolvedRequest = ReturnType<typeof resolveSpeechRequest>;

/** The single request-key rule. The provider id is part of the key. */
export function previewRequestKeyFor(
  providerId: "minimax" | "fake",
  resolved: ResolvedRequest,
): string {
  const settings = resolved.settings;
  return sha256(
    `speech-v1\n${canonicalJson([
      providerId,
      settings.model,
      resolved.voiceId,
      resolved.language,
      resolved.text,
      settings.speed,
      settings.volume,
      settings.pitch,
      settings.emotion ?? null,
    ])}`,
  );
}

/** Resolves a browser request and returns its request key. */
export function previewRequestKey(
  providerId: "minimax" | "fake",
  request: SpeechRequest,
  defaultModel: string = DEFAULT_SPEECH_MODEL,
): string {
  return previewRequestKeyFor(providerId, resolveSpeechRequest(request, defaultModel));
}

export type PreviewPlanBeat = {
  beatId: string;
  text: string;
  characters: number;
  words: number;
};

export type PreviewPlanPart = {
  requestKey: string;
  text: string;
  settingsJson: string;
  characters: number;
  words: number;
  firstOrdinal: number;
};

export type PreviewPlanBeatRow = {
  ordinal: number;
  beatId: string;
  requestKey: string;
};

export type PreviewPlan = {
  beats: PreviewPlanBeat[];
  parts: PreviewPlanPart[];
  beatRows: PreviewPlanBeatRow[];
};

export type PlanPreviewBeatsInput = {
  beats: readonly { beatId: string; text: string; settings?: Partial<SpeechSettings> }[];
  language: SpeechLanguage;
  voiceId: string;
  providerId: "minimax" | "fake";
  settings: Partial<SpeechSettings>;
  defaultModel?: string;
};

/**
 * Turns one script snapshot into ordered beats, distinct priced parts and the
 * ordered beat-to-part map. A repeated beat reuses the first part.
 */
export function planPreviewBeats(input: PlanPreviewBeatsInput): PreviewPlan {
  if (input.beats.length === 0) {
    throw new PreviewPlanError("empty-script", "The script has no beats to speak.", 422);
  }
  const defaultModel = input.defaultModel ?? DEFAULT_SPEECH_MODEL;
  const beats: PreviewPlanBeat[] = [];
  const parts: PreviewPlanPart[] = [];
  const beatRows: PreviewPlanBeatRow[] = [];
  const byKey = new Map<string, PreviewPlanPart>();

  input.beats.forEach((beat, ordinal) => {
    if (beat.settings !== undefined) {
      for (const key of Object.keys(beat.settings)) {
        if (key !== "speed" && key !== "emotion") {
          throw new PreviewPlanError(
            "invalid-request",
            "A beat may override only speed and emotion.",
            422,
          );
        }
      }
    }
    if (beat.text.trim() === "") {
      throw new PreviewPlanError("empty-text", `Beat ${beat.beatId} has no text to speak.`, 422);
    }
    let resolved: ResolvedRequest;
    try {
      resolved = resolveSpeechRequest(
        {
          text: beat.text,
          voiceId: input.voiceId,
          language: input.language,
          settings: { ...input.settings, ...(beat.settings ?? {}) },
        },
        defaultModel,
      );
    } catch (error) {
      if (error instanceof Error) {
        throw new PreviewPlanError("invalid-request", error.message, 422);
      }
      throw error;
    }
    const words = countWords(resolved.text, input.language);
    if (words > 25) {
      throw new PreviewPlanError(
        "limit-words",
        `Beat ${beat.beatId} has more than 25 words.`,
        422,
      );
    }
    if (splitBeats(resolved.text, input.language).length > 1) {
      throw new PreviewPlanError(
        "limit-sentences",
        `Beat ${beat.beatId} holds one sentence only.`,
        422,
      );
    }

    const characters = Array.from(resolved.text).length;
    beats.push({ beatId: beat.beatId, text: resolved.text, characters, words });
    const requestKey = previewRequestKeyFor(input.providerId, resolved);
    let part = byKey.get(requestKey);
    if (part === undefined) {
      part = {
        requestKey,
        text: resolved.text,
        settingsJson: canonicalJson(resolved.settings),
        characters,
        words,
        firstOrdinal: ordinal,
      };
      byKey.set(requestKey, part);
      parts.push(part);
    }
    beatRows.push({ ordinal, beatId: beat.beatId, requestKey });
  });

  return { beats, parts, beatRows };
}
