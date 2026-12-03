import { describe, expect, it } from "vitest";
import { selectSpeechProvider } from "./speech-provider";

describe("selectSpeechProvider fake fail texts", () => {
  it("does not fail without the fail-text env", async () => {
    const provider = selectSpeechProvider({ SPEECH_PROVIDER: "fake" } as unknown as NodeJS.ProcessEnv);
    expect(provider.id).toBe("fake");
    const result = await provider.synthesize({
      text: "plain text",
      voiceId: "v",
      language: "en",
    });
    expect(result.durationSeconds).toBeGreaterThan(0);
  });

  it("fails a matching text once through the selected fake", async () => {
    const provider = selectSpeechProvider({
      SPEECH_PROVIDER: "fake",
      SPEECH_FAKE_FAIL_TEXT: "e2e-fail-once-fragment",
    } as unknown as NodeJS.ProcessEnv);
    const request = { text: "speak e2e-fail-once-fragment now", voiceId: "v", language: "en" as const };
    await expect(provider.synthesize(request)).rejects.toMatchObject({ code: "request-failed" });
    const retry = await provider.synthesize(request);
    expect(retry.durationSeconds).toBeGreaterThan(0);
  });
});
