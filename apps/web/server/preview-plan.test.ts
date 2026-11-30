import { describe, expect, it } from "vitest";
import { planPreviewBeats, PreviewPlanError } from "./preview-plan";

const base = {
  language: "en" as const,
  voiceId: "voice-1",
  providerId: "fake" as const,
  settings: {},
};

function beats(texts: readonly string[], overrides: Record<number, Record<string, unknown>> = {}) {
  return texts.map((text, index) => ({
    beatId: `b${index}`,
    text,
    ...(overrides[index] === undefined ? {} : { settings: overrides[index] }),
  }));
}

function planError(run: () => unknown): PreviewPlanError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(PreviewPlanError);
    return error as PreviewPlanError;
  }
  throw new Error("expected a PreviewPlanError");
}

describe("preview plan", () => {
  it("makes one part per distinct text and settings and keeps repeated beats on one part", () => {
    const plan = planPreviewBeats({ ...base, beats: beats(["Hello.", "Hello.", "World."]) });

    expect(plan.beats).toHaveLength(3);
    expect(plan.beats.map((beat) => beat.beatId)).toEqual(["b0", "b1", "b2"]);
    expect(plan.beats[0]).toMatchObject({ text: "Hello.", characters: 6, words: 1 });
    expect(plan.parts).toHaveLength(2);
    expect(plan.beatRows).toHaveLength(3);
    expect(plan.beatRows[0]?.requestKey).toBe(plan.beatRows[1]?.requestKey);
    expect(plan.beatRows[2]?.requestKey).toBe(plan.parts[1]?.requestKey);
    expect(plan.parts[0]?.characters).toBe(6);
    expect(plan.parts[0]?.firstOrdinal).toBe(0);
    expect(plan.parts[1]?.firstOrdinal).toBe(2);
    expect(new Set(plan.parts.map((part) => part.requestKey)).size).toBe(2);
  });

  it("puts per-beat speed and emotion overrides into the request key", () => {
    const withSpeed = planPreviewBeats({
      ...base,
      beats: beats(["Hello.", "Hello."], { 1: { speed: 1.25 } }),
    });
    const withEmotion = planPreviewBeats({
      ...base,
      beats: beats(["Hello.", "Hello."], { 1: { emotion: "calm" } }),
    });

    expect(withSpeed.parts).toHaveLength(2);
    expect(withEmotion.parts).toHaveLength(2);
    expect(withSpeed.parts[0]?.requestKey).not.toBe(withSpeed.parts[1]?.requestKey);
    expect(withEmotion.parts[0]?.requestKey).not.toBe(withEmotion.parts[1]?.requestKey);
    expect(JSON.parse(withEmotion.parts[1]!.settingsJson)).toMatchObject({ emotion: "calm" });
  });

  it("distinguishes Thai and English beat text in the key", () => {
    const thai = planPreviewBeats({
      ...base,
      language: "th",
      beats: [{ beatId: "b0", text: "สวัสดีครับ" }],
    });
    const english = planPreviewBeats({
      ...base,
      beats: [{ beatId: "b0", text: "Hello." }],
    });
    const sameTextOtherLanguage = planPreviewBeats({
      ...base,
      language: "th",
      beats: [{ beatId: "b0", text: "Hello." }],
    });

    expect(thai.parts[0]?.requestKey).not.toBe(english.parts[0]?.requestKey);
    expect(english.parts[0]?.requestKey).not.toBe(sameTextOtherLanguage.parts[0]?.requestKey);
    expect(thai.beats[0]?.words).toBeGreaterThan(0);
  });

  it("rejects a beat with no text in one sentence", () => {
    const error = planError(() =>
      planPreviewBeats({
        ...base,
        beats: [
          { beatId: "b0", text: "Hello." },
          { beatId: "b1", text: "   " },
        ],
      }),
    );

    expect(error.code).toBe("empty-text");
    expect(error.status).toBe(422);
    expect(error.message).toMatch(/^Beat b1 has no text to speak\.$/);
  });

  it("refuses a beat over 25 words and names its id", () => {
    const long = Array.from({ length: 26 }, (_, index) => `word${index}`).join(" ");
    const error = planError(() =>
      planPreviewBeats({
        ...base,
        beats: [
          { beatId: "b0", text: "Hello." },
          { beatId: "b7", text: long },
        ],
      }),
    );

    expect(error.code).toBe("limit-words");
    expect(error.status).toBe(422);
    expect(error.message).toContain("b7");
  });

  it("refuses more than one sentence in a beat", () => {
    const error = planError(() =>
      planPreviewBeats({ ...base, beats: [{ beatId: "b0", text: "One. Two." }] }),
    );
    expect(error.code).toBe("limit-sentences");
    expect(error.status).toBe(422);
  });

  it("refuses a beat override outside speed and emotion", () => {
    const error = planError(() =>
      planPreviewBeats({
        ...base,
        beats: [{ beatId: "b0", text: "Hello.", settings: { volume: 2 } }],
      }),
    );
    expect(error.code).toBe("invalid-request");
  });

  it("refuses an empty snapshot", () => {
    const error = planError(() => planPreviewBeats({ ...base, beats: [] }));
    expect(error.code).toBe("empty-script");
    expect(error.status).toBe(422);
  });

  it("plans 40 ordered beats", () => {
    const texts = Array.from({ length: 40 }, (_, index) => `Beat ${index} speaks.`);
    const plan = planPreviewBeats({ ...base, beats: beats(texts) });

    expect(plan.beats).toHaveLength(40);
    expect(plan.parts).toHaveLength(40);
    expect(plan.beatRows.map((row) => row.ordinal)).toEqual(
      Array.from({ length: 40 }, (_, index) => index),
    );
    expect(plan.beatRows[39]?.beatId).toBe("b39");
  });
});
