import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AiError,
  buildSpeechDecodeArgs,
  createFakeSpeechProvider,
  createMiniMaxSpeechProvider,
  parseMiniMaxSpeechResponse,
  readWavFormat,
  type FetchLike,
  type SpeechLanguage,
  type SpeechPricing,
  type SpeechRequest,
} from "./index";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "speech", "__fixtures__");

type FixtureWord = {
  word: string;
  word_begin: number;
  word_end: number;
  time_begin: number;
  time_end: number;
};

type FixtureSegment = {
  text: string;
  text_begin: number;
  text_end: number;
  time_begin: number;
  time_end: number;
  timestamped_words: FixtureWord[];
};

type Fixture = {
  data: {
    audio?: string;
    status: number;
    subtitles?: FixtureSegment[];
  };
  extra_info: {
    audio_length?: number;
    usage_characters?: number;
    usage_voice_count?: number;
    [key: string]: unknown;
  };
  trace_id?: string;
  base_resp: {
    status_code: number;
    status_msg: string;
  };
};

function readFixture(name: "en" | "th"): Fixture {
  return JSON.parse(readFileSync(path.join(FIXTURE, `${name}-final.json`), "utf8")) as Fixture;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function sse(...packets: unknown[]): string {
  return packets.map((packet) => `data: ${JSON.stringify(packet)}\r\n\r\n`).join("");
}

type FetchCall = { url: string; init?: RequestInit };

function sseFetch(raw: string, status = 200) {
  const calls: FetchCall[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(raw, {
      status,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  return { fn, calls };
}

function decoderFor(name: "en" | "th", durationSeconds: number) {
  const wav = new Uint8Array(readFileSync(path.join(FIXTURE, `${name}.wav`)));
  return {
    wav,
    fn: async () => ({ data: wav, durationSeconds }),
  };
}

function makeProvider(
  raw: string,
  options: {
    decode?: (mp3: Uint8Array) => Promise<{ data: Uint8Array; durationSeconds: number }>;
    model?: string;
    status?: number;
  } = {},
) {
  const response = sseFetch(raw, options.status ?? 200);
  const provider = createMiniMaxSpeechProvider({
    apiKey: "test-key",
    ...(options.model === undefined ? {} : { model: options.model }),
    fetch: response.fn,
    decode: options.decode ?? decoderFor("en", 1.2).fn,
  });
  return { provider, response };
}

const enRequest: SpeechRequest = {
  text: "Hello from the test.",
  voiceId: "voice-1",
  language: "en",
};

const thRequest: SpeechRequest = {
  text: "สวัสดีครับ",
  voiceId: "voice-1",
  language: "th",
};

const pricing: SpeechPricing = {
  currency: "USD",
  revision: 3,
  usdPerCharacter: 0.0001,
  firstUseFeeUsd: 0.01,
};

function bodyOf(call: FetchCall | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init?.body)) as Record<string, unknown>;
}

async function rejectionFor(
  packet: unknown,
  options: {
    decode?: (mp3: Uint8Array) => Promise<{ data: Uint8Array; durationSeconds: number }>;
    request?: SpeechRequest;
  } = {},
): Promise<AiError> {
  const { provider } = makeProvider(sse(packet), { decode: options.decode });
  const error = await provider
    .synthesize(options.request ?? enRequest)
    .then(() => null)
    .catch((value: unknown) => value);
  expect(error).toBeInstanceOf(AiError);
  return error as AiError;
}

function hasBinary(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasBinary("ffmpeg") && hasBinary("ffprobe");

describe("MiniMax speech request", () => {
  it("refuses to construct without a key", () => {
    expect(() => createMiniMaxSpeechProvider({ apiKey: "" })).toThrow(AiError);
  });

  it("has the minimax provider id", () => {
    expect(createMiniMaxSpeechProvider({ apiKey: "k" }).id).toBe("minimax");
  });

  it("posts the documented English body with every request setting", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    const result = await provider.synthesize(enRequest);

    const call = response.calls[0];
    expect(call?.url).toBe("https://api.minimax.io/v1/t2a_v2");
    expect(call?.init?.method).toBe("POST");
    const headers = new Headers(call?.init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer test-key");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(bodyOf(call)).toEqual({
      model: "speech-2.8-hd",
      text: "Hello from the test.",
      stream: true,
      stream_options: { exclude_aggregated_audio: false },
      language_boost: "English",
      voice_setting: { voice_id: "voice-1", speed: 1, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 44100, bitrate: 128000, format: "mp3", channel: 1 },
      subtitle_enable: true,
      subtitle_type: "word",
    });
    expect(result.settings).toEqual({
      model: "speech-2.8-hd",
      speed: 1,
      volume: 1,
      pitch: 0,
    });
    expect("emotion" in result.settings).toBe(false);
  });

  it("maps Thai to language_boost Thai", async () => {
    const { provider, response } = makeProvider(sse(readFixture("th")), {
      decode: decoderFor("th", 1.5).fn,
    });

    await provider.synthesize(thRequest);

    expect(bodyOf(response.calls[0])).toMatchObject({ language_boost: "Thai" });
  });

  it("adds resolved settings and emotion only when set", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")), {
      model: "speech-2.6-hd",
    });

    const result = await provider.synthesize({
      ...enRequest,
      settings: { speed: 1.25, volume: 2, pitch: 3, emotion: "calm" },
    });

    expect(bodyOf(response.calls[0])).toMatchObject({
      model: "speech-2.6-hd",
      voice_setting: {
        voice_id: "voice-1",
        speed: 1.25,
        vol: 2,
        pitch: 3,
        emotion: "calm",
      },
    });
    expect(result.settings).toEqual({
      model: "speech-2.6-hd",
      speed: 1.25,
      volume: 2,
      pitch: 3,
      emotion: "calm",
    });
  });

  it("trims the text and sends NFC", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    await provider.synthesize({ ...enRequest, text: "  e\u0301  " });

    expect(bodyOf(response.calls[0])?.text).toBe("é");
  });

  it("accepts 9,999 code points and refuses 10,000", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    await provider.synthesize({ ...enRequest, text: "😀".repeat(9999) });
    expect(bodyOf(response.calls[0])?.text).toBe("😀".repeat(9999));

    const calls = response.calls.length;
    await expect(
      provider.synthesize({ ...enRequest, text: "😀".repeat(10000) }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(response.calls).toHaveLength(calls);
  });

  it("refuses empty text and a language of auto before any fetch", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    await expect(provider.synthesize({ ...enRequest, text: "  " })).rejects.toMatchObject({
      code: "invalid-request",
    });
    await expect(
      provider.synthesize({ ...enRequest, language: "auto" as SpeechLanguage }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    await expect(provider.synthesize({ ...enRequest, voiceId: " " })).rejects.toMatchObject({
      code: "invalid-request",
    });
    expect(response.calls).toHaveLength(0);
  });

  it.each([
    { speed: 0.49 },
    { speed: 2.01 },
    { volume: 0 },
    { volume: 10.01 },
    { pitch: -12.01 },
    { pitch: 12.01 },
  ])("refuses out-of-range settings %o before any fetch", async (settings) => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    await expect(provider.synthesize({ ...enRequest, settings })).rejects.toMatchObject({
      code: "invalid-request",
    });
    expect(response.calls).toHaveLength(0);
  });

  it("refuses an emotion that the configured model does not document", async () => {
    const { provider, response } = makeProvider(sse(readFixture("en")), {
      model: "undocumented-model",
    });

    await expect(
      provider.synthesize({ ...enRequest, settings: { emotion: "calm" } }),
    ).rejects.toMatchObject({ code: "invalid-request" });
    expect(response.calls).toHaveLength(0);
  });

  it("estimates cost locally from owner pricing and code points", () => {
    const { provider, response } = makeProvider(sse(readFixture("en")));

    expect(provider.estimateCost({ ...enRequest, text: "Hello, world!" }, pricing)).toBeCloseTo(
      0.0113,
      10,
    );
    expect(provider.estimateCost({ ...enRequest, text: "😀😀" }, pricing)).toBeCloseTo(0.0102, 10);
    expect(response.calls).toHaveLength(0);
  });

  it("surfaces a non-OK HTTP response", async () => {
    const { provider } = makeProvider(sse(readFixture("en")), { status: 429 });

    await expect(provider.synthesize(enRequest)).rejects.toMatchObject({
      code: "request-failed",
      status: 429,
    });
  });
});

