import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { createMemorySlideCache } from "./cache";
import type { AssemblyStep } from "./assemble";
import {
  createStepRenderer,
  type RenderStepDeps,
} from "./render-step";
import type { GeneratedStepMedia, SlideManifest, SlideRenderer } from "./types";
import { slideRequestHash } from "./slides";

const MANIFEST: SlideManifest = {
  frames: 10,
  fps: 10,
  width: 320,
  height: 180,
  hasAlpha: true,
  pattern: "element-%02d.png",
};

function manifestForRequest(request: {
  durationSeconds: number;
  fps: number;
  width: number;
  height: number;
}): SlideManifest {
  return {
    ...MANIFEST,
    frames: Math.max(1, Math.round(request.durationSeconds * request.fps)),
    fps: request.fps,
    width: request.width,
    height: request.height,
  };
}

function makeDeps(overrides: Partial<RenderStepDeps> = {}) {
  const renderer: SlideRenderer = {
    render: vi.fn(async (request) => manifestForRequest(request)),
  };
  const run = vi.fn(async () => undefined);

  const deps: RenderStepDeps = {
    renderer,
    cache: createMemorySlideCache("/cache"),
    run,
    workDirectory: "/tmp/work",
    ensureDirectory: vi.fn(async () => undefined),
    ensureFile: vi.fn(async () => undefined),
    geometry: { fps: 10, width: 320, height: 180 },
    speaker: { input: "/media/speaker.mp4" },
    audio: { loudnessLufs: -16 },
    scenes: new Map([["s1", { template: "bullets", props: { title: "Point" } }]]),
    codecs: { videoCodec: "mpeg4", videoArgs: ["-q:v", "5"] },
    ...overrides,
  };

  return { deps, renderer, run };
}

function argsOf(run: ReturnType<typeof vi.fn>): string[] {
  return (run.mock.calls[0]?.[1] as string[] | undefined) ?? [];
}

function argsAt(run: ReturnType<typeof vi.fn>, index: number): string[] {
  return ((run.mock.calls[index] as unknown as [string, string[]] | undefined)?.[1]) ?? [];
}

function filterOf(run: ReturnType<typeof vi.fn>): string {
  const args = argsOf(run);
  return args[args.indexOf("-filter_complex") + 1] ?? "";
}

