import { describe, expect, it } from "vitest";
import type { BrandKit } from "./brand";
import {
  buildProvenanceManifest,
  isVerbalProvenance,
  serializeProvenance,
  type ProvenanceManifest,
} from "./provenance";

const brand: BrandKit = {
  title: { text: "Title" },
  outro: { text: "Outro" },
  contact: { name: "Name" },
  lowerThird: { name: "Name" },
  loudnessLufs: -16,
};

const scenes = [
  { sceneId: "s1", template: "title", hash: "abc" },
  { sceneId: "s2", template: "bullets", hash: "def" },
];

describe("buildProvenanceManifest", () => {
  it("records the output, brand, and scenes", () => {
    const manifest = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: brand,
      scenes,
    });

    expect(manifest).toMatchObject({
      schemaVersion: 1,
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      scenes,
    });
    expect(manifest.brandKitHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for identical inputs", () => {
    const input = {
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: brand,
      scenes,
    };

    expect(buildProvenanceManifest(input)).toEqual(buildProvenanceManifest(input));
  });

  it("changes when the brand kit changes", () => {
    const first = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: brand,
      scenes,
    });
    const second = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: { ...brand, loudnessLufs: -23 },
      scenes,
    });

    expect(first.brandKitHash).not.toBe(second.brandKitHash);
  });

  it("includes music provenance when present", () => {
    const manifest = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: { ...brand, music: { assetPath: "assets/music.mp3", volume: 0.25 } },
      scenes,
    });

    expect(manifest.music?.assetPath).toBe("assets/music.mp3");
    expect(manifest.music?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("records the PREVIEW label and context for a synthetic-voice export", () => {
    const manifest = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/preview-abc123.mp4",
      brandKit: brand,
      scenes,
      preview: {
        label: "PREVIEW — synthetic voice",
        sourceId: "src_preview",
        scriptRevision: "a".repeat(64),
        pointerIdentity: "b".repeat(64),
        storyboardVersion: "c".repeat(64),
      },
    });

    expect(manifest.preview).toBe(true);
    expect(manifest.previewLabel).toBe("PREVIEW — synthetic voice");
    expect(manifest.previewContext).toMatchObject({
      sourceId: "src_preview",
      scriptRevision: "a".repeat(64),
      pointerIdentity: "b".repeat(64),
      storyboardVersion: "c".repeat(64),
    });
  });

  it("leaves a recording manifest without preview fields", () => {
    const manifest = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: brand,
      scenes,
    });

    expect(manifest.preview).toBeUndefined();
    expect(manifest.previewLabel).toBeUndefined();
    expect(manifest.previewContext).toBeUndefined();
  });

  it("serialises with a newline", () => {
    const manifest = buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/final.mp4",
      brandKit: brand,
      scenes,
    });

    expect(serializeProvenance(manifest).endsWith("\n")).toBe(true);
  });
});

describe("isVerbalProvenance", () => {
  const full = (): ProvenanceManifest => ({
    ...buildProvenanceManifest({
      createdAt: "2026-11-20T00:00:00.000Z",
      outputPath: "/out/film.mp4",
      brandKit: { ...brand, music: { assetPath: "assets/music.mp3", volume: 0.25 } },
      scenes: [{ sceneId: "s1", template: "title", assetId: "a1", hash: "h1" }],
      preview: {
        label: "PREVIEW",
        sourceId: "src_1",
        scriptRevision: "1",
        pointerIdentity: "p",
        storyboardVersion: "v1",
      },
    }),
    droppedCues: [{ sceneId: "s1", path: ".items[0].cueWordId", reason: "unknown-cue-word" }],
    coverWarnings: ["The picture is missing."],
  });

  it("takes the text of a manifest with each field", () => {
    expect(isVerbalProvenance(serializeProvenance(full()))).toBe(true);
  });

  it.each(["", "music", "previewContext", "scenes", "droppedCues"])(
    "refuses one more field in %s",
    (place) => {
      const manifest = JSON.parse(serializeProvenance(full())) as Record<string, unknown>;
      const found = place === "" ? manifest : manifest[place];
      const object = (Array.isArray(found) ? found[0] : found) as Record<string, unknown>;
      object["added"] = "x";

      expect(isVerbalProvenance(`${JSON.stringify(manifest, null, 2)}\n`)).toBe(false);
    },
  );

  it("refuses a writer that adds a field, at the type and in the file", () => {
    const wrong: ProvenanceManifest = {
      ...full(),
      // @ts-expect-error: a writer cannot add a field that the check does not know.
      added: true,
    };

    expect(isVerbalProvenance(serializeProvenance(wrong))).toBe(false);
  });

  it("refuses a manifest with no scene", () => {
    expect(isVerbalProvenance(serializeProvenance({ ...full(), scenes: [] }))).toBe(false);
  });

  it("takes a manifest with the same fields in another order", () => {
    const { schemaVersion, ...rest } = full();
    const content = serializeProvenance({ ...rest, schemaVersion });

    expect(content).not.toBe(serializeProvenance(full()));
    expect(isVerbalProvenance(content)).toBe(true);
  });
});