describe("MiniMax final aggregate parser", () => {
  it("parses the English fixture with microsecond times", async () => {
    const { provider } = makeProvider(sse(readFixture("en")));

    const result = await provider.synthesize(enRequest);

    expect(result.words).toEqual([
      { text: "Hello", startSeconds: 0.1205, endSeconds: 0.42025 },
      { text: "from", startSeconds: 0.42025, endSeconds: 0.700125 },
      { text: "the", startSeconds: 0.700125, endSeconds: 0.86075 },
      { text: "test.", startSeconds: 0.86075, endSeconds: 1.1805 },
    ]);
    expect(result).toMatchObject({
      mediaType: "audio/wav",
      model: "speech-2.8-hd",
      voiceId: "voice-1",
      language: "en",
      durationSeconds: 1.2,
      usageCharacters: 20,
      voiceFeeIncurred: true,
      traceId: "fixture-en-0001",
    });
  });

  it("parses the Thai fixture and an absent voice fee", async () => {
    const { provider } = makeProvider(sse(readFixture("th")), {
      decode: decoderFor("th", 1.5).fn,
    });

    const result = await provider.synthesize(thRequest);

    expect(result.language).toBe("th");
    expect(result.words).toEqual([
      { text: "สวัสดี", startSeconds: 0.0005, endSeconds: 0.90025 },
      { text: "ครับ", startSeconds: 0.90025, endSeconds: 1.45075 },
    ]);
    expect(result.usageCharacters).toBe(10);
    expect(result.voiceFeeIncurred).toBe(false);
    expect(result.traceId).toBe("fixture-th-0001");
  });

  it("parses a documented-shaped final packet directly", () => {
    const parsed = parseMiniMaxSpeechResponse(sse(readFixture("en")));

    expect(parsed.audioLengthSeconds).toBe(1.2);
    expect(parsed.audio.length).toBeGreaterThan(0);
    expect(parsed.words).toHaveLength(4);
    expect(parsed.usageCharacters).toBe(20);
    expect(parsed.voiceFeeIncurred).toBe(true);
  });

  it("accepts a JSON array body and ignores earlier chunks", async () => {
    const final = readFixture("en");
    const earlier = { data: { audio: "ff", status: 1 }, base_resp: final.base_resp };
    const { provider } = makeProvider(JSON.stringify([earlier, final]));

    const result = await provider.synthesize(enRequest);

    expect(result.words).toHaveLength(4);
  });

  it("decodes the hex aggregate and returns the injected WAV bytes", async () => {
    const fixture = readFixture("en");
    const decoder = decoderFor("en", 1.2);
    let received: Uint8Array | undefined;
    const { provider } = makeProvider(sse(fixture), {
      decode: async (mp3) => {
        received = mp3;
        return { data: decoder.wav, durationSeconds: 1.2 };
      },
    });

    const result = await provider.synthesize(enRequest);

    expect(received).toBeDefined();
    expect(Buffer.from(received!).equals(Buffer.from(fixture.data.audio ?? "", "hex"))).toBe(true);
    expect(Buffer.from(result.data).equals(Buffer.from(decoder.wav))).toBe(true);
    expect(result.data).toHaveLength(decoder.wav.length);
  });

  it("returns WAV PCM 16-bit 44.1 kHz mono fixtures", () => {
    for (const name of ["en", "th"] as const) {
      const wav = new Uint8Array(readFileSync(path.join(FIXTURE, `${name}.wav`)));
      expect(readWavFormat(wav)).toEqual({
        audioFormat: 1,
        channels: 1,
        sampleRate: 44100,
        bitsPerSample: 16,
      });
    }
  });

  it("builds a safe FFmpeg decode argv at 44.1 kHz mono PCM", () => {
    expect(buildSpeechDecodeArgs("/tmp/in.mp3", "/tmp/out.wav")).toEqual([
      "-v",
      "error",
      "-y",
      "-i",
      "/tmp/in.mp3",
      "-vn",
      "-ar",
      "44100",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      "/tmp/out.wav",
    ]);
  });

  it("keeps the usage count null and the trace null when absent", async () => {
    const fixture = clone(readFixture("en"));
    delete fixture.extra_info.usage_characters;
    delete fixture.extra_info.usage_voice_count;
    delete fixture.trace_id;
    const { provider } = makeProvider(sse(fixture));

    const result = await provider.synthesize(enRequest);

    expect(result.usageCharacters).toBeNull();
    expect(result.voiceFeeIncurred).toBe(false);
    expect(result.traceId).toBeNull();
  });

  it("accepts an inconsistent word offset without clamping it into a word", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles![0]!.timestamped_words[0]!.word_begin = -5;
    fixture.data.subtitles![0]!.timestamped_words[0]!.word_end = 999;
    const { provider } = makeProvider(sse(fixture));

    const result = await provider.synthesize(enRequest);

    expect(result.words[0]?.text).toBe("Hello");
  });

  it("accepts a repeated word in two segments at different times", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles = [
      {
        text: "Hello",
        text_begin: 0,
        text_end: 5,
        time_begin: 0,
        time_end: 400,
        timestamped_words: [
          { word: "Hello", word_begin: 0, word_end: 5, time_begin: 10, time_end: 400 },
        ],
      },
      {
        text: "Hello",
        text_begin: 6,
        text_end: 11,
        time_begin: 500,
        time_end: 900,
        timestamped_words: [
          { word: "Hello", word_begin: 6, word_end: 11, time_begin: 510, time_end: 900 },
        ],
      },
    ];
    const { provider } = makeProvider(sse(fixture));

    const result = await provider.synthesize(enRequest);

    expect(result.words).toHaveLength(2);
  });
});

