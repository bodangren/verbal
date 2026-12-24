import { describe, expect, it, vi } from "vitest";
import {
  describeStepAudioMismatch,
  AssemblyError,
  assembleStoryboard,
  buildConcatArgs,
  buildConcatListContent,
  buildStepAudioArgs,
  joinSteps,
  planAssembly,
  type AssemblyDeps,
} from "./assemble";
import type { BrandKit } from "./brand";

const brand: BrandKit = {
  title: { text: "Title" },
  outro: { text: "Outro" },
  contact: { name: "Name" },
  lowerThird: { name: "Name" },
  loudnessLufs: -16,
};

const scenes = [
  { sceneId: "s1", startSeconds: 0, endSeconds: 2 },
  { sceneId: "s2", startSeconds: 2, endSeconds: 3 },
];

describe("planAssembly", () => {
  it("brackets scenes with a title and an outro", () => {
    expect(planAssembly({ scenes, brand })).toEqual([
      { kind: "brand", role: "title", durationSeconds: 3, text: "Title" },
      { kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 0 },
      { kind: "scene", sceneId: "s2", durationSeconds: 1, startSeconds: 2 },
      { kind: "brand", role: "outro", durationSeconds: 3, text: "Outro", subtitle: "Name" },
    ]);
  });

  it("puts the contact card on the outro", () => {
    const plan = planAssembly({
      scenes: [],
      brand: { ...brand, contact: { name: "Daniel", handle: "@daniel", url: "example.com" } },
    });

    expect(plan.at(-1)).toMatchObject({ subtitle: "Daniel · @daniel · example.com" });
  });

  it("omits the outro when its text and contact are empty", () => {
    const plan = planAssembly({
      scenes,
      brand: { ...brand, outro: { text: "" }, contact: { name: "" } },
    });

    expect(plan).toHaveLength(3);
    expect(plan.at(-1)).toMatchObject({ kind: "scene", sceneId: "s2" });
  });

  it("uses the contact line as outro text when the outro text is empty", () => {
    const plan = planAssembly({
      scenes: [],
      brand: {
        ...brand,
        outro: { text: "" },
        contact: { name: "Daniel", handle: "@daniel" },
      },
    });

    expect(plan.at(-1)).toEqual({
      kind: "brand",
      role: "outro",
      durationSeconds: 3,
      text: "Daniel · @daniel",
    });
  });

  it("keeps the outro text and contact subtitle when both are present", () => {
    expect(planAssembly({ scenes, brand }).at(-1)).toEqual({
      kind: "brand",
      role: "outro",
      durationSeconds: 3,
      text: "Outro",
      subtitle: "Name",
    });
  });

  it("omits the title when its text is empty", () => {
    const plan = planAssembly({ scenes, brand: { ...brand, title: { text: "  " } } });

    expect(plan[0]).toMatchObject({ kind: "scene", sceneId: "s1" });
    expect(plan.some((step) => step.kind === "brand" && step.role === "title")).toBe(false);
  });

  it("omits brand elements when asked", () => {
    expect(planAssembly({ scenes, brand, includeBrand: false })).toEqual([
      { kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 0 },
      { kind: "scene", sceneId: "s2", durationSeconds: 1, startSeconds: 2 },
    ]);
  });

  it("honours custom brand durations", () => {
    const plan = planAssembly({
      scenes,
      brand,
      titleDurationSeconds: 1.5,
      outroDurationSeconds: 2,
    });

    expect(plan[0]).toMatchObject({ durationSeconds: 1.5 });
    expect(plan.at(-1)).toMatchObject({ durationSeconds: 2 });
  });

  it("carries the scene start on each scene step", () => {
    expect(planAssembly({ scenes, brand, includeBrand: false })).toEqual([
      { kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 0 },
      { kind: "scene", sceneId: "s2", durationSeconds: 1, startSeconds: 2 },
    ]);
  });

  it("puts the 2.0 s PREVIEW card first in a preview plan", () => {
    const plan = planAssembly({ scenes, brand, preview: true });

    expect(plan[0]).toEqual({
      kind: "preview-card",
      durationSeconds: 2,
      text: "PREVIEW — synthetic voice",
    });
    expect(plan.filter((step) => step.kind === "preview-card")).toHaveLength(1);
    expect(plan[1]).toMatchObject({ kind: "brand", role: "title" });
    expect(plan.at(-1)).toMatchObject({ kind: "brand", role: "outro" });
  });

  it("keeps the PREVIEW card when brand cards are omitted", () => {
    const plan = planAssembly({ scenes, brand, includeBrand: false, preview: true });

    expect(plan.map((step) => step.kind)).toEqual(["preview-card", "scene", "scene"]);
  });
});

