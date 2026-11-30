import { describe, expect, it } from "vitest";
import { STORYBOARD_SCHEMA_VERSION, StoryboardError, effectiveVisual, type Scene } from "./types";
import { parseStoryboard, serializeStoryboard } from "./parse";

function scene(overrides: Partial<Scene> = {}): Scene {
  return {
    id: "s1",
    anchor: { kind: "words", sourceId: "", transcriptVersion: 0, startWordId: "w0", endWordId: "w2" },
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

describe("storyboard schema 2", () => {
  function beatDocument(anchor: Record<string, unknown>, flags: Record<string, unknown> = {}) {
    return JSON.stringify({
      schemaVersion: 2,
      scenes: [
        {
          id: "s1",
          anchor,
          visual: "talk",
          layer: "full-frame",
          ...flags,
        },
      ],
    });
  }

  const beatAnchor = {
    kind: "beats",
    scriptRevision: "script-3",
    startBeatId: "b0",
    endBeatId: "b1",
    startTokenIndex: 1,
    endTokenIndex: 2,
  };

  it("parses a schema 1 scene into an unbound word anchor", () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      scenes: [
        { id: "s1", anchor: { startWordId: "w0", endWordId: "w2" }, visual: "talk", layer: "full-frame" },
      ],
    });

    expect(parseStoryboard(raw).scenes[0]?.anchor).toEqual({
      kind: "words",
      sourceId: "",
      transcriptVersion: 0,
      startWordId: "w0",
      endWordId: "w2",
    });
  });

  it("parses a stale word id in schema 1 without a transcript lookup", () => {
    const raw = JSON.stringify({
      schemaVersion: 1,
      scenes: [
        { id: "s1", anchor: { startWordId: "gone", endWordId: "gone" }, visual: "talk", layer: "full-frame" },
      ],
    });

    expect(parseStoryboard(raw).scenes[0]?.anchor).toMatchObject({
      kind: "words",
      startWordId: "gone",
      endWordId: "gone",
    });
  });

  it("round-trips a beat anchor and preserves the lock and disabled flags", () => {
    const parsed = parseStoryboard(
      beatDocument(beatAnchor, { locked: true, disabled: false }),
    );

    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.scenes[0]).toMatchObject({
      anchor: beatAnchor,
      locked: true,
      disabled: false,
    });
    expect(parseStoryboard(serializeStoryboard(parsed))).toEqual(parsed);
  });

  it("leaves an absent token index absent instead of inventing a default", () => {
    const parsed = parseStoryboard(
      beatDocument({ kind: "beats", scriptRevision: "r1", startBeatId: "b0", endBeatId: "b0" }),
    );
    const anchor = parsed.scenes[0]?.anchor as Record<string, unknown>;

    expect(Object.hasOwn(anchor, "startTokenIndex")).toBe(false);
    expect(Object.hasOwn(anchor, "endTokenIndex")).toBe(false);
  });

  it.each([-1, 1.5, "2", null])("refuses the token index %s", (index) => {
    expect(() =>
      parseStoryboard(
        beatDocument({
          ...beatAnchor,
          startTokenIndex: index,
          endTokenIndex: 2,
        }),
      ),
    ).toThrow(StoryboardError);
    expect(() =>
      parseStoryboard(
        beatDocument({
          ...beatAnchor,
          startTokenIndex: 0,
          endTokenIndex: index,
        }),
      ),
    ).toThrow(StoryboardError);
  });

  it("refuses reversed token bounds inside one beat", () => {
    expect(() =>
      parseStoryboard(
        beatDocument({
          ...beatAnchor,
          startBeatId: "b0",
          endBeatId: "b0",
          startTokenIndex: 3,
          endTokenIndex: 1,
        }),
      ),
    ).toThrow(/invalid-anchor|reversed/i);
  });

  it("leaves cross-beat order to the resolver", () => {
    expect(() =>
      parseStoryboard(
        beatDocument({
          ...beatAnchor,
          startBeatId: "b1",
          endBeatId: "b0",
          startTokenIndex: 5,
          endTokenIndex: 0,
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a newer schema version", () => {
    expect(() => parseStoryboard(JSON.stringify({ schemaVersion: 3, scenes: [] }))).toThrow(
      /newer/i,
    );
  });

  it("keeps a schema 1 document at schema 1 when parsed", () => {
    const parsed = parseStoryboard(
      JSON.stringify({
        schemaVersion: 1,
        scenes: [
          { id: "s1", anchor: { startWordId: "w0", endWordId: "w1" }, visual: "talk", layer: "full-frame" },
        ],
      }),
    );

    expect(parsed.schemaVersion).toBe(1);
  });
});