describe("MiniMax final aggregate validation", () => {
  it("refuses a stream with no final packet", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.status = 1;
    const error = await rejectionFor(fixture);

    expect(error.code).toBe("invalid-response");
    expect(error.message).toMatch(/final/i);
  });

  it("refuses missing or empty subtitles", async () => {
    const missing = clone(readFixture("en"));
    delete missing.data.subtitles;
    expect((await rejectionFor(missing)).code).toBe("invalid-response");

    const empty = clone(readFixture("en"));
    empty.data.subtitles = [];
    expect((await rejectionFor(empty)).code).toBe("invalid-response");
  });

  it("refuses missing, empty and malformed audio", async () => {
    const missing = clone(readFixture("en"));
    delete missing.data.audio;
    expect((await rejectionFor(missing)).code).toBe("invalid-response");

    const empty = clone(readFixture("en"));
    empty.data.audio = "";
    expect((await rejectionFor(empty)).code).toBe("invalid-response");

    const malformed = clone(readFixture("en"));
    malformed.data.audio = "zz";
    expect((await rejectionFor(malformed)).code).toBe("invalid-response");

    const odd = clone(readFixture("en"));
    odd.data.audio = "abc";
    expect((await rejectionFor(odd)).code).toBe("invalid-response");
  });

  it("refuses a non-zero base_resp with the provider code", async () => {
    const fixture = clone(readFixture("en"));
    fixture.base_resp = { status_code: 1001, status_msg: "timeout" };
    const error = await rejectionFor(fixture);

    expect(error.code).toBe("request-failed");
    expect(error.message).toContain("1001");
    expect(error.message).toContain("timeout");
  });

  it("refuses missing or empty word lists", async () => {
    const missing = clone(readFixture("en"));
    delete (missing.data.subtitles![0] as { timestamped_words?: FixtureWord[] }).timestamped_words;
    expect((await rejectionFor(missing)).code).toBe("invalid-response");

    const empty = clone(readFixture("en"));
    empty.data.subtitles![0]!.timestamped_words = [];
    expect((await rejectionFor(empty)).code).toBe("invalid-response");
  });

  it("refuses an empty word", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles![0]!.timestamped_words[0]!.word = "   ";
    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses negative or reversed word times", async () => {
    const negative = clone(readFixture("en"));
    negative.data.subtitles![0]!.timestamped_words[0]!.time_begin = -1;
    expect((await rejectionFor(negative)).code).toBe("invalid-response");

    const reversed = clone(readFixture("en"));
    reversed.data.subtitles![0]!.timestamped_words[0]!.time_begin = 500;
    reversed.data.subtitles![0]!.timestamped_words[0]!.time_end = 400;
    expect((await rejectionFor(reversed)).code).toBe("invalid-response");
  });

  it("refuses decreasing segment times", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles = [
      fixture.data.subtitles![0]!,
      {
        text: "Earlier.",
        text_begin: 0,
        text_end: 8,
        time_begin: 50,
        time_end: 100,
        timestamped_words: [
          { word: "Earlier.", word_begin: 0, word_end: 8, time_begin: 50, time_end: 100 },
        ],
      },
    ];
    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses decreasing word times", async () => {
    const fixture = clone(readFixture("en"));
    const words = fixture.data.subtitles![0]!.timestamped_words;
    words[1]!.time_begin = 100;
    words[1]!.time_end = 200;
    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses a duplicate word by time and text", async () => {
    const fixture = clone(readFixture("en"));
    const words = fixture.data.subtitles![0]!.timestamped_words;
    words[1] = clone(words[0]!);
    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses a duration cross-check above 100 ms", async () => {
    const error = await rejectionFor(readFixture("en"), {
      decode: decoderFor("en", 1.0).fn,
    });

    expect(error.code).toBe("invalid-response");
    expect(error.message).toMatch(/duration|audio/i);
  });

  it("refuses a last word beyond the audio duration plus 50 ms", async () => {
    const fixture = clone(readFixture("en"));
    fixture.extra_info.audio_length = 1000;
    const error = await rejectionFor(fixture, {
      decode: decoderFor("en", 1.0).fn,
    });

    expect(error.code).toBe("invalid-response");
    expect(error.message).toMatch(/word|duration/i);
  });

  it("refuses word times that decrease across segments", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles = [
      {
        text: "First",
        text_begin: 0,
        text_end: 5,
        time_begin: 0,
        time_end: 600,
        timestamped_words: [
          { word: "First", word_begin: 0, word_end: 5, time_begin: 0, time_end: 600 },
        ],
      },
      {
        text: "Second",
        text_begin: 6,
        text_end: 12,
        time_begin: 600,
        time_end: 700,
        timestamped_words: [
          { word: "Second", word_begin: 0, word_end: 6, time_begin: 200, time_end: 300 },
        ],
      },
    ];

    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses an earlier word beyond the audio duration", async () => {
    const fixture = clone(readFixture("en"));
    fixture.data.subtitles = [
      {
        text: "Long",
        text_begin: 0,
        text_end: 4,
        time_begin: 0,
        time_end: 2000,
        timestamped_words: [
          { word: "Long", word_begin: 0, word_end: 4, time_begin: 0, time_end: 1400 },
        ],
      },
      {
        text: "Hi",
        text_begin: 5,
        text_end: 7,
        time_begin: 2000,
        time_end: 2500,
        timestamped_words: [
          { word: "Hi", word_begin: 0, word_end: 2, time_begin: 0, time_end: 500 },
        ],
      },
    ];

    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("keeps usage null for a malformed usage_characters", async () => {
    for (const usage of [1.5, -2, "20"]) {
      const fixture = clone(readFixture("en"));
      (fixture.extra_info as { usage_characters?: unknown }).usage_characters = usage;
      const { provider } = makeProvider(sse(fixture));

      const result = await provider.synthesize(enRequest);

      expect(result.usageCharacters).toBeNull();
    }
  });

  it("refuses an inconsistent usage_voice_count for one voice", async () => {
    const tooMany = clone(readFixture("en"));
    tooMany.extra_info.usage_voice_count = 2;
    expect((await rejectionFor(tooMany)).code).toBe("invalid-response");

    const malformed = clone(readFixture("en"));
    malformed.extra_info.usage_voice_count = 1.5;
    expect((await rejectionFor(malformed)).code).toBe("invalid-response");
  });

  it("refuses a missing audio_length", async () => {
    const fixture = clone(readFixture("en"));
    delete fixture.extra_info.audio_length;
    expect((await rejectionFor(fixture)).code).toBe("invalid-response");
  });

  it("refuses a decoder that does not return 44.1 kHz mono PCM WAV", async () => {
    const { provider } = makeProvider(sse(readFixture("en")), {
      decode: async () => ({ data: new Uint8Array([1, 2, 3]), durationSeconds: 1.2 }),
    });

    await expect(provider.synthesize(enRequest)).rejects.toMatchObject({
      code: "invalid-response",
    });
  });
});

