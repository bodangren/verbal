import type { BrandKit } from "./brand";
import { PREVIEW_CARD_LABEL, PREVIEW_CARD_SECONDS } from "./preview";
import type { FfmpegRun } from "./render-step";
import { heldSamples, preciseSeconds } from "./time";
import { findSoundGaps, type SoundFrame, type SoundGap } from "./sound-gaps";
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

/** One file of the join and the true length of its picture: planned frames / fps. */
export type ConcatEntry = {
  file: string;
  durationSeconds: number;
  /** The file has no sound stream: the source holds no sound in this range. */
  silent?: boolean;
};

/**
 * Concat-demuxer list; single quotes are escaped per its parser.
 *
 * A `duration` line starts the next file where this picture ends. A file
 * without a length gets no line: the demuxer then takes the container length,
 * which the audio padding of a step can make longer than its picture.
 */
export function buildConcatListContent(entries: readonly (string | ConcatEntry)[]): string {
  const lines = entries.flatMap((entry) => {
    const file = typeof entry === "string" ? entry : entry.file;
    // The list has one row per line, and its parser has no escape for a break.
    if (/[\r\n]/.test(file)) {
      throw new AssemblyError(
        "invalid-plan",
        "The project folder has a line break in its name. Rename the folder, then export again.",
      );
    }
    const quoted = `file '${file.replace(/'/g, "'\\''")}'`;
    return typeof entry === "string"
      ? [quoted]
      : [quoted, `duration ${preciseSeconds(entry.durationSeconds)}`];
  });
  return `${lines.join("\n")}\n`;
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
export function describeStepAudioMismatch(
  formats: readonly StepAudioFormat[],
  maySkip: (index: number) => boolean = () => false,
): string | null {
  const sounding = formats.filter((format, index) => format.codec !== null || !maySkip(index));
  const codec = sounding[0]?.codec ?? null;
  for (const [index, format] of formats.entries()) {
    if (format.codec === null && maySkip(index)) continue;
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

/**
 * The most holes that one step fills. The filter text of 2,000 holes stays well
 * under the 131,071 bytes that Linux takes in one argument.
 */
const MAX_FILLED_HOLES = 2_000;

/**
 * The samples of silence before sample `N`, for FFmpeg: a balanced tree of
 * tests, so that the text stays short and each frame needs few tests.
 */
function silenceBeforeSample(gaps: readonly SoundGap[]): string {
  const sums = [0];
  for (const gap of gaps) sums.push(sums.at(-1)! + gap.samples);
  // `low` to `high` is the number of holes that sample N can have passed.
  const node = (low: number, high: number): string => {
    if (low === high) return String(sums[low]);
    const middle = (low + high + 1) >> 1;
    return `if(lt(N\\,${gaps[middle - 1]!.at})\\,${node(low, middle - 1)}\\,${node(middle, high)})`;
  };
  return node(0, gaps.length);
}

/**
 * Puts the samples of a step where its sound belongs, counted from the start of
 * the picture: one after the other from the time of the first, with silence in
 * each hole. It does not follow each packet time, which would add or remove
 * samples inside continuous sound (see `findSoundGaps`). It runs in the sound
 * call only: beside a picture chain, this filter can stop FFmpeg for ever on a
 * source with a hole.
 */
function soundFromPictureStart(gaps: readonly SoundGap[]): string {
  const holes = gaps.length === 0 ? "" : `+${silenceBeforeSample(gaps)}`;
  return `asetpts=STARTPTS+(N${holes})/SR/TB,aresample=48000:async=1:min_hard_comp=0.001:first_pts=0`;
}

/**
 * Builds the argv that decodes the sound of one step to exactly `samples`
 * samples. The decoder drops the encoder priming; the trim drops the padding
 * of the last codec frame.
 *
 * A step holds its sound only up to `pictureSamples`, the last whole sample
 * inside its picture. When the join needs one sample more, the last sample
 * repeats: the codec padding after it would make a click.
 */
export function buildStepAudioArgs(
  stepPath: string,
  outputPath: string,
  samples: number,
  pictureSamples: number = samples,
  gaps: readonly SoundGap[] = [],
): string[] {
  const exact = `apad=whole_len=${samples},atrim=end_sample=${samples}`;
  const cut =
    samples > pictureSamples
      ? `asplit[all][copy];[all]atrim=end_sample=${pictureSamples}[head];` +
        `[copy]atrim=start_sample=${pictureSamples - 1}:end_sample=${pictureSamples},asetpts=PTS-STARTPTS[last];` +
        `[head][last]concat=n=2:v=0:a=1,${exact}`
      : exact;
  return [
    "-y",
    "-i",
    stepPath,
    "-vn",
    "-map",
    "0:a:0",
    "-af",
    `${soundFromPictureStart(gaps)},${cut}`,
    ...pcmOutput(outputPath),
  ];
}

/** The argv that writes `samples` samples of silence for a step without sound. */
export function buildSilentStepAudioArgs(outputPath: string, samples: number): string[] {
  return [
    "-y",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo",
    "-af",
    `atrim=end_sample=${samples}`,
    ...pcmOutput(outputPath),
  ];
}

function pcmOutput(outputPath: string): string[] {
  return [
    "-c:a",
    "pcm_s16le",
    "-ar",
    String(STEP_AUDIO_FORMAT.sampleRate),
    "-ac",
    String(STEP_AUDIO_FORMAT.channels),
    outputPath,
  ];
}

/** The one continuous sound of a join: a list of PCM files and its encoder. */
export type ConcatAudio = { listPath: string; codec?: string; args?: string[] };

/**
 * Concatenates identical-codec segment files without re-encoding.
 *
 * With `audio`, only the picture is copied: the sound comes from the PCM list
 * and is encoded once, so no step leaves priming or padding at a join.
 */
export function buildConcatArgs(
  listPath: string,
  outputPath: string,
  audio?: ConcatAudio,
): string[] {
  const list = ["-f", "concat", "-safe", "0", "-i"];
  return [
    "-y",
    ...list,
    listPath,
    ...(audio === undefined
      ? ["-c", "copy"]
      : [
          ...list,
          audio.listPath,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0",
          "-c:v",
          "copy",
          // Both lists start at zero. Without `-copyts`, FFmpeg starts the MP4
          // picture 1,024 AAC samples after its sound. With it, WebM moves its
          // Opus sound by 7 ms, so only AAC takes it.
          ...((audio.codec ?? "aac") === "aac" ? ["-copyts"] : []),
          // A step of one or two frames has a smaller B-frame delay than its
          // neighbours, so a decode time can step back. Keep it rising; the
          // presentation times stay as they are.
          "-bsf:v",
          // Without `pts=PTS`, the filter gives each frame its decode time.
          "setts=pts=PTS:dts=max(DTS\\,PREV_OUTDTS+1)",
          // The samples give the time, so a rounded list time cannot step back.
          "-af",
          "asetpts=N/SR/TB",
          "-c:a",
          audio.codec ?? "aac",
          ...(audio.args ?? ["-b:a", "192k"]),
          "-ac",
          String(STEP_AUDIO_FORMAT.channels),
          "-ar",
          String(STEP_AUDIO_FORMAT.sampleRate),
        ]),
    "-progress",
    "pipe:1",
    "-nostats",
    outputPath,
  ];
}

export type JoinStepsRequest = {
  /** The step files in order, each with its picture length. */
  steps: readonly ConcatEntry[];
  /** Where the picture list goes. The sound list goes beside it. */
  listPath: string;
  outputPath: string;
  codecs?: { audioCodec?: string; audioArgs?: string[] };
  signal?: AbortSignal;
  /**
   * Called before the sound of each step is prepared, with the steps done, and
   * once more with `done === count` before the final join.
   */
  onSound?: (done: number, count: number) => void;
};

export type JoinStepsDeps = {
  run: FfmpegRun;
  writeFile: (path: string, content: string) => Promise<unknown>;
  /** The decoded sound frames of a step file, which show the holes in its sound. */
  soundFrames: (path: string) => Promise<readonly SoundFrame[]>;
};

/** The largest holes of a step that are filled, and those that stay closed. */
function largestHoles(gaps: readonly SoundGap[]): { filled: SoundGap[]; closed: SoundGap[] } {
  const bySize = [...gaps].sort((a, b) => b.samples - a.samples || a.at - b.at);
  return {
    filled: bySize.slice(0, MAX_FILLED_HOLES).sort((a, b) => a.at - b.at),
    closed: bySize.slice(MAX_FILLED_HOLES),
  };
}

/** The warning of a step with more holes than one step fills. */
function closedHolesWarning(step: number, closed: readonly SoundGap[]): string {
  const samples = closed.reduce((sum, gap) => sum + gap.samples, 0);
  const milliseconds = Math.round((samples * 1000) / STEP_AUDIO_FORMAT.sampleRate);
  return (
    `Step ${step}: ${closed.length} holes in its sound stay closed, ${milliseconds} ms in total. ` +
    `One step fills its ${MAX_FILLED_HOLES} largest holes, so some sound plays early.`
  );
}

/**
 * Joins the step files: the picture by stream copy, the sound in one pass.
 *
 * Each step's sound is first cut to the samples of its own picture. The cut
 * points come from the running total, so rounding never adds up.
 */
export async function joinSteps(
  deps: JoinStepsDeps,
  request: JoinStepsRequest,
): Promise<{ warnings: string[] }> {
  const soundFiles: string[] = [];
  const warnings: string[] = [];
  let seconds = 0;
  let written = 0;
  const count = request.steps.length;
  for (const [index, step] of request.steps.entries()) {
    seconds += step.durationSeconds;
    const end = Math.round(seconds * STEP_AUDIO_FORMAT.sampleRate);
    const soundFile = `${step.file}.wav`;
    request.onSound?.(index, count);
    const { filled, closed } = largestHoles(
      step.silent === true ? [] : findSoundGaps(await deps.soundFrames(step.file)),
    );
    if (closed.length > 0) warnings.push(closedHolesWarning(index + 1, closed));
    await deps.run(
      "ffmpeg",
      step.silent === true
        ? buildSilentStepAudioArgs(soundFile, end - written)
        : buildStepAudioArgs(step.file, soundFile, end - written, heldSamples(step.durationSeconds), filled),
      { signal: request.signal },
    );
    written = end;
    soundFiles.push(soundFile);
  }

  const soundListPath = `${request.listPath}.audio`;
  await deps.writeFile(request.listPath, buildConcatListContent(request.steps));
  await deps.writeFile(soundListPath, buildConcatListContent(soundFiles));
  request.onSound?.(count, count);
  await deps.run(
    "ffmpeg",
    buildConcatArgs(request.listPath, request.outputPath, {
      listPath: soundListPath,
      ...(request.codecs?.audioCodec === undefined ? {} : { codec: request.codecs.audioCodec }),
      ...(request.codecs?.audioArgs === undefined ? {} : { args: request.codecs.audioArgs }),
    }),
    { signal: request.signal },
  );
  return { warnings };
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