describe("createStepRenderer", () => {
  it("writes lossless step sound, whatever the preset's codec is", async () => {
    const { deps, run } = makeDeps({
      codecs: { videoCodec: "mpeg4", audioCodec: "libopus", audioArgs: ["-b:a", "128k"] },
    });

    await createStepRenderer(deps)({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 0);

    const args = argsOf(run);
    expect(args[args.indexOf("-c:a") + 1]).toBe("flac");
    expect(args[args.indexOf("-frame_size") + 1]).toBe("1024");
    expect(args).not.toContain("128k");
    expect(args).not.toContain("192k");
    expect(args[args.indexOf("-c:v") + 1]).toBe("mpeg4");
  });

  it("renders a brand step as a full-frame title", async () => {
    const { deps, renderer, run } = makeDeps();
    const render = createStepRenderer(deps);

    const file = await render(
      { kind: "brand", role: "title", durationSeconds: 1, text: "Hello" },
      0,
    );

    expect(file).toBe("/tmp/work/step-000.mp4");
    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ template: "title", props: { title: "Hello" } }),
      expect.anything(),
    );

    const args = argsOf(run);
    expect(args).toContain("-filter_complex");
    expect(args).toContain("mpeg4");
    expect(args.join(" ")).toContain("anullsrc");
    expect(args.join(" ")).not.toContain("chromakey");
  });

  it("renders the PREVIEW card as a silent full-frame title", async () => {
    const { deps, renderer, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render(
      { kind: "preview-card", durationSeconds: 2, text: "PREVIEW — synthetic voice" },
      0,
    );

    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ template: "title", props: { title: "PREVIEW — synthetic voice" } }),
      expect.anything(),
    );
    expect(argsOf(run).join(" ")).toContain("anullsrc");
    expect(argsOf(run).join(" ")).not.toContain("chromakey");
  });

  it("renders a scene with its template and keyed speaker", async () => {
    const { deps, renderer, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 1);

    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ template: "bullets" }),
      expect.anything(),
    );
    expect(argsOf(run).join(" ")).toContain("chromakey");
  });

  it("rejects an unknown scene", async () => {
    const { deps } = makeDeps();
    const render = createStepRenderer(deps);

    await expect(
      render({ kind: "scene", sceneId: "zzz", durationSeconds: 1 }, 0),
    ).rejects.toMatchObject({ code: "missing-scene" });
  });

  it("rejects when the slide renderer fails", async () => {
    const renderer: SlideRenderer = {
      render: vi.fn(async () => {
        throw new Error("chromium crashed");
      }),
    };
    const { deps } = makeDeps({ renderer });
    const render = createStepRenderer(deps);

    await expect(
      render({ kind: "brand", role: "title", durationSeconds: 1, text: "x" }, 0),
    ).rejects.toMatchObject({ code: "slide-failed" });
  });

  it("reuses cached frames across steps with identical content", async () => {
    const { deps, renderer } = makeDeps();
    const render = createStepRenderer(deps);

    await render({ kind: "brand", role: "title", durationSeconds: 1, text: "Same" }, 0);
    await render({ kind: "brand", role: "title", durationSeconds: 1, text: "Same" }, 1);

    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  it("uses an asset image without rendering a slide", async () => {
    const { deps, renderer, run } = makeDeps({
      scenes: new Map([
        ["s1", { template: "bullets", props: { title: "Point" } }],
        ["img", { assetPath: "/project/assets/generated/abc" }],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "img", durationSeconds: 1 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    const args = argsOf(run);
    expect(args).toContain("-loop");
    expect(args).toContain("/project/assets/generated/abc");
  });

  it("cuts a source range for a talk scene", async () => {
    const { deps, renderer, run } = makeDeps({
      scenes: new Map([
        [
          "talk",
          {
            videoRange: { input: "/media/take.mp4", startSeconds: 2, durationSeconds: 3 },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "talk", durationSeconds: 3 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    const args = argsOf(run);
    expect(args).toContain("-ss");
    expect(args[args.indexOf("-ss") + 1]).toBe("2.000000");
    expect(args).toContain("/media/take.mp4");
  });

  it("adds silent audio to a talk cut when the speaker has no audio stream", async () => {
    const { deps, run } = makeDeps({
      speaker: { input: "/media/take.mp4", hasAudio: false },
      scenes: new Map([
        [
          "talk",
          {
            videoRange: { input: "/media/take.mp4", startSeconds: 2, durationSeconds: 3 },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "talk", durationSeconds: 3 }, 0);

    const args = argsOf(run);
    expect(args).toContain("anullsrc=r=48000:cl=stereo");
    expect(args).toContain("1:a:0");
  });

  it("keeps the talk cut argv free of silent audio when the speaker has audio", async () => {
    const { deps, run } = makeDeps({
      speaker: { input: "/media/take.mp4", hasAudio: true },
      scenes: new Map([
        [
          "talk",
          {
            videoRange: { input: "/media/take.mp4", startSeconds: 2, durationSeconds: 3 },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "talk", durationSeconds: 3 }, 0);

    expect(argsOf(run)).not.toContain("anullsrc=r=48000:cl=stereo");
  });

  it("composites a video asset without looping it", async () => {
    const { deps, renderer, run } = makeDeps({
      scenes: new Map([
        ["vid", { assetPath: "/project/assets/generated/clip", assetKind: "video" }],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "vid", durationSeconds: 1 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    const args = argsOf(run);
    expect(args).not.toContain("-loop");
    expect(args).toContain("/project/assets/generated/clip");
  });

  it("seeks the speaker to the scene start for a slide scene", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 30 }, 0);

    const args = argsOf(run);
    const seek = args.indexOf("-ss");
    const speakerIndex = args.indexOf("/media/speaker.mp4");

    expect(seek).toBeGreaterThanOrEqual(0);
    expect(args[seek + 1]).toBe("30.000000");
    expect(speakerIndex).toBeGreaterThan(seek);
  });

  it("seeks the speaker to the scene start for an asset scene", async () => {
    const { deps, renderer, run } = makeDeps({
      scenes: new Map([["img", { assetPath: "/project/assets/generated/abc" }]]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "img", durationSeconds: 2, startSeconds: 30 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    const args = argsOf(run);
    const seek = args.indexOf("-ss");
    const speakerIndex = args.indexOf("/media/speaker.mp4");

    expect(seek).toBeGreaterThanOrEqual(0);
    expect(args[seek + 1]).toBe("30.000000");
    expect(speakerIndex).toBeGreaterThan(seek);
  });

  it("mixes the speaker audio when the speaker has an audio stream", async () => {
    const { deps, run } = makeDeps({ speaker: { input: "/media/speaker.mp4", hasAudio: true } });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 30 }, 0);

    expect(filterOf(run)).toContain("[1:a]");
  });

  it("feeds silence instead of speaker audio when the speaker has no audio stream", async () => {
    const { deps, run } = makeDeps({ speaker: { input: "/media/speaker.mp4", hasAudio: false } });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 2, startSeconds: 30 }, 0);

    const args = argsOf(run);
    expect(filterOf(run)).not.toContain("[1:a]");
    expect(filterOf(run)).toContain("anullsrc");
    expect(args[args.indexOf("-ss") + 1]).toBe("30.000000");
  });

  it("opens the speaker without a seek when the step has no start", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 1);

    expect(argsOf(run)).not.toContain("-ss");
  });

  it("renders the slice media and composites the slide over it", async () => {
    const { deps, run } = makeDeps({
      scenes: new Map([
        [
          "s1",
          {
            template: "bullets",
            props: { title: "Point" },
            sliceMedia: {
              input: "/media/speaker.mp4",
              items: [
                { kind: "video", startSeconds: 1, endSeconds: 2 },
                { kind: "silence", durationSeconds: 0.5 },
              ],
              hasAudio: true,
            },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1.5 }, 0);

    expect(run).toHaveBeenCalledTimes(2);
    const mediaArgs = argsAt(run, 0);
    const mediaFilter = mediaArgs[mediaArgs.indexOf("-filter_complex") + 1] ?? "";
    expect(mediaFilter).toContain("trim=start=1.000000:end=2.000000");
    expect(mediaFilter).toContain("atrim=start=1.000000:end=2.000000");
    expect(mediaFilter).toContain("anullsrc=r=48000:cl=stereo:d=0.500000");
    expect(mediaFilter).toContain("concat=n=2:v=1:a=1");
    expect(mediaArgs).toContain("/media/speaker.mp4");

    const compositeArgs = argsAt(run, 1);
    expect(compositeArgs).toContain("/tmp/work/slice-media-000.mp4");
    expect(compositeArgs).not.toContain("-ss");
    const compositeFilter = compositeArgs[compositeArgs.indexOf("-filter_complex") + 1] ?? "";
    expect(compositeFilter).toContain("[1:v]");
    expect(compositeFilter).toContain("[1:a]");
  });

  it("composites a full-frame slide over its slice media", async () => {
    const { deps, run } = makeDeps({
      sceneLayout: "full-frame",
      scenes: new Map([
        [
          "s1",
          {
            template: "bullets",
            props: { title: "Point" },
            sliceMedia: {
              input: "/media/speaker.mp4",
              items: [{ kind: "video", startSeconds: 0, endSeconds: 1 }],
            },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 0);

    expect(run).toHaveBeenCalledTimes(2);
    const compositeArgs = argsAt(run, 1);
    const compositeFilter = compositeArgs[compositeArgs.indexOf("-filter_complex") + 1] ?? "";
    expect(compositeFilter).toContain("[1:a]");
    expect(compositeFilter).not.toContain("chromakey");
  });

  it("renders the slice media for an asset scene", async () => {
    const { deps, renderer, run } = makeDeps({
      scenes: new Map([
        [
          "img",
          {
            assetPath: "/project/assets/generated/abc",
            sliceMedia: {
              input: "/media/speaker.mp4",
              items: [{ kind: "video", startSeconds: 4, endSeconds: 6 }],
            },
          },
        ],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "img", durationSeconds: 2 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
    const compositeArgs = argsAt(run, 1);
    expect(compositeArgs).toContain("/tmp/work/slice-media-000.mp4");
    expect(compositeArgs).toContain("/project/assets/generated/abc");
  });

  it("passes the abort signal to the slide renderer and the composite run", async () => {
    const controller = new AbortController();
    const { deps, renderer, run } = makeDeps({ signal: controller.signal });
    const render = createStepRenderer(deps);

    await render({ kind: "brand", role: "title", durationSeconds: 1, text: "Hello" }, 0);

    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ template: "title" }),
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(run).toHaveBeenCalledWith("ffmpeg", expect.any(Array), { signal: controller.signal });
  });

  it("composites a slide in its own layout, ahead of the deps layout", async () => {
    const { deps, run } = makeDeps({
      sceneLayout: "speaker-inset",
      scenes: new Map([["s1", { template: "bullets", props: { title: "Point" }, layout: "full-frame" }]]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 0);

    expect(filterOf(run)).not.toContain("overlay");
  });

  it("keeps the inset layout for a slide that names it, over a full-frame deps layout", async () => {
    const { deps, run } = makeDeps({
      sceneLayout: "full-frame",
      scenes: new Map([["s1", { template: "bullets", props: { title: "Point" }, layout: "speaker-inset" }]]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "s1", durationSeconds: 1 }, 0);

    expect(filterOf(run)).toContain("overlay=");
  });

  it("composites an asset in its own layout", async () => {
    const { deps, run } = makeDeps({
      scenes: new Map([["img", { assetPath: "/project/assets/generated/abc", layout: "full-frame" }]]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "img", durationSeconds: 1 }, 0);

    expect(filterOf(run)).not.toContain("overlay");
  });

  it("passes the abort signal to the video-range run", async () => {
    const controller = new AbortController();
    const { deps, renderer, run } = makeDeps({
      signal: controller.signal,
      scenes: new Map([
        ["talk", { videoRange: { input: "/media/take.mp4", startSeconds: 2, durationSeconds: 3 } }],
      ]),
    });
    const render = createStepRenderer(deps);

    await render({ kind: "scene", sceneId: "talk", durationSeconds: 3 }, 0);

    expect(renderer.render).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith("ffmpeg", expect.any(Array), { signal: controller.signal });
  });
});

describe("createStepRenderer with a generated step", () => {
  const media = {
    matchedAudioPath: "/media/matched.wav",
    inSeconds: 0.4,
  };

  function generatedStep(overrides: Partial<GeneratedStepMedia> = {}): Extract<AssemblyStep, { kind: "generated" }> {
    return {
      kind: "generated" as const,
      stepId: "gen-0",
      durationSeconds: 1.2,
      media: {
        ...media,
        cover: {
          kind: "source-video" as const,
          sourceSeconds: 2,
          mute: true as const,
          freezeLastFrame: true as const,
        },
        sourcePath: "/media/source.mp4",
        sourceDurationSeconds: 10,
        ...overrides,
      },
    };
  }

  it("plays the matched audio over the muted frozen source picture", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    const file = await render(generatedStep(), 0);

    expect(file).toBe("/tmp/work/step-000.mp4");
    const args = argsOf(run);
    expect(args).toContain("/media/source.mp4");
    expect(args).toContain("/media/matched.wav");
    const filter = filterOf(run);
    expect(filter).toContain("[1:a]atrim=start=0.400000:end=1.600000");
    expect(filter).toContain("[0:v]trim=start=2.000000");
    expect(filter).not.toContain("[0:a]");
  });

  it("refuses a keep-picture step without the source video", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    await expect(render(generatedStep({ sourcePath: undefined }), 0)).rejects.toMatchObject({
      code: "missing-scene",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("renders a text card through the title slide", async () => {
    const { deps, renderer, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render(
      generatedStep({ cover: { kind: "text-card", text: "fixed words" }, sourcePath: undefined }),
      0,
    );

    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ template: "title", props: { title: "fixed words" } }),
      expect.anything(),
    );
    const args = argsOf(run);
    expect(args).toContain("/media/matched.wav");
    expect(args).toContain("-framerate");
  });

  it("renders a moving cover through the whole item and selects the fragment offset without changing matched gain", async () => {
    const { deps, renderer, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render(
      generatedStep({
        cover: { kind: "slide", template: "bullets", props: { title: "Moving" } },
        sourcePath: undefined,
        visualOffsetSeconds: 0.5,
      }),
      0,
    );
    await render(
      generatedStep({
        cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
        sourcePath: undefined,
      }),
      1,
    );

    expect(renderer.render).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 1.7 }),
      expect.anything(),
    );
    expect(filterOf(run)).toContain("[0:v]trim=start=0.500000:end=1.700000");
    expect(filterOf(run)).not.toContain("loudnorm");
  });

  it("uses one whole-cover duration for fragments split by a scene edge or a cut", async () => {
    const fragments = [
      generatedStep({
        cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
        sourcePath: undefined,
        coverDurationSeconds: 4,
        visualOffsetSeconds: 0,
      }),
      generatedStep({
        cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
        sourcePath: undefined,
        coverDurationSeconds: 4,
        visualOffsetSeconds: 1,
      }),
    ];
    const requests: number[] = [];
    const renderer: SlideRenderer = {
      render: vi.fn(async (request) => {
        requests.push(request.durationSeconds);
        return manifestForRequest(request);
      }),
    };
    const { deps, run } = makeDeps({ renderer });
    const render = createStepRenderer(deps);
    const first = fragments[0];
    const second = fragments[1];
    if (first === undefined || second === undefined) throw new Error("two cover fragments are required");
    await render(first, 0);
    await render(second, 1);
    expect(requests).toEqual([4]);
    expect(filterOf(run)).toContain("[0:v]trim=start=0.000000:end=1.200000");
    expect(argsAt(run, 1).join(" ")).toContain(
      "[0:v]trim=start=1.000000:end=2.200000",
    );
    expect(renderer.render).toHaveBeenCalledTimes(1);
  });

  it("verifies every cached frame input before rendering a generated step", async () => {
    const { deps } = makeDeps();
    const render = createStepRenderer(deps);
    await render(
      generatedStep({
        cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
        sourcePath: undefined,
      }),
      0,
    );
    await render(
      generatedStep({
        cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
        sourcePath: undefined,
      }),
      1,
    );
    const ensured = (deps.ensureFile as ReturnType<typeof vi.fn>).mock.calls.map(
      ([file]) => file,
    );
    expect(ensured).toHaveLength(12);
    expect(ensured.map((file) => path.basename(file))).toEqual(
      Array.from({ length: 12 }, (_, frame) =>
        `element-${String(frame).padStart(2, "0")}.png`,
      ),
    );
    expect(new Set(ensured.map((file) => path.dirname(file))).size).toBe(1);
  });

  it("rejects a cached frame manifest with fewer frames than the slide plan", async () => {
    const { deps, renderer, run } = makeDeps();
    const step = generatedStep({
      cover: { kind: "slide", template: "crime-a", props: { title: "Opening" } },
      sourcePath: undefined,
      coverDurationSeconds: 4,
    });
    const request = {
      sceneId: step.stepId,
      template: "crime-a",
      props: { title: "Opening" },
      durationSeconds: 4,
      fps: 10,
      width: 320,
      height: 180,
    };
    await deps.cache.writeManifest(slideRequestHash(request), { ...MANIFEST, frames: 39 });

    await expect(createStepRenderer(deps)(step, 0)).rejects.toMatchObject({
      code: "slide-failed",
    });
    expect(renderer.render).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("loops a video scene asset for the run", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    await render(
      generatedStep({
        cover: { kind: "asset", assetId: "asset-2", assetKind: "video" },
        sourcePath: undefined,
        coverAssetPath: "/media/cover.mp4",
        visualOffsetSeconds: 0.6,
      }),
      0,
    );

    const args = argsOf(run);
    expect(args).toContain("-stream_loop");
    expect(args).toContain("/media/cover.mp4");
    expect(filterOf(run)).toContain("[1:a]atrim=start=0.400000:end=1.600000");
    expect(filterOf(run)).toContain("[0:v]trim=start=0.600000:end=1.800000");
  });

  it("refuses an asset cover without its file", async () => {
    const { deps, run } = makeDeps();
    const render = createStepRenderer(deps);

    await expect(
      render(
        generatedStep({
          cover: { kind: "asset", assetId: "asset-2", assetKind: "image" },
          sourcePath: undefined,
        }),
        0,
      ),
    ).rejects.toMatchObject({ code: "missing-scene" });
    expect(run).not.toHaveBeenCalled();
  });
});