describe("speech cancellation", () => {
  it("aborts before send without a fetch or a decode", async () => {
    const controller = new AbortController();
    controller.abort();
    const { provider, response } = makeProvider(sse(readFixture("en")), {
      decode: async () => {
        throw new Error("decoder must not run");
      },
    });

    await expect(
      provider.synthesize(enRequest, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "request-failed" });
    expect(response.calls).toHaveLength(0);
  });

  it("reports an abort after send as a cancelled request", async () => {
    const controller = new AbortController();
    const fetch: FetchLike = async () => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    };
    const provider = createMiniMaxSpeechProvider({
      apiKey: "k",
      fetch,
      decode: decoderFor("en", 1.2).fn,
    });

    await expect(
      provider.synthesize(enRequest, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "request-failed" });
  });
});

describe("fake speech provider", () => {
  it("uses the fake id and a deterministic WAV result", async () => {
    const fake = createFakeSpeechProvider({
      durationSeconds: 0.25,
      words: [{ text: "Hello", startSeconds: 0, endSeconds: 0.25 }],
    });

    expect(fake.id).toBe("fake");
    expect(fake.id).not.toBe("minimax");

    const result = await fake.synthesize(enRequest);

    expect(result.mediaType).toBe("audio/wav");
    expect(result.durationSeconds).toBe(0.25);
    expect(result.words).toEqual([{ text: "Hello", startSeconds: 0, endSeconds: 0.25 }]);
    expect(readWavFormat(result.data)).toEqual({
      audioFormat: 1,
      channels: 1,
      sampleRate: 44100,
      bitsPerSample: 16,
    });
  });

  it("estimates cost with the same owner pricing", () => {
    const fake = createFakeSpeechProvider();

    expect(fake.estimateCost({ ...enRequest, text: "Hello, world!" }, pricing)).toBeCloseTo(
      0.0113,
      10,
    );
  });

  it("aborts before it builds any audio", async () => {
    const controller = new AbortController();
    controller.abort();
    const fake = createFakeSpeechProvider();

    await expect(fake.synthesize(enRequest, { signal: controller.signal })).rejects.toMatchObject({
      code: "request-failed",
    });
  });

  it("fails a matching text once, then synthesizes it", async () => {
    const fake = createFakeSpeechProvider({ failTexts: ["xylophone"] });

    await expect(
      fake.synthesize({ ...enRequest, text: "A xylophone answers." }),
    ).rejects.toMatchObject({ code: "request-failed" });

    const retry = await fake.synthesize({ ...enRequest, text: "A xylophone answers." });
    expect(retry.durationSeconds).toBe(0.5);
    const other = await fake.synthesize(enRequest);
    expect(other.durationSeconds).toBe(0.5);
  });

  it("fails once per fragment across provider instances", async () => {
    const first = createFakeSpeechProvider({ failTexts: ["once-only-fragment"] });
    const second = createFakeSpeechProvider({ failTexts: ["once-only-fragment"] });

    await expect(
      first.synthesize({ ...enRequest, text: "a once-only-fragment here" }),
    ).rejects.toMatchObject({ code: "request-failed" });
    const retry = await second.synthesize({ ...enRequest, text: "a once-only-fragment here" });
    expect(retry.durationSeconds).toBe(0.5);
  });
});

describe.skipIf(!ffmpegAvailable)("FFmpeg speech decode integration", () => {
  for (const name of ["en", "th"] as const) {
    it(`decodes the ${name} aggregate to 44.1 kHz mono PCM WAV`, async () => {
      const fixture = readFixture(name);
      const response = sseFetch(sse(fixture));
      const provider = createMiniMaxSpeechProvider({
        apiKey: "test-key",
        fetch: response.fn,
      });
      const request = name === "en" ? enRequest : thRequest;

      const result = await provider.synthesize(request);

      expect(
        Math.abs(result.durationSeconds - (fixture.extra_info.audio_length ?? 0) / 1000),
      ).toBeLessThan(0.05);
      expect(readWavFormat(result.data)).toEqual({
        audioFormat: 1,
        channels: 1,
        sampleRate: 44100,
        bitsPerSample: 16,
      });
      expect(result.words.length).toBeGreaterThan(0);
    });
  }
});
