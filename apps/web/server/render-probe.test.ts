import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportError, type Spawner } from "@verbal/media";
import { checkRenderedVideo, probeRenderedVideo, type RenderedVideo } from "./render-probe";

const FILE = "/srv/videos/Demo.job.partial.webm";

/** A spawner that prints `chunks` as ffprobe prints its packet list. */
function answering(chunks: readonly string[]) {
  return vi.fn<Spawner>(async (_file, _args, options) => {
    chunks.forEach((chunk) => options.onStdout?.(chunk));
  });
}

/** A spawner that ends only when it is stopped, and prints every `everyMs`. */
function hanging(everyMs?: number): Spawner {
  return (_file, _args, options) =>
    new Promise<void>((_resolve, reject) => {
      const beat =
        everyMs === undefined ? undefined : setInterval(() => options.onStdout?.(" "), everyMs);
      options.signal?.addEventListener("abort", () => {
        clearInterval(beat);
        reject(new Error("killed"));
      });
    });
}

const packet = (kind: string, start: string, length: string) =>
  `packet|codec_type=${kind}|pts_time=${start}|duration_time=${length}\n`;

afterEach(() => {
  vi.useRealTimers();
});

describe("probeRenderedVideo", () => {
  it("reads the packets once and decodes nothing", async () => {
    const spawner = answering([
      packet("video", "0.000000", "0.033000") +
        packet("audio", "-0.007000", "0.020000") +
        packet("video", "0.033000", "0.033000") +
        packet("audio", "0.250000", "0.250000"),
      "format|duration=30.008000\n",
    ]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).resolves.toEqual({
      // The largest packet end of all streams, not the header.
      durationSeconds: 0.5,
      containerSeconds: 30.008,
      frameCount: 2,
    });
    expect(spawner).toHaveBeenCalledTimes(1);
    const args = spawner.mock.calls[0]![1];
    expect(args).not.toContain("-count_frames");
    expect(args).not.toContain("-select_streams");
  });

  it("joins a line that arrives in pieces and skips a line it cannot read", async () => {
    const spawner = answering([
      "packet|codec_type=vid",
      "eo|pts_time=1.000000|duration_time=0.5",
      "00000\nside_data|x\n\n{ not a packet\npacket|codec_type=video|pts_time=N/A|duration_time=N/A\n",
      "format|duration=N/A",
    ]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).resolves.toEqual({
      durationSeconds: 1.5,
      containerSeconds: null,
      frameCount: 2,
    });
  });

  it("answers no picture and no length for output that is not a packet list", async () => {
    const spawner = answering(["{ this is not what ffprobe prints"]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).resolves.toEqual({
      durationSeconds: null,
      containerSeconds: null,
      frameCount: 0,
    });
  });

  it("stops a read that prints nothing", async () => {
    vi.useFakeTimers();
    const result = probeRenderedVideo(FILE, undefined, { spawner: hanging() });
    const refused = expect(result).rejects.toThrow(/made no progress/);
    await vi.advanceTimersByTimeAsync(60_000);
    await refused;
  });

  it("lets a long read run while it prints", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let settled = false;
    const result = probeRenderedVideo(FILE, controller.signal, { spawner: hanging(30_000) });
    const cancelled = result.catch((error: unknown) => {
      settled = true;
      return error;
    });

    await vi.advanceTimersByTimeAsync(600_000);
    expect(settled).toBe(false);

    controller.abort();
    const error = await cancelled;
    expect(error).toBeInstanceOf(ExportError);
    expect((error as ExportError).code).toBe("cancelled");
  });

  it("names the file and no folder when the read fails", async () => {
    const spawner: Spawner = async () => {
      throw new Error(`${FILE}: Invalid data found when processing input`);
    };

    const error = await probeRenderedVideo(FILE, undefined, { spawner }).catch(
      (caught: unknown) => caught as Error,
    );

    expect((error as Error).message).toContain("Demo.job.partial.webm: Invalid data found");
    expect((error as Error).message).not.toContain("/srv/");
  });
});

