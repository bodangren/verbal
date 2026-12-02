import { describe, expect, it } from "vitest";
import { buildCompositeArgs, CompositeError, type CompositeRequest } from "./composite";

function request(overrides: Partial<CompositeRequest> = {}): CompositeRequest {
  return {
    outputPath: "/out/final.mp4",
    width: 1920,
    height: 1080,
    fps: 30,
    durationSeconds: 10,
    layout: "speaker-inset",
    speaker: { input: "/media/speaker.mp4" },
    slide: { input: "/cache/abc/frame-%04d.png", frameRate: 30 },
    key: {},
    audio: { loudnessLufs: -16 },
    ...overrides,
  };
}

function graphOf(args: string[]): string {
  return args[args.indexOf("-filter_complex") + 1] ?? "";
}

describe("buildCompositeArgs", () => {
  it("composites a full-frame slide without keying the speaker", () => {
    const args = buildCompositeArgs(request({ layout: "full-frame" }));
    const graph = graphOf(args);

    expect(graph).toContain("[0:v]");
    expect(graph).toContain("[vout]");
    expect(graph).not.toContain("chromakey");
    expect(args.at(-1)).toBe("/out/final.mp4");
  });

  it("silences the programme audio for a brand bookend", () => {
    const args = buildCompositeArgs(request({ mute: true, layout: "full-frame" }));
    const graph = graphOf(args);

    expect(graph).toContain("anullsrc=r=48000:cl=stereo");
    expect(graph).not.toContain("loudnorm");
    expect(args).toContain("48000");
  });

  it("keys the speaker and overlays it for speaker-inset", () => {
    const graph = graphOf(buildCompositeArgs(request()));

    expect(graph).toContain("chromakey=color=0x00FF00");
    expect(graph).toContain("despill=type=green");
    expect(graph).toContain("overlay=");
    expect(graph).toContain("[vout]");
  });

  it("honours a custom key colour", () => {
    const graph = graphOf(
      buildCompositeArgs(request({ key: { color: "0x0000FF", similarity: 0.2 } })),
    );

    expect(graph).toContain("chromakey=color=0x0000FF");
    expect(graph).toContain("similarity=0.2");
  });

  it("stacks slide and speaker for side-by-side", () => {
    const graph = graphOf(buildCompositeArgs(request({ layout: "side-by-side" })));

    expect(graph).toContain("hstack=inputs=2");
    expect(graph).toContain("chromakey=");
  });

  it("adds a ducked music bed when music is provided", () => {
    const graph = graphOf(
      buildCompositeArgs(
        request({ audio: { musicInput: "/media/music.mp3", musicVolume: 0.25, loudnessLufs: -16 } }),
      ),
    );

    expect(graph).toContain("sidechaincompress");
    expect(graph).toContain("amix=inputs=2");
    expect(graph).toContain("volume=0.25");
    expect(graph).toContain("loudnorm=I=-16");
  });

  it("omits the music chain when there is no music", () => {
    const graph = graphOf(buildCompositeArgs(request()));

    expect(graph).not.toContain("sidechaincompress");
    expect(graph).not.toContain("amix");
    expect(graph).toContain("loudnorm=I=-16");
  });

  it("guards loudnorm against NaN samples on both audio chains", () => {
    const guard =
      "aresample=48000,aformat=sample_fmts=flt:channel_layouts=stereo," +
      "aeval=if(isnan(val(ch))+isinf(val(ch))\\,0\\,val(ch)):c=same";
    const plain = graphOf(buildCompositeArgs(request()));
    expect(plain).toContain(`loudnorm=I=-16:TP=-1.5:LRA=11,${guard}[aout]`);

    const music = graphOf(
      buildCompositeArgs(request({ audio: { musicInput: "/media/music.mp3", loudnessLufs: -16 } })),
    );
    expect(music).toContain(`,loudnorm=I=-16:TP=-1.5:LRA=11,${guard}[aout]`);
  });

  it("keeps hostile paths out of the filtergraph", () => {
    const hostile = '/media/"; rm -rf / #.mp4';
    const args = buildCompositeArgs(
      request({
        speaker: { input: hostile },
        slide: { input: hostile, frameRate: 30 },
      }),
    );

    expect(args).toContain(hostile);
    expect(graphOf(args)).not.toContain(hostile);
  });

  it("is deterministic for identical requests", () => {
    expect(buildCompositeArgs(request())).toEqual(buildCompositeArgs(request()));
  });

  it("holds a short visual for the whole slice before composition", () => {
    const graph = graphOf(buildCompositeArgs(request({ durationSeconds: 2.5, fps: 30 })));

    expect(graph).toContain(
      "setsar=1,tpad=stop_mode=clone:stop_duration=2.500000[base]",
    );
    expect(graph).toContain("scale=480:-1,tpad=stop_mode=clone:stop_duration=2.500000[spk]");
  });

  it("bounds the picture and the sound to the planned frame count", () => {
    const args = buildCompositeArgs(request({ durationSeconds: 5.5, fps: 30 }));
    const graph = graphOf(args);

    expect(args[args.indexOf("-frames:v") + 1]).toBe("165");
    expect(args[args.indexOf("-t") + 1]).toBe("5.500000");
    expect(graph).toContain("[vout]tpad=stop_mode=clone:stop_duration=0.033333[vpad]");
    expect(graph).toContain("[aout]apad=pad_dur=5.500000,atrim=duration=5.500000[aoutpad]");
    expect(args[args.indexOf("-map") + 1]).toBe("[vpad]");
  });

  it("rounds a step to the nearest planned frame", () => {
    const args = buildCompositeArgs(request({ durationSeconds: 5.4666667, fps: 30 }));

    expect(args[args.indexOf("-frames:v") + 1]).toBe("164");
    expect(args[args.indexOf("-t") + 1]).toBe("5.466667");
  });

  it("rejects a non-positive duration", () => {
    expect(() => buildCompositeArgs(request({ durationSeconds: 0 }))).toThrow(CompositeError);
  });

  it("rejects a missing output path", () => {
    expect(() => buildCompositeArgs(request({ outputPath: "" }))).toThrow(CompositeError);
  });

  it("passes the audio target loudness through loudnorm", () => {
    const graph = graphOf(buildCompositeArgs(request({ audio: { loudnessLufs: -23 } })));

    expect(graph).toContain("loudnorm=I=-23");
  });

  it("seeks the speaker input to the scene start", () => {
    const args = buildCompositeArgs(
      request({ speaker: { input: "/media/speaker.mp4", seekSeconds: 30 } }),
    );

    const seek = args.indexOf("-ss");
    const speakerIndex = args.indexOf("/media/speaker.mp4");

    expect(seek).toBeGreaterThanOrEqual(0);
    expect(args[seek + 1]).toBe("30.000000");
    expect(args[seek + 2]).toBe("-i");
    expect(speakerIndex).toBe(seek + 3);
    expect(args.indexOf("/cache/abc/frame-%04d.png")).toBeLessThan(seek);
  });

  it("opens the speaker input without a seek by default", () => {
    expect(buildCompositeArgs(request())).not.toContain("-ss");
  });

  it("rejects a negative speaker seek", () => {
    expect(() =>
      buildCompositeArgs(request({ speaker: { input: "/media/speaker.mp4", seekSeconds: -1 } })),
    ).toThrow(CompositeError);
  });

  it("synthesizes silent program audio when the speaker input has no audio", () => {
    const args = buildCompositeArgs(
      request({ speaker: { input: "/media/speaker.mp4", hasAudio: false } }),
    );
    const graph = graphOf(args);

    expect(graph).toContain("anullsrc=r=48000:cl=stereo");
    expect(graph).not.toContain("[1:a]");
    expect(graph).toContain("[aout]");
  });

  it("keeps the music bed when the speaker input has no audio", () => {
    const args = buildCompositeArgs(
      request({
        speaker: { input: "/media/speaker.mp4", hasAudio: false },
        audio: { musicInput: "/media/music.mp3", musicVolume: 0.25 },
      }),
    );
    const graph = graphOf(args);

    expect(graph).toContain("anullsrc=r=48000:cl=stereo");
    expect(graph).toContain("[2:a]volume=0.25");
    expect(graph).toContain("sidechaincompress");
    expect(graph).not.toContain("[1:a]");
  });
});