describe("buildConcatListContent", () => {
  /** The join reads the picture duration of each file from the list. */
  type ConcatEntry = { file: string; durationSeconds: number };
  const build = buildConcatListContent as unknown as (entries: readonly ConcatEntry[]) => string;

  it("writes the picture duration of each file", () => {
    expect(
      build([
        { file: "a.mp4", durationSeconds: 0.5 },
        { file: "b.mp4", durationSeconds: 1.25 },
      ]),
    ).toBe("file 'a.mp4'\nduration 0.500000\nfile 'b.mp4'\nduration 1.250000\n");
  });

  it("escapes single quotes in paths", () => {
    expect(build([{ file: "/tmp/it's.mp4", durationSeconds: 0.5 }])).toContain("it'\\''s");
  });

  it("refuses a path with a line break, which would split its row", () => {
    for (const file of ["/tmp/a\nb/step.mp4", "/tmp/a\rb/step.mp4"]) {
      expect(() => build([{ file, durationSeconds: 0.5 }]), JSON.stringify(file)).toThrow(
        AssemblyError,
      );
      expect(() => buildConcatListContent([file]), JSON.stringify(file)).toThrow(AssemblyError);
    }
  });
});

describe("describeStepAudioMismatch", () => {
  const stereo = { codec: "aac", sampleRate: 48_000, channels: 2 };

  it("accepts steps that all carry the step audio format", () => {
    expect(describeStepAudioMismatch([stereo, stereo, stereo])).toBeNull();
  });

  it("names the first step with another channel count", () => {
    expect(describeStepAudioMismatch([stereo, { ...stereo, channels: 1 }, stereo])).toBe(
      "Step 2 has audio as aac, 48000 Hz, 1 channels, not aac, 48000 Hz, 2 channels. Export again; if it fails again, report this step.",
    );
  });

  it("accepts Opus steps for a WebM export", () => {
    const opus = { codec: "opus", sampleRate: 48_000, channels: 2 };
    expect(describeStepAudioMismatch([opus, opus])).toBeNull();
  });

  it("names a step whose codec differs from the first step", () => {
    expect(describeStepAudioMismatch([stereo, { ...stereo, codec: "opus" }])).toContain("Step 2 has audio as opus");
  });

  it("names a step without audio or with another rate", () => {
    expect(describeStepAudioMismatch([{ codec: null, sampleRate: null, channels: null }])).toContain(
      "Step 1 has audio as no audio",
    );
    expect(describeStepAudioMismatch([stereo, { ...stereo, sampleRate: 44_100 }])).toContain("Step 2");
  });
});

describe("buildConcatArgs", () => {
  it("uses the concat demuxer with stream copy", () => {
    const args = buildConcatArgs("/tmp/list.txt", "/out/final.mp4");

    expect(args).toEqual([
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      "/tmp/list.txt",
      "-c",
      "copy",
      "-progress",
      "pipe:1",
      "-nostats",
      "/out/final.mp4",
    ]);
  });
});

describe("buildStepAudioArgs", () => {
  const filterOf = (args: string[]): string => args[args.indexOf("-af") + 1] ?? "";
  /** Each sample at its own time, counted from the start of the picture. */
  const fill = "asetpts=STARTPTS+(N)/SR/TB,aresample=48000:async=1:min_hard_comp=0.001:first_pts=0";

  it("cuts a step to the samples that the join needs", () => {
    const args = buildStepAudioArgs("/work/step.mp4", "/work/step.wav", 36836, 36836);

    expect(filterOf(args)).toBe(`${fill},apad=whole_len=36836,atrim=end_sample=36836`);
  });

  it("repeats the last sample inside the picture when the join needs one more", () => {
    const args = buildStepAudioArgs("/work/step.mp4", "/work/step.wav", 36837, 36836);

    expect(filterOf(args)).toBe(
      `${fill},asplit[all][copy];[all]atrim=end_sample=36836[head];` +
        "[copy]atrim=start_sample=36835:end_sample=36836,asetpts=PTS-STARTPTS[last];" +
        "[head][last]concat=n=2:v=0:a=1,apad=whole_len=36837,atrim=end_sample=36837",
    );
  });
});

