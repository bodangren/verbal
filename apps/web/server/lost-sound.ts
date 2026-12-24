/**
 * A step file without a sound stream is right only when its cut of the source
 * holds no sound. The join writes silence for such a step, so a step that lost
 * its stream would go silent without a sign. This module gives the sign.
 */
import type { AssemblyStep, StepScene } from "@verbal/compose";
import { runCommand, type CommandRunner } from "@verbal/media";

/** Matroska and WebM keep packet times in whole milliseconds. */
const TIME_ROUNDING = 0.001;

type Range = { start: number; end: number };

/** The parts of a source file whose sound one step plays. */
function sourceCut(scene: StepScene | undefined): { input: string; ranges: Range[] } | null {
  if (scene?.videoRange !== undefined) {
    const { input, startSeconds, durationSeconds } = scene.videoRange;
    return { input, ranges: [{ start: startSeconds, end: startSeconds + durationSeconds }] };
  }
  if (scene?.sliceMedia !== undefined) {
    const ranges = scene.sliceMedia.items.flatMap((item) =>
      item.kind === "video" ? [{ start: item.startSeconds, end: item.endSeconds }] : [],
    );
    return ranges.length === 0 ? null : { input: scene.sliceMedia.input, ranges };
  }
  return null;
}

/** Whether a sound packet of `input` falls inside one of the ranges. */
async function holdsSound(run: CommandRunner, input: string, ranges: readonly Range[]): Promise<boolean> {
  const sound = ["-v", "error", "-select_streams", "a:0", "-of", "csv=p=0"];
  // A range counts from the start of the file; packet times do not.
  const head = await run("ffprobe", [...sound, "-show_entries", "format=start_time", input]);
  const origin = Number.parseFloat(head.stdout) || 0;
  const wanted = ranges.map(({ start, end }) => ({ start: origin + start, end: origin + end }));
  const { stdout } = await run("ffprobe", [
    ...sound,
    "-read_intervals",
    wanted.map(({ start, end }) => `${start.toFixed(6)}%${end.toFixed(6)}`).join(","),
    "-show_entries",
    "packet=pts_time,duration_time",
    input,
  ]);
  return stdout.split("\n").some((line) => {
    const [time, duration] = line.split(",").map((value) => Number.parseFloat(value));
    const last = time! + (Number.isFinite(duration) ? duration! : 0);
    return wanted.some(
      ({ start, end }) => time! < end - TIME_ROUNDING && last > start + TIME_ROUNDING,
    );
  });
}

/**
 * One warning for each step that has no sound stream although its source cut
 * has sound, or could not be checked. `soundless` follows the order of `steps`.
 */
export async function lostSoundWarnings(
  steps: readonly AssemblyStep[],
  scenes: ReadonlyMap<string, StepScene>,
  soundless: readonly boolean[],
  run: CommandRunner = runCommand,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const [index, step] of steps.entries()) {
    if (soundless[index] !== true || step.kind !== "scene") continue;
    const cut = sourceCut(scenes.get(step.sceneId));
    if (cut === null) continue;
    const held = await holdsSound(run, cut.input, cut.ranges).catch(() => null);
    if (held === false) continue;
    warnings.push(
      held === true
        ? `Step ${index + 1} has no sound, but the source has sound there. Check that part of the export.`
        : `Step ${index + 1} has no sound, and its source could not be checked. Check that part of the export.`,
    );
  }
  return warnings;
}
