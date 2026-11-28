import { describe, expect, it } from "vitest";
import { buildSliceAudioArgs, SliceAudioError } from "./slice-audio";

function filterOf(args: string[]): string {
  return args[args.indexOf("-filter_complex") + 1] ?? "";
}

describe("buildSliceAudioArgs", () => {
  it("trims each video range and concatenates the slice in order", () => {
    const args = buildSliceAudioArgs({
      input: "/media/source.mp4",
      outputPath: "/work/slice-audio-000.m4a",
      items: [
        { kind: "video", startSeconds: 1, endSeconds: 2 },
        { kind: "silence", durationSeconds: 0.5 },
        { kind: "video", startSeconds: 5, endSeconds: 6.25 },
      ],
    });

    const filter = filterOf(args);
    expect(filter).toContain("[0:a]atrim=start=1.000000:end=2.000000,asetpts=PTS-STARTPTS[a0]");
    expect(filter).toContain("anullsrc=r=48000:cl=stereo:d=0.500000[a1]");
    expect(filter).toContain("[0:a]atrim=start=5.000000:end=6.250000,asetpts=PTS-STARTPTS[a2]");
    expect(filter).toContain("[a0][a1][a2]concat=n=3:v=0:a=1[aout]");
    expect(args).toContain("[aout]");
    expect(args[args.length - 1]).toBe("/work/slice-audio-000.m4a");
  });

  it("builds silence for every item when the source has no audio", () => {
    const args = buildSliceAudioArgs({
      input: "/media/source.mp4",
      outputPath: "/work/slice-audio-001.m4a",
      hasAudio: false,
      items: [
        { kind: "video", startSeconds: 0, endSeconds: 1 },
        { kind: "video", startSeconds: 3, endSeconds: 4 },
      ],
    });

    const filter = filterOf(args);
    expect(filter).not.toContain("[0:a]");
    expect(filter.match(/anullsrc/g)).toHaveLength(2);
    expect(filter).toContain("concat=n=2:v=0:a=1[aout]");
  });

  it("refuses an empty slice", () => {
    expect(() =>
      buildSliceAudioArgs({ input: "/a.mp4", outputPath: "/b.m4a", items: [] }),
    ).toThrow(SliceAudioError);
  });

  it("refuses an empty video range", () => {
    expect(() =>
      buildSliceAudioArgs({
        input: "/a.mp4",
        outputPath: "/b.m4a",
        items: [{ kind: "video", startSeconds: 2, endSeconds: 2 }],
      }),
    ).toThrow(/finite, non-empty range/);
  });
});
