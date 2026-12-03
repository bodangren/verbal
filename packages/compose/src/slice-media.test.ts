import { describe, expect, it } from "vitest";
import { loudnessFilter } from "./composite";
import {
  buildGeneratedStepArgs,
  buildSliceMediaArgs,
  GeneratedStepError,
  SliceMediaError,
} from "./slice-media";

function filterOf(args: string[]): string {
  return args[args.indexOf("-filter_complex") + 1] ?? "";
}

describe("buildSliceMediaArgs", () => {
  it("trims each video range and concatenates picture and sound in order", () => {
    const args = buildSliceMediaArgs({
      input: "/media/source.mp4",
      outputPath: "/work/slice-media-000.mp4",
      width: 320,
      height: 180,
      fps: 30,
      items: [
        { kind: "video", startSeconds: 1, endSeconds: 2 },
        { kind: "silence", durationSeconds: 0.5 },
        { kind: "video", startSeconds: 5, endSeconds: 6.25 },
      ],
    });

    const filter = filterOf(args);
    expect(filter).toContain(
      "[0:v]trim=start=1.000000:end=2.000000,setpts=PTS-STARTPTS,scale=320:180",
    );
    expect(filter).toContain("[0:a]atrim=start=1.000000:end=2.000000,asetpts=PTS-STARTPTS[a0]");
    expect(filter).toContain("color=c=black:s=320x180:r=30.000000:d=0.500000");
    expect(filter).toContain("anullsrc=r=48000:cl=stereo:d=0.500000[a1]");
    expect(filter).toContain("[0:a]atrim=start=5.000000:end=6.250000,asetpts=PTS-STARTPTS[a2]");
    expect(filter).toContain("[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[vout][aout]");
    expect(filter).toContain("[vout]tpad=stop_mode=clone");
    expect(filter).toContain("[aout]apad=");
    expect(args[args.length - 1]).toBe("/work/slice-media-000.mp4");
  });

  it("builds black picture and silence when the source has no audio", () => {
    const args = buildSliceMediaArgs({
      input: "/media/source.mp4",
      outputPath: "/work/slice-media-001.mp4",
      width: 160,
      height: 120,
      fps: 25,
      hasAudio: false,
      items: [
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "video", startSeconds: 3, endSeconds: 4 },
      ],
    });

    const filter = filterOf(args);
    expect(filter).not.toContain("[0:a]");
    expect(filter.match(/anullsrc/g)).toHaveLength(2);
    expect(filter).toContain("concat=n=2:v=1:a=1[vout][aout]");
  });

  it("builds black picture with source sound when the source has no video", () => {
    const args = buildSliceMediaArgs({
      input: "/media/synthetic.wav",
      outputPath: "/work/slice-media-002.mp4",
      width: 160,
      height: 120,
      fps: 10,
      hasVideo: false,
      items: [{ kind: "video", startSeconds: 0, endSeconds: 2 }],
    });

    const filter = filterOf(args);
    expect(filter).not.toContain("[0:v]");
    expect(filter).toContain("color=c=black:s=160x120:r=10.000000:d=2.000000");
    expect(filter).toContain("[0:a]atrim=start=0.000000:end=2.000000");
  });

  it("refuses an empty slice", () => {
    expect(() =>
      buildSliceMediaArgs({
        input: "/a.mp4",
        outputPath: "/b.mp4",
        width: 320,
        height: 180,
        fps: 30,
        items: [],
      }),
    ).toThrow(SliceMediaError);
  });

  it("refuses an empty video range", () => {
    expect(() =>
      buildSliceMediaArgs({
        input: "/a.mp4",
        outputPath: "/b.mp4",
        width: 320,
        height: 180,
        fps: 30,
        items: [{ kind: "video", startSeconds: 2, endSeconds: 2 }],
      }),
    ).toThrow(/finite, non-empty range/);
  });
});

describe("buildGeneratedStepArgs", () => {
  const base = {
    audioInput: "/media/matched.wav",
    inSeconds: 0.4,
    durationSeconds: 1.2,
    outputPath: "/work/generated-000.mp4",
    width: 320,
    height: 180,
    fps: 10,
  };

  it("plays the matched audio range with a frozen muted source picture", () => {
    const args = buildGeneratedStepArgs({
      ...base,
      coverVideo: { kind: "source", input: "/media/source.mp4", startSeconds: 2 },
      sourceDurationSeconds: 10,
    });

    const filter = filterOf(args);
    expect(filter).toContain("[1:a]atrim=start=0.400000:end=1.600000,asetpts=PTS-STARTPTS[aout]");
    expect(filter).toContain("[0:v]trim=start=2.000000:end=3.200000");
    expect(filter).not.toContain("[0:a]");
    expect(args).toContain("/media/source.mp4");
    expect(args).toContain("/media/matched.wav");
    expect(args[args.length - 1]).toBe("/work/generated-000.mp4");
  });

  it("pulls a past-end cover start back onto the last source frame", () => {
    const args = buildGeneratedStepArgs({
      ...base,
      durationSeconds: 0.3,
      coverVideo: { kind: "source", input: "/media/source.mp4", startSeconds: 10 },
      sourceDurationSeconds: 10,
    });

    expect(filterOf(args)).toContain("[0:v]trim=start=9.900000:");
  });

  it("loops an image asset and a video asset for the run", () => {
    const image = buildGeneratedStepArgs({
      ...base,
      coverVideo: { kind: "loop", input: "/media/cover.png", media: "image" },
    });
    expect(image).toContain("-loop");
    expect(filterOf(image)).toContain("trim=start=0.000000:end=1.200000");

    const video = buildGeneratedStepArgs({
      ...base,
      coverVideo: { kind: "loop", input: "/media/cover.mp4", media: "video" },
    });
    expect(video).toContain("-stream_loop");
    expect(filterOf(video)).toContain("trim=start=0.000000:end=1.200000");
  });

  it("plays rendered slide frames for the run", () => {
    const args = buildGeneratedStepArgs({
      ...base,
      coverVideo: { kind: "frames", pattern: "/cache/slides/frame-%04d.png", frameRate: 10 },
    });

    expect(args).toContain("-framerate");
    expect(args).toContain("/cache/slides/frame-%04d.png");
    expect(filterOf(args)).toContain("[1:a]atrim=start=0.400000:end=1.600000");
  });

  it("normalises loudness only when the caller asks", () => {
    const plain = filterOf(
      buildGeneratedStepArgs({
        ...base,
        coverVideo: { kind: "loop", input: "/media/cover.png", media: "image" },
      }),
    );
    expect(plain).not.toContain("loudnorm");

    const loud = filterOf(
      buildGeneratedStepArgs({
        ...base,
        coverVideo: { kind: "loop", input: "/media/cover.png", media: "image" },
        loudnessLufs: -16,
      }),
    );
    expect(loud).toContain(`asetpts=PTS-STARTPTS,${loudnessFilter(-16)}[aout]`);
  });

  it("refuses an empty matched asset and a non-positive duration", () => {
    expect(() =>
      buildGeneratedStepArgs({
        ...base,
        audioInput: " ",
        coverVideo: { kind: "loop", input: "/media/cover.png", media: "image" },
      }),
    ).toThrow(GeneratedStepError);
    expect(() =>
      buildGeneratedStepArgs({
        ...base,
        durationSeconds: 0,
        coverVideo: { kind: "loop", input: "/media/cover.png", media: "image" },
      }),
    ).toThrow(GeneratedStepError);
  });
});
