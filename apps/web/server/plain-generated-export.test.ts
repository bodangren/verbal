import { describe, expect, it } from "vitest";
import { ExportError } from "@verbal/media";
import type { TimelineItem } from "@verbal/media";
import { planPlainGeneratedSteps } from "./plain-generated-export";

const MATCHED = { "asset-sha": "/media/matched.wav" };

function video(startSeconds: number, endSeconds: number): TimelineItem {
  return { kind: "video", startSeconds, endSeconds };
}

function generated(itemId: string): TimelineItem {
  return {
    kind: "generated",
    itemId,
    assetId: "asset-sha",
    inSeconds: 0.5,
    durationSeconds: 1.2,
    cover: { kind: "text-card", text: "fixed" },
    visualOffsetSeconds: 0.5,
  };
}

describe("planPlainGeneratedSteps", () => {
  it("splits source and generated runs into steps in order", () => {
    const { steps, scenes } = planPlainGeneratedSteps(
      [video(0, 1), generated("g"), video(1, 2)],
      MATCHED,
      "/media/source.mp4",
      10,
    );

    expect(steps.map((step) => step.kind)).toEqual(["scene", "generated", "scene"]);
    const middle = steps[1];
    expect(middle?.kind).toBe("generated");
    if (middle?.kind !== "generated") throw new Error("expected a generated step");
    expect(middle.durationSeconds).toBe(1.2);
    expect(middle.media).toMatchObject({
      matchedAudioPath: "/media/matched.wav",
      inSeconds: 0.5,
      cover: { kind: "text-card", text: "fixed" },
    });
    expect(scenes.get(middle.stepId)?.generated).toEqual(middle.media);
  });

  it("keeps a keep-picture cover on the muted source video", () => {
    const keep: TimelineItem = {
      kind: "generated",
      itemId: "g",
      assetId: "asset-sha",
      inSeconds: 0,
      durationSeconds: 1.2,
      cover: { kind: "source-video", sourceSeconds: 8, mute: true, freezeLastFrame: true },
      visualOffsetSeconds: 0.5,
    };
    const { steps } = planPlainGeneratedSteps([keep], MATCHED, "/media/source.mp4", 6);

    const only = steps[0];
    expect(only?.kind).toBe("generated");
    if (only?.kind !== "generated") throw new Error("expected a generated step");
    expect(only.media).toMatchObject({
      matchedAudioPath: "/media/matched.wav",
      sourcePath: "/media/source.mp4",
      sourceDurationSeconds: 6,
      cover: { kind: "source-video", sourceSeconds: 8 },
    });
  });

  it("refuses a missing matched file and an empty timeline", () => {
    expect(() => planPlainGeneratedSteps([generated("g")], {}, "/media/source.mp4", 6)).toThrow(
      ExportError,
    );
    expect(() => planPlainGeneratedSteps([], MATCHED, "/media/source.mp4", 6)).toThrow(
      ExportError,
    );
  });
});
