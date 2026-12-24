/**
 * Measures a joined video before it may replace anything (spec FR9).
 *
 * ffprobe reads the packets of all streams and decodes nothing. The length is
 * the largest packet end. A header can promise more than the file holds, so
 * the header gives no length here. Each line is read and then dropped, so a
 * long file needs no more memory than a short one.
 *
 * Damaged data: ffprobe ends with exit 0 for many damaged files. Two signs are
 * left, and the check refuses each. Measured with ffprobe 8.0.1:
 * - A cut MP4 with its header at the start gives a packet with the corrupt
 *   mark (`flags=K_C`). A cut WebM never does; it gives a line on stderr only.
 * - A good file is not silent: each good WebM prints `Error parsing Opus
 *   packet header.`. So only the lines of `READ_ERRORS` refuse a file.
 * On 78 good exports (each preset, 29.97, 30 and 60 fps, constant, variable,
 * silent and long sound, both export routes) no packet had the mark, and no
 * line of the list came. The flags add 0.2 s or less for one hour of video.
 */
import path from "node:path";
import { ExportError, spawnProcess, type Spawner } from "@verbal/media";

export type RenderedVideo = {
  /** The largest packet end of all streams; null when no packet has a time. */
  durationSeconds: number | null;
  /** The packets of the video stream. One packet is one shown frame. */
  frameCount: number;
  /** The length that the header of the file states. */
  containerSeconds?: number | null;
};

/** ffprobe is stopped when it prints nothing for this long. */
const STALL_MS = 60_000;
/** A measured length may differ from the plan by this much. */
const LENGTH_LIMIT_SECONDS = 1;
/** A frame count that differs by more than this much picture gets a warning. */
const FRAME_WARNING_SECONDS = 0.1;

/** Lines that ffprobe prints for damaged data. All but the last were measured. */
const READ_ERRORS = [
  /^\[[^\]]*\] .*: partial file$/,
  /^\[[^\]]*\] File ended prematurely$/,
  /^\[[^\]]*\] .* invalid as first byte of an EBML number$/,
  /^\[[^\]]*\] Invalid NAL unit size \(/,
  /^\[[^\]]*\] missing picture in access unit with size \d+$/,
  /^Truncating packet of size \d+ to \d+$/,
  /: (Invalid data found when processing input|Input\/output error)$/,
];

export type RenderProbeOptions = { spawner?: Spawner; stallMs?: number };

/** Runs ffprobe. A cancel or a silence of `stallMs` stops it. */
async function runProbe(
  file: string,
  args: readonly string[],
  onStdout: (chunk: string) => void,
  onStderr: (chunk: string) => void,
  signal: AbortSignal | undefined,
  options: RenderProbeOptions,
): Promise<void> {
  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const restart = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(), options.stallMs ?? STALL_MS);
  };
  restart();
  try {
    await (options.spawner ?? spawnProcess)("ffprobe", ["-v", "error", ...args, file], {
      signal: signal === undefined ? stall.signal : AbortSignal.any([signal, stall.signal]),
      onStdout: (chunk) => {
        restart();
        onStdout(chunk);
      },
      onStderr,
    });
  } catch (error) {
    if (signal?.aborted === true) {
      throw new ExportError("cancelled", "export cancelled");
    }
    // The person sees this text: it names the file and no folder.
    const detail = stall.signal.aborted
      ? "it made no progress, so Verbal stopped it"
      : (error instanceof Error ? error.message : String(error)).replaceAll(
          file,
          path.basename(file),
        );
    throw new ExportError(
      "output-failed",
      `Verbal could not check the export, so it did not replace any file. Try again. ffprobe: ${detail}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function finite(value: string | undefined): number | null {
  const number = value === undefined || value === "" ? Number.NaN : Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Gives each whole line of a chunked text to `read`, and the last part at the end. */
function lineReader(read: (line: string) => void) {
  let rest = "";
  return {
    push(chunk: string) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(read);
    },
    end: () => read(rest),
  };
}

export async function probeRenderedVideo(
  file: string,
  signal?: AbortSignal,
  options: RenderProbeOptions = {},
): Promise<RenderedVideo> {
  let durationSeconds: number | null = null;
  let containerSeconds: number | null = null;
  let frameCount = 0;
  let damaged = false;
  // One line for each packet, and one for the header: `packet|key=value|...`.
  // A line of another shape holds nothing that the check needs.
  const read = (line: string) => {
    const [section, ...fields] = line.trim().split("|");
    const values = new Map(
      fields.map((field) => {
        const split = field.indexOf("=");
        return [field.slice(0, split), field.slice(split + 1)] as const;
      }),
    );
    if (section === "format") containerSeconds = finite(values.get("duration"));
    if (section !== "packet") return;
    // The third flag is `C` for a packet that the demuxer marks corrupt.
    if (values.get("flags")?.includes("C") === true) damaged = true;
    if (values.get("codec_type") === "video") frameCount += 1;
    const start = finite(values.get("pts_time"));
    if (start === null) return;
    const end = start + (finite(values.get("duration_time")) ?? 0);
    if (durationSeconds === null || end > durationSeconds) durationSeconds = end;
  };
  const packets = lineReader(read);
  const errors = lineReader((line) => {
    const text = line.trim();
    if (READ_ERRORS.some((pattern) => pattern.test(text))) damaged = true;
  });
  await runProbe(
    file,
    [
      "-show_entries",
      "packet=codec_type,pts_time,duration_time,flags:format=duration",
      "-of",
      "compact",
    ],
    packets.push,
    errors.push,
    signal,
    options,
  );
  packets.end();
  errors.end();
  if (damaged) refuse("The check of the export found damaged data");
  return { durationSeconds, containerSeconds, frameCount };
}

function refuse(reason: string): never {
  throw new ExportError("output-failed", `${reason}, so Verbal did not replace any file. Try again.`);
}

/**
 * The rule of the check (spec FR9). It refuses an output without a picture,
 * without a length, or with a length more than one second from the plan. An
 * output of the right length with a different frame count is published: the
 * answer is then the warning for the person.
 */
export function checkRenderedVideo(
  rendered: RenderedVideo,
  plannedFrames: number,
  fps: number,
): string | undefined {
  if (rendered.frameCount === 0) refuse("The check of the export found no picture");
  const measured = rendered.durationSeconds;
  if (measured === null || !(measured > 0)) {
    refuse("The check of the export found no length to compare with the planned length");
  }
  const planned = plannedFrames / fps;
  if (Math.abs(measured - planned) > LENGTH_LIMIT_SECONDS) {
    refuse(
      `The rendered export is ${measured.toFixed(1)} s long, not the planned ${planned.toFixed(1)} s`,
    );
  }
  const difference = rendered.frameCount - plannedFrames;
  const count = Math.abs(difference);
  if (count <= FRAME_WARNING_SECONDS * fps) return undefined;
  return `The picture has ${count} ${difference < 0 ? "fewer" : "more"} ${count === 1 ? "frame" : "frames"} than planned. Look at the cuts before you publish.`;
}