describe("checkRenderedVideo", () => {
  const video = (seconds: number | null, frameCount: number): RenderedVideo => ({
    durationSeconds: seconds,
    frameCount,
  });

  it.each([
    ["the planned video", video(30, 900), 30, undefined],
    ["a header overhead", video(30.027, 900), 30, undefined],
    ["0.1 s of frames fewer", video(30, 897), 30, undefined],
    ["0.1 s of frames more", video(30, 903), 30, undefined],
    ["a length 1 s short", video(29, 897), 30, undefined],
    ["0.1 s of frames fewer at 60 fps", video(30, 1794), 60, undefined],
    [
      "4 frames fewer",
      video(30, 896),
      30,
      "The picture has 4 fewer frames than planned. Look at the cuts before you publish.",
    ],
    [
      "90 frames more",
      video(30, 990),
      30,
      "The picture has 90 more frames than planned. Look at the cuts before you publish.",
    ],
    [
      "7 frames fewer at 60 fps",
      video(30, 1793),
      60,
      "The picture has 7 fewer frames than planned. Look at the cuts before you publish.",
    ],
  ])("publishes %s", (_name, rendered, fps, warning) => {
    expect(checkRenderedVideo(rendered, 30 * fps, fps)).toBe(warning);
  });

  it.each([
    ["no picture", video(30, 0), /found no picture/],
    ["no length", video(null, 900), /found no length/],
    ["a length of zero", video(0, 900), /found no length/],
    ["a picture and sound that stop early", video(18, 540), /18\.0 s long, not the planned 30\.0 s/],
    ["a length more than 1 s long", video(31.1, 900), /31\.1 s long/],
  ])("refuses %s", (_name, rendered, reason) => {
    expect(() => checkRenderedVideo(rendered, 900, 30)).toThrow(reason);
    expect(() => checkRenderedVideo(rendered, 900, 30)).toThrow(/did not replace any file/);
  });
});

/** A spawner that prints a good packet list and `errors` on stderr, with exit 0. */
function complaining(errors: readonly string[], packets = packet("video", "0.000000", "1.000000")) {
  return vi.fn<Spawner>(async (_file, _args, options) => {
    options.onStdout?.(packets);
    errors.forEach((chunk) => options.onStderr?.(chunk));
  });
}

const DAMAGED = "The check of the export found damaged data, so Verbal did not replace any file. Try again.";

describe("probeRenderedVideo and damaged data (spec FR9)", () => {
  it("asks for the packet flags", async () => {
    const spawner = complaining([]);

    await probeRenderedVideo(FILE, undefined, { spawner });

    expect(spawner.mock.calls[0]![1]).toContain(
      "packet=codec_type,pts_time,duration_time,flags:format=duration",
    );
  });

  it.each(["__C", "K_C"])("refuses a packet with the corrupt mark %s", async (flags) => {
    const spawner = complaining(
      [],
      `packet|codec_type=video|pts_time=0.000000|duration_time=1.000000|flags=K__\npacket|codec_type=audio|pts_time=0.000000|duration_time=1.000000|flags=${flags}\n`,
    );

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).rejects.toThrow(DAMAGED);
  });

  // The lines that ffprobe 8.0 printed with exit 0 for cut and zeroed files.
  it.each([
    "[mov,mp4,m4a,3gp,3g2,mj2 @ 0x6206] stream 1, offset 0x2a9f: partial file",
    "[matroska,webm @ 0x6206] File ended prematurely",
    "[matroska,webm @ 0x6206] 0x00 at pos 89564 (0x15ddc) invalid as first byte of an EBML number",
    "Truncating packet of size 37 to 5",
    "[h264 @ 0x6206] Invalid NAL unit size (0 > 1117).",
    "/srv/videos/Demo.job.partial.webm: Invalid data found when processing input",
    "/srv/videos/Demo.job.partial.webm: Input/output error",
  ])("refuses the read error %s", async (line) => {
    // The line arrives in two pieces, after the harmless line.
    const spawner = complaining([
      `[opus @ 0x6206] Error parsing Opus packet header.\n${line.slice(0, 9)}`,
      `${line.slice(9)}\n`,
    ]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).rejects.toThrow(DAMAGED);
  });

  it.each([
    // Every good WebM export prints this line.
    "[opus @ 0x620693faf000] Error parsing Opus packet header.",
    "[swscaler @ 0x1] a line that no damaged file gave",
  ])("publishes a good file with the stderr line %s", async (line) => {
    const spawner = complaining([`${line}\n`]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).resolves.toMatchObject({
      frameCount: 1,
    });
  });

  it("takes no read error from the name of the file", async () => {
    const spawner = complaining(["/srv/partial file: File ended prematurely.webm: a harmless note\n"]);

    await expect(probeRenderedVideo(FILE, undefined, { spawner })).resolves.toMatchObject({
      frameCount: 1,
    });
  });
});