/** Reads the silence before sample `n` from the filter's tree, as FFmpeg does. */
function silenceBefore(filter: string, n: number): number {
  const text = /asetpts=STARTPTS\+\(N\+(.*?)\)\/SR\/TB,/.exec(filter)![1]!.replaceAll("\\,", ",");
  let at = 0;
  const node = (): number => {
    const branch = /^if\(lt\(N,(\d+)\),/.exec(text.slice(at, at + 40));
    if (branch === null) {
      const leaf = /^\d+/.exec(text.slice(at, at + 40))![0];
      at += leaf.length;
      return Number(leaf);
    }
    at += branch[0].length;
    const before = node();
    at += 1; // the comma
    const after = node();
    at += 1; // the closing bracket
    return n < Number(branch[1]) ? before : after;
  };
  return node();
}

/** The deepest nesting of `if` in the filter. */
function depthOf(filter: string): number {
  const open: boolean[] = [];
  let deepest = 0;
  for (const match of filter.matchAll(/if\(|\(|\)/g)) {
    if (match[0] === ")") open.pop();
    else open.push(match[0] === "if(");
    deepest = Math.max(deepest, open.filter(Boolean).length);
  }
  return deepest;
}

const audioFilter = (args: readonly string[]): string => args[args.indexOf("-af") + 1]!;

describe("buildStepAudioArgs with holes", () => {
  const filterFor = (gaps: { at: number; samples: number }[]): string =>
    audioFilter(buildStepAudioArgs("/work/step.mp4", "/work/step.wav", 96_000, 96_000, gaps));

  it("adds the silence of each hole after the samples before it", () => {
    const gaps = [456, 4800, 240, 144_000, 960, 480, 720].map((samples, index) => ({
      at: (index + 1) * 3072,
      samples,
    }));

    const filter = filterFor(gaps);

    expect(filter).toMatch(/^asetpts=STARTPTS\+\(N\+if\(lt\(N\\,/);
    let before = 0;
    expect(silenceBefore(filter, 0)).toBe(0);
    for (const gap of gaps) {
      expect(silenceBefore(filter, gap.at - 1), `before ${gap.at}`).toBe(before);
      before += gap.samples;
      expect(silenceBefore(filter, gap.at), `at ${gap.at}`).toBe(before);
    }
    expect(silenceBefore(filter, 1e9)).toBe(before);
  });

  it("holds no test when there is no hole", () => {
    expect(filterFor([])).toContain("asetpts=STARTPTS+(N)/SR/TB,");
    expect(filterFor([])).not.toContain("if(");
  });

  it("stays shallow and short for 2,000 holes at large places", () => {
    const gaps = Array.from({ length: 2000 }, (_value, index) => ({ at: 100_000_000 + index * 1024, samples: 480 }));

    const filter = filterFor(gaps);

    expect(depthOf(filter)).toBeLessThanOrEqual(12);
    expect(filter.length).toBeLessThan(65_536);
    expect(silenceBefore(filter, 100_000_000 + 999 * 1024)).toBe(1000 * 480);
  });
});

describe("joinSteps with more holes than one step fills", () => {
  it("fills the 2,000 largest in order of place and warns about the others", async () => {
    // 6,499 holes, 20 frames apart. 2,000 of them hold 20 ms, the others 10 ms.
    const large = (hole: number): boolean => hole % 3 === 1 && hole < 6000;
    let late = 0;
    const frames = Array.from({ length: 6500 * 20 }, (_value, index) => {
      if (index > 0 && index % 20 === 0) late += large(index / 20 - 1) ? 960 : 480;
      return { time: (index * 1024 + late) / 48_000, samples: 1024 };
    });
    const calls: string[][] = [];

    const joined = await joinSteps(
      {
        run: async (_file, args) => {
          calls.push([...args]);
        },
        writeFile: async () => undefined,
        soundFrames: async () => frames,
      },
      {
        steps: [{ file: "/work/step-1.mp4", durationSeconds: 1 }],
        listPath: "/work/concat.txt",
        outputPath: "/work/out.mp4",
      },
    );

    const filter = audioFilter(calls[0]!);
    const places = [...filter.matchAll(/lt\(N\\,(\d+)\)/g)].map((match) => Number(match[1])).sort((a, b) => a - b);
    expect(places).toEqual(
      Array.from({ length: 2000 }, (_value, index) => (index * 3 + 2) * 20 * 1024),
    );
    expect(silenceBefore(filter, 1e9)).toBe(2000 * 960);
    expect(joined.warnings).toHaveLength(1);
    expect(joined.warnings[0]).toMatch(/^Step 1: 4499 holes in its sound stay closed, 44990 ms in total\./);
  }, 60_000);
});

describe("a step without a sound stream", () => {
  const stereo = { codec: "aac", sampleRate: 48_000, channels: 2 };
  const none = { codec: null, sampleRate: null, channels: null };

  it("is allowed only where the caller expects it", () => {
    expect(describeStepAudioMismatch([none, stereo], (index) => index === 0)).toBeNull();
    expect(describeStepAudioMismatch([stereo, none], (index) => index === 0)).toContain(
      "Step 2 has audio as no audio",
    );
    expect(describeStepAudioMismatch([none, { ...stereo, channels: 1 }], () => true)).toContain(
      "Step 2 has audio as aac, 48000 Hz, 1 channels",
    );
  });

  it("joins as silence of its own length", async () => {
    const calls: string[][] = [];
    await joinSteps(
      {
        run: async (_file, args) => {
          calls.push([...args]);
        },
        writeFile: async () => undefined,
        soundFrames: async () => [],
      },
      {
        steps: [
          { file: "/work/a.mp4", durationSeconds: 0.5, silent: true },
          { file: "/work/b.mp4", durationSeconds: 0.5 },
        ],
        listPath: "/work/concat.txt",
        outputPath: "/out/final.mp4",
      },
    );

    expect(calls[0]).toContain("anullsrc=r=48000:cl=stereo");
    expect(calls[0]).toContain("atrim=end_sample=24000");
    expect(calls[0]).not.toContain("/work/a.mp4");
    expect(calls[1]).toContain("/work/b.mp4");
  });
});

describe("assembleStoryboard", () => {
  it("renders every step in order and concatenates the results", async () => {
    const rendered: string[] = [];
    const deps: AssemblyDeps = {
      renderStep: async (step) => {
        const file = `/tmp/${step.kind === "scene" ? step.sceneId : step.kind === "brand" ? step.role : "preview"}.mp4`;
        rendered.push(file);
        return file;
      },
      concat: vi.fn(async () => undefined),
    };

    const result = await assembleStoryboard(deps, planAssembly({ scenes, brand }), "/out.mp4");

    expect(rendered).toEqual(["/tmp/title.mp4", "/tmp/s1.mp4", "/tmp/s2.mp4", "/tmp/outro.mp4"]);
    expect(result.files).toHaveLength(4);
    expect(deps.concat).toHaveBeenCalledWith(result.files, "/out.mp4");
  });

  it("renders the PREVIEW card before the title", async () => {
    const rendered: string[] = [];
    const deps: AssemblyDeps = {
      renderStep: async (step) => {
        rendered.push(step.kind === "scene" ? step.sceneId : step.kind === "brand" ? step.role : "preview");
        return "/tmp/x.mp4";
      },
      concat: vi.fn(async () => undefined),
    };

    await assembleStoryboard(deps, planAssembly({ scenes, brand, preview: true }), "/out.mp4");

    expect(rendered).toEqual(["preview", "title", "s1", "s2", "outro"]);
  });

  it("rejects an empty plan", async () => {
    const deps: AssemblyDeps = {
      renderStep: async () => "/tmp/x.mp4",
      concat: async () => undefined,
    };

    await expect(assembleStoryboard(deps, [], "/out.mp4")).rejects.toBeInstanceOf(AssemblyError);
  });

  it("does not concatenate when a step fails", async () => {
    const concat = vi.fn(async () => undefined);
    const deps: AssemblyDeps = {
      renderStep: async () => {
        throw new Error("render failed");
      },
      concat,
    };

    await expect(
      assembleStoryboard(deps, planAssembly({ scenes, brand }), "/out.mp4"),
    ).rejects.toThrow(/render failed/);
    expect(concat).not.toHaveBeenCalled();
  });

  it("concatenates into the provided output path, including a partial path", async () => {
    const concat = vi.fn(async () => undefined);
    const deps: AssemblyDeps = {
      renderStep: async (step) =>
        `/tmp/${step.kind === "scene" ? step.sceneId : step.kind === "brand" ? step.role : "preview"}.mp4`,
      concat,
    };

    const partial = "/out/final.job.partial.mp4";
    const result = await assembleStoryboard(
      deps,
      planAssembly({ scenes, brand, includeBrand: false }),
      partial,
    );

    expect(concat).toHaveBeenCalledWith(["/tmp/s1.mp4", "/tmp/s2.mp4"], partial);
    expect(result.outputPath).toBe(partial);
  });
});
