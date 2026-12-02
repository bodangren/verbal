import { describe, expect, it } from "vitest";
import { chooseCover, type ChooseCoverInput } from "./cover";

function input(overrides: Partial<ChooseCoverInput> = {}): ChooseCoverInput {
  return {
    cover: "auto",
    coverSourceSeconds: 0,
    visualOffsetSeconds: 0,
    sourceDurationSeconds: 10,
    scene: null,
    hasSceneAsset: false,
    punchedText: "fixed words",
    ...overrides,
  };
}

const slideScene = {
  visual: "slide" as const,
  template: "title",
  props: { title: "Hello" },
};

describe("chooseCover", () => {
  it("keeps the source picture with the summed start, muted and frozen", () => {
    const result = chooseCover(
      input({
        cover: "keep-picture",
        coverSourceSeconds: 2,
        visualOffsetSeconds: 0.5,
        scene: null,
      }),
    );

    expect(result).toEqual({
      cover: { kind: "source-video", sourceSeconds: 2.5, mute: true, freezeLastFrame: true },
      warning: null,
    });
  });

  it("keeps the picture when there is no scene", () => {
    const result = chooseCover(
      input({ cover: "keep-picture", coverSourceSeconds: 4, scene: null }),
    );

    expect(result.cover).toEqual({
      kind: "source-video",
      sourceSeconds: 4,
      mute: true,
      freezeLastFrame: true,
    });
    expect(result.warning).toBeNull();
  });

  it("clamps a cover start past the source end to the source", () => {
    const result = chooseCover(
      input({
        cover: "keep-picture",
        coverSourceSeconds: 9,
        visualOffsetSeconds: 5,
        sourceDurationSeconds: 10,
      }),
    );

    expect(result.cover).toEqual({
      kind: "source-video",
      sourceSeconds: 10,
      mute: true,
      freezeLastFrame: true,
    });
  });

  it("falls to a text card with a warning when keep-picture has no source", () => {
    const result = chooseCover(
      input({ cover: "keep-picture", sourceDurationSeconds: 0 }),
    );

    expect(result.cover).toEqual({ kind: "text-card", text: "fixed words" });
    expect(result.warning).toContain("source video");
  });

  it("resolves a slide scene with its template and props", () => {
    const result = chooseCover(input({ scene: slideScene, hasSceneAsset: false }));

    expect(result).toEqual({
      cover: { kind: "slide", template: "title", props: { title: "Hello" } },
      warning: null,
    });
  });

  it("clamps a cue after the cover start to zero", () => {
    const result = chooseCover(
      input({
        scene: {
          ...slideScene,
          props: { title: "Hello", card: { cueSeconds: 4.5 } },
        },
      }),
    );

    expect(result.cover).toEqual({
      kind: "slide",
      template: "title",
      props: { title: "Hello", card: { cueSeconds: 0 } },
    });
  });

  it("falls to a text card when the slide is disabled", () => {
    const result = chooseCover(
      input({ scene: { ...slideScene, disabled: true } }),
    );

    expect(result.cover).toEqual({ kind: "text-card", text: "fixed words" });
    expect(result.warning).toBeNull();
  });

  it("resolves a generated image and a generated video asset", () => {
    const image = chooseCover(
      input({
        scene: { visual: "generated-image", assetId: "asset-1" },
        hasSceneAsset: true,
      }),
    );
    expect(image.cover).toEqual({ kind: "asset", assetId: "asset-1", assetKind: "image" });
    expect(image.warning).toBeNull();

    const video = chooseCover(
      input({
        scene: { visual: "generated-video", assetId: "asset-2" },
        hasSceneAsset: true,
      }),
    );
    expect(video.cover).toEqual({ kind: "asset", assetId: "asset-2", assetKind: "video" });
    expect(video.warning).toBeNull();
  });

  it("falls to a text card with a warning when the scene asset is missing", () => {
    const result = chooseCover(
      input({
        scene: { visual: "generated-video", assetId: "asset-2" },
        hasSceneAsset: false,
      }),
    );

    expect(result.cover).toEqual({ kind: "text-card", text: "fixed words" });
    expect(result.warning).toContain("asset-2");
  });

  it("falls to a text card without a warning when there is no scene", () => {
    const result = chooseCover(input({ scene: null }));

    expect(result).toEqual({
      cover: { kind: "text-card", text: "fixed words" },
      warning: null,
    });
  });
});
