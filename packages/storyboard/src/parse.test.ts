import { describe, expect, it } from "vitest";
import { STORYBOARD_SCHEMA_VERSION, StoryboardError, effectiveVisual, type Scene } from "./types";
import { parseStoryboard, serializeStoryboard } from "./parse";

function scene(overrides: Partial<Scene> = {}): Scene {
  return {
    id: "s1",
    anchor: { startWordId: "w0", endWordId: "w2" },
    visual: "slide",
    layer: "full-frame",
    template: "title",
    ...overrides,
  };
}

function documentOf(scenes: Scene[]): unknown {
  return { schemaVersion: STORYBOARD_SCHEMA_VERSION, scenes };
}

describe("parseStoryboard", () => {
  it("parses a valid document", () => {
    const parsed = parseStoryboard(JSON.stringify(documentOf([scene()])));

    expect(parsed.scenes).toHaveLength(1);
    expect(parsed.scenes[0]).toEqual(scene());
  });

  it("round-trips through serialisation", () => {
    const parsed = parseStoryboard(JSON.stringify(documentOf([scene(), scene({ id: "s2" })])));

    expect(parseStoryboard(serializeStoryboard(parsed))).toEqual(parsed);
  });

  it("round-trips locked and disabled flags, including false", () => {
    const document = documentOf([
      scene({ locked: true, disabled: true }),
      scene({ id: "s2", locked: false, disabled: false }),
    ]);
    const parsed = parseStoryboard(JSON.stringify(document));

    expect(parsed.scenes[0]).toMatchObject({ locked: true, disabled: true });
    expect(parsed.scenes[1]).toMatchObject({ locked: false, disabled: false });
    expect(parseStoryboard(serializeStoryboard(parsed))).toEqual(parsed);
  });

  it("rejects a nonboolean locked or disabled flag", () => {
    for (const value of ["yes", 1, null]) {
      expect(() =>
        parseStoryboard(JSON.stringify(documentOf([{ ...scene(), locked: value as never }]))),
      ).toThrow(/locked must be a boolean/i);
      expect(() =>
        parseStoryboard(JSON.stringify(documentOf([{ ...scene(), disabled: value as never }]))),
      ).toThrow(/disabled must be a boolean/i);
    }
  });

  it("treats a disabled scene as talk for the effective visual", () => {
    expect(effectiveVisual(scene({ disabled: true }))).toBe("talk");
    expect(effectiveVisual(scene())).toBe("slide");
    expect(effectiveVisual(scene({ disabled: false }))).toBe("slide");
  });

  it("rejects invalid JSON", () => {
    expect(() => parseStoryboard("{nope")).toThrow(StoryboardError);
  });

  it("rejects a newer schema version", () => {
    const raw = JSON.stringify({
      schemaVersion: STORYBOARD_SCHEMA_VERSION + 1,
      scenes: [scene()],
    });

    expect(() => parseStoryboard(raw)).toThrow(/newer/i);
  });

  it("rejects duplicate scene ids", () => {
    const raw = JSON.stringify(documentOf([scene(), scene()]));

    expect(() => parseStoryboard(raw)).toThrow(/duplicate/i);
  });

  it("rejects a scene id in the reserved internal prefix", () => {
    const raw = JSON.stringify(documentOf([scene({ id: "__talk-piece-1" })]));

    expect(() => parseStoryboard(raw)).toThrow(/__talk-piece-1/);
  });

  it("rejects an unknown visual kind", () => {
    const raw = JSON.stringify(documentOf([scene({ visual: "hologram" as never })]));

    expect(() => parseStoryboard(raw)).toThrow(StoryboardError);
  });

  it("rejects an incomplete anchor", () => {
    const raw = JSON.stringify(documentOf([scene({ anchor: { startWordId: "w0" } as never })]));

    expect(() => parseStoryboard(raw)).toThrow(StoryboardError);
  });

  it("requires an asset for a static scene", () => {
    const raw = JSON.stringify(documentOf([scene({ visual: "static", template: undefined })]));

    expect(() => parseStoryboard(raw)).toThrow(/asset/i);
  });

  it("requires a template or asset for a slide", () => {
    const raw = JSON.stringify(
      documentOf([scene({ visual: "slide", template: undefined, assetId: undefined })]),
    );

    expect(() => parseStoryboard(raw)).toThrow(/template|asset/i);
  });

  it("accepts a generated asset id in SHA-256 hex form", () => {
    const assetId = "a".repeat(64);
    const raw = JSON.stringify(
      documentOf([scene({ visual: "generated-image", template: undefined, assetId })]),
    );

    expect(parseStoryboard(raw).scenes[0]?.assetId).toBe(assetId);
  });

  it.each(["../x", "a/b", "asset-1", "A".repeat(64), "a".repeat(63), "g".repeat(64)])(
    "rejects the asset id %s",
    (assetId) => {
      const raw = JSON.stringify(
        documentOf([
          scene({ id: "hero", visual: "generated-image", template: undefined, assetId }),
        ]),
      );

      expect(() => parseStoryboard(raw)).toThrow(/scene hero: assetId/);
    },
  );

  it("allows a talk scene without a template", () => {
    const raw = JSON.stringify(documentOf([scene({ visual: "talk", template: undefined })]));

    expect(parseStoryboard(raw).scenes[0]?.visual).toBe("talk");
  });
});
