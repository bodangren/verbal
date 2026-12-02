import type { BrandKit } from "./brand";
import { PREVIEW_CARD_LABEL, PREVIEW_CARD_SECONDS } from "./preview";
import type { GeneratedStepMedia } from "./types";

export type AssemblyStep =
  | { kind: "preview-card"; durationSeconds: number; text: string }
  | { kind: "scene"; sceneId: string; durationSeconds: number; startSeconds?: number }
  | {
      kind: "brand";
      role: "title" | "outro";
      durationSeconds: number;
      text: string;
      subtitle?: string;
    }
  | {
      kind: "generated";
      /** Stable id for the work file; scene ids stay unique per plan. */
      stepId: string;
      durationSeconds: number;
      media: GeneratedStepMedia;
    };

export type AssemblyErrorCode = "empty-plan" | "invalid-plan";

/** Error raised when an assembly plan cannot be built or executed. */
export class AssemblyError extends Error {
  readonly code: AssemblyErrorCode;

  constructor(code: AssemblyErrorCode, message: string) {
    super(message);
    this.name = "AssemblyError";
    this.code = code;
  }
}

export type AssemblySceneInput = {
  sceneId: string;
  startSeconds: number;
  endSeconds: number;
  /** A generated replacement run: renders its matched audio under its cover. */
  generated?: GeneratedStepMedia;
};

export type PlanAssemblyInput = {
  scenes: readonly AssemblySceneInput[];
  brand: BrandKit;
  titleDurationSeconds?: number;
  outroDurationSeconds?: number;
  /** Set false to preview scenes without the brand bookends. */
  includeBrand?: boolean;
  /** Puts the synthetic-voice PREVIEW card first, outside the sequence timeline. */
  preview?: boolean;
};

/** Joins the non-empty parts of a contact card. */
function formatContact(contact: BrandKit["contact"]): string | undefined {
  const parts = [contact.name, contact.handle, contact.url].filter(
    (part): part is string => part !== undefined && part.trim() !== "",
  );
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * Orders the pieces of the final video: optional PREVIEW card, title, scenes, outro.
 *
 * Brand text travels with the steps, so a renderer never has to look the
 * brand kit up again. The contact card rides on the outro. Empty cards are
 * skipped. Each scene step carries its source start, so composites seek the
 * speaker to the anchored time instead of playing it from zero.
 */
export function planAssembly(input: PlanAssemblyInput): AssemblyStep[] {
  const steps: AssemblyStep[] = [];

  if (input.preview === true) {
    steps.push({
      kind: "preview-card",
      durationSeconds: PREVIEW_CARD_SECONDS,
      text: PREVIEW_CARD_LABEL,
    });
  }

  if (input.includeBrand !== false && input.brand.title.text.trim() !== "") {
    steps.push({
      kind: "brand",
      role: "title",
      durationSeconds: input.titleDurationSeconds ?? 3,
      text: input.brand.title.text,
      ...(input.brand.title.subtitle === undefined
        ? {}
        : { subtitle: input.brand.title.subtitle }),
    });
  }

  for (const scene of input.scenes) {
    const duration = scene.endSeconds - scene.startSeconds;
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new AssemblyError(
        "invalid-plan",
        `scene ${scene.sceneId} has a non-positive duration`,
      );
    }
    if (scene.generated !== undefined) {
      steps.push({
        kind: "generated",
        stepId: scene.sceneId,
        durationSeconds: duration,
        media: scene.generated,
      });
      continue;
    }
    steps.push({
      kind: "scene",
      sceneId: scene.sceneId,
      durationSeconds: duration,
      startSeconds: scene.startSeconds,
    });
  }

  if (input.includeBrand !== false) {
    const contactLine = formatContact(input.brand.contact);
    const outroText =
      input.brand.outro.text.trim() === "" ? undefined : input.brand.outro.text;
    // Without outro text, the contact line becomes the card text. The subtitle
    // keeps only the outro subtitle, so the contact is not shown twice.
    const text = outroText ?? contactLine ?? "";
    const contactIsText = outroText === undefined && contactLine !== undefined;
    const subtitleParts = [
      input.brand.outro.subtitle,
      contactIsText ? undefined : contactLine,
    ].filter((part): part is string => part !== undefined && part.trim() !== "");

    if (text.trim() !== "" || subtitleParts.length > 0) {
      steps.push({
        kind: "brand",
        role: "outro",
        durationSeconds: input.outroDurationSeconds ?? 3,
        text,
        ...(subtitleParts.length === 0 ? {} : { subtitle: subtitleParts.join(" · ") }),
      });
    }
  }

  return steps;
}

/** Concat-demuxer list; single quotes are escaped per its parser. */
export function buildConcatListContent(files: readonly string[]): string {
  return `${files.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n")}\n`;
}

/** The audio every rendered step writes: 48 kHz stereo, in the preset's one codec. */
export const STEP_AUDIO_FORMAT = { sampleRate: 48_000, channels: 2 } as const;

export type StepAudioFormat = {
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
};

/**
 * Returns a sentence that names the first step whose audio differs from the
 * step format, or null when every step matches. Every step must carry the
 * first step's codec (AAC for MP4, Opus for WebM) at 48 kHz stereo. The
 * stream-copy join plays noise after a step with another channel count, so the
 * export must stop instead.
 */
export function describeStepAudioMismatch(formats: readonly StepAudioFormat[]): string | null {
  const codec = formats[0]?.codec ?? null;
  for (const [index, format] of formats.entries()) {
    if (
      format.codec === null ||
      format.codec !== codec ||
      format.sampleRate !== STEP_AUDIO_FORMAT.sampleRate ||
      format.channels !== STEP_AUDIO_FORMAT.channels
    ) {
      const found = `${format.codec ?? "no audio"}, ${format.sampleRate ?? "?"} Hz, ${format.channels ?? "?"} channels`;
      return `Step ${index + 1} has audio as ${found}, not ${codec ?? "one codec"}, 48000 Hz, 2 channels. Export again; if it fails again, report this step.`;
    }
  }
  return null;
}

/** Concatenates identical-codec segment files without re-encoding. */
export function buildConcatArgs(listPath: string, outputPath: string): string[] {
  return [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-c",
    "copy",
    "-progress",
    "pipe:1",
    "-nostats",
    outputPath,
  ];
}

export type AssemblyDeps = {
  /** Renders one step to a segment file and returns its path. */
  renderStep: (step: AssemblyStep, index: number) => Promise<string>;
  concat: (files: readonly string[], outputPath: string) => Promise<void>;
};

export type AssemblyResult = {
  files: string[];
  outputPath: string;
};

/**
 * Executes an assembly plan.
 *
 * Steps are rendered in order, then concatenated. Nothing is concatenated if
 * a step fails, so a partial sequence never looks like a finished video.
 */
export async function assembleStoryboard(
  deps: AssemblyDeps,
  plan: readonly AssemblyStep[],
  outputPath: string,
): Promise<AssemblyResult> {
  if (plan.length === 0) {
    throw new AssemblyError("empty-plan", "assembly needs at least one step");
  }

  const files: string[] = [];

  for (const [index, step] of plan.entries()) {
    files.push(await deps.renderStep(step, index));
  }

  await deps.concat(files, outputPath);

  return { files, outputPath };
}
