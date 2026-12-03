import { promises as nodeFs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeDurationSeconds } from "./audio-extract";
import { isMissingBinary, messageOf, nodeRun, type LocalRunner } from "./process";
import { AiError, type ProviderOptions } from "./types";
import { requireApiKey, type FetchLike } from "./openai";

export type SpeechLanguage = "th" | "en";

export type SpeechEmotion =
  "happy" | "sad" | "angry" | "fearful" | "disgusted" | "surprised" | "calm";

export type SpeechSettings = {
  model: string;
  speed: number;
  volume: number;
  pitch: number;
  emotion?: SpeechEmotion;
};

export type SpeechRequest = {
  text: string;
  voiceId: string;
  language: SpeechLanguage;
  settings?: Partial<SpeechSettings>;
};

export type SpeechWord = {
  text: string;
  startSeconds: number;
  endSeconds: number;
};

export type SpeechResult = {
  /** Decoded WAV PCM, 44.1 kHz mono. */
  data: Uint8Array;
  mediaType: "audio/wav";
  model: string;
  voiceId: string;
  language: SpeechLanguage;
  settings: SpeechSettings;
  durationSeconds: number;
  words: SpeechWord[];
  usageCharacters: number | null;
  voiceFeeIncurred: boolean;
  traceId: string | null;
};

export type SpeechPricing = {
  currency: "USD";
  revision: number;
  usdPerCharacter: number;
  firstUseFeeUsd: number;
};

/** Text-to-speech provider. Implementations live only in this package. */
export interface SpeechProvider {
  readonly id: "minimax" | "fake";
  /** Estimated cost in US dollars; local, never a network call. */
  estimateCost(request: SpeechRequest, pricing: SpeechPricing): number;
  synthesize(request: SpeechRequest, options?: ProviderOptions): Promise<SpeechResult>;
}

export type DecodedSpeechAudio = {
  data: Uint8Array;
  durationSeconds: number;
};

/** Decodes the provider's MP3 aggregate to WAV PCM 44.1 kHz mono. */
export type SpeechAudioDecoder = (
  mp3: Uint8Array,
  options?: { signal?: AbortSignal },
) => Promise<DecodedSpeechAudio>;

export type MiniMaxSpeechConfig = {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  /** Injectable for tests. */
  fetch?: FetchLike;
  /** Injectable for tests; defaults to a local FFmpeg decode. */
  decode?: SpeechAudioDecoder;
  /** Injectable binary runner for the default decoder. */
  run?: LocalRunner;
};

export type FakeSpeechConfig = {
  durationSeconds?: number;
  words?: SpeechWord[];
  data?: Uint8Array;
  usageCharacters?: number | null;
  voiceFeeIncurred?: boolean;
  traceId?: string | null;
  /**
   * Request-text fragments that fail once each, then succeed. A test walkthrough
   * sets one fragment per resumed beat so the first confirm reports the partial
   * failure and the retry generates only that beat.
   */
  failTexts?: string[];
};

export const DEFAULT_SPEECH_MODEL = "speech-2.8-hd";
export const SPEECH_SAMPLE_RATE = 44100;
export const SPEECH_BITRATE = 128000;
export const MAX_SPEECH_CODE_POINTS = 9999;

const DEFAULT_SPEECH_BASE_URL = "https://api.minimax.io";
const DURATION_TOLERANCE_SECONDS = 0.1;
const WORD_TAIL_TOLERANCE_SECONDS = 0.05;

const SPEECH_EMOTIONS: readonly SpeechEmotion[] = [
  "happy",
  "sad",
  "angry",
  "fearful",
  "disgusted",
  "surprised",
  "calm",
];

const EMOTION_MODELS = new Set([
  "speech-2.8-hd",
  "speech-2.8-turbo",
  "speech-2.6-hd",
  "speech-2.6-turbo",
  "speech-02-hd",
  "speech-02-turbo",
  "speech-01-hd",
  "speech-01-turbo",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ascii(data: Uint8Array, start: number, end: number): string {
  let text = "";
  for (let index = start; index < end && index < data.length; index += 1) {
    text += String.fromCharCode(data[index]!);
  }
  return text;
}

export function countSpeechCharacters(text: string): number {
  return Array.from(text.normalize("NFC")).length;
}

function normalizeSpeechText(value: unknown): string {
  if (typeof value !== "string") {
    throw new AiError("invalid-request", "speech text must be a string; enter the text to speak.");
  }

  const text = value.trim().normalize("NFC");
  if (text === "") {
    throw new AiError("invalid-request", "speech text is required; enter the text to speak.");
  }

  const characters = countSpeechCharacters(text);
  if (characters > MAX_SPEECH_CODE_POINTS) {
    throw new AiError(
      "invalid-request",
      `speech text has ${characters} characters; shorten it to ${MAX_SPEECH_CODE_POINTS} or fewer.`,
    );
  }

  return text;
}

function resolveVoiceId(value: unknown): string {
  if (typeof value !== "string") {
    throw new AiError("invalid-request", "an own voice is required; set the project voice first.");
  }

  const voiceId = value.trim();
  if (voiceId === "") {
    throw new AiError("invalid-request", "an own voice is required; set the project voice first.");
  }
  return voiceId;
}

function resolveLanguage(value: unknown): SpeechLanguage {
  if (value === "th" || value === "en") {
    return value;
  }
  throw new AiError("invalid-request", "choose Thai or English before speech generation.");
}

function resolveSpeed(value: unknown): number {
  const speed = value ?? 1;
  if (typeof speed !== "number" || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
    throw new AiError("invalid-request", "speech speed must be between 0.5 and 2.");
  }
  return speed;
}

function resolveVolume(value: unknown): number {
  const volume = value ?? 1;
  if (typeof volume !== "number" || !Number.isFinite(volume) || volume <= 0 || volume > 10) {
    throw new AiError("invalid-request", "speech volume must be above 0 and at most 10.");
  }
  return volume;
}

function resolvePitch(value: unknown): number {
  const pitch = value ?? 0;
  if (typeof pitch !== "number" || !Number.isFinite(pitch) || pitch < -12 || pitch > 12) {
    throw new AiError("invalid-request", "speech pitch must be between -12 and 12.");
  }
  return pitch;
}

export function resolveSpeechSettings(request: SpeechRequest, defaultModel: string): SpeechSettings {
  const rawModel = request.settings?.model ?? defaultModel;
  const model = typeof rawModel === "string" ? rawModel.trim() : "";
  if (model === "") {
    throw new AiError("invalid-request", "choose a speech model before speech generation.");
  }

  const settings: SpeechSettings = {
    model,
    speed: resolveSpeed(request.settings?.speed),
    volume: resolveVolume(request.settings?.volume),
    pitch: resolvePitch(request.settings?.pitch),
  };

  const emotion = request.settings?.emotion;
  if (emotion !== undefined) {
    if (!SPEECH_EMOTIONS.includes(emotion)) {
      throw new AiError("invalid-request", "choose a documented speech emotion.");
    }
    if (!EMOTION_MODELS.has(model)) {
      throw new AiError(
        "invalid-request",
        `model "${model}" does not document emotion "${emotion}"; remove the emotion or choose a supported model.`,
      );
    }
    settings.emotion = emotion;
  }

  return settings;
}

export function resolveSpeechRequest(
  request: SpeechRequest,
  defaultModel: string = DEFAULT_SPEECH_MODEL,
): {
  text: string;
  voiceId: string;
  language: SpeechLanguage;
  settings: SpeechSettings;
} {
  return {
    text: normalizeSpeechText(request.text),
    voiceId: resolveVoiceId(request.voiceId),
    language: resolveLanguage(request.language),
    settings: resolveSpeechSettings(request, defaultModel),
  };
}

function assertPricing(pricing: SpeechPricing): void {
  if (pricing.currency !== "USD") {
    throw new AiError("invalid-request", "speech pricing must be in USD.");
  }
  if (!Number.isFinite(pricing.usdPerCharacter) || pricing.usdPerCharacter <= 0) {
    throw new AiError("invalid-request", "speech pricing needs a positive rate per character.");
  }
  if (!Number.isFinite(pricing.firstUseFeeUsd) || pricing.firstUseFeeUsd < 0) {
    throw new AiError("invalid-request", "speech pricing needs a non-negative first-use fee.");
  }
}

function estimateSpeechCost(request: SpeechRequest, pricing: SpeechPricing): number {
  assertPricing(pricing);
  const text = normalizeSpeechText(request.text);
  return countSpeechCharacters(text) * pricing.usdPerCharacter + pricing.firstUseFeeUsd;
}

function resolveSpeechBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? DEFAULT_SPEECH_BASE_URL).replace(/\/+$/, "");
}

function buildMiniMaxSpeechBody(
  text: string,
  voiceId: string,
  language: SpeechLanguage,
  settings: SpeechSettings,
): Record<string, unknown> {
  const voiceSetting: Record<string, unknown> = {
    voice_id: voiceId,
    speed: settings.speed,
    vol: settings.volume,
    pitch: settings.pitch,
  };
  if (settings.emotion !== undefined) {
    voiceSetting.emotion = settings.emotion;
  }

  return {
    model: settings.model,
    text,
    stream: true,
    stream_options: { exclude_aggregated_audio: false },
    language_boost: language === "th" ? "Thai" : "English",
    voice_setting: voiceSetting,
    audio_setting: {
      sample_rate: SPEECH_SAMPLE_RATE,
      bitrate: SPEECH_BITRATE,
      format: "mp3",
      channel: 1,
    },
    subtitle_enable: true,
    subtitle_type: "word",
  };
}

export type ParsedMiniMaxSpeech = {
  audio: Uint8Array;
  words: SpeechWord[];
  audioLengthSeconds: number;
  usageCharacters: number | null;
  voiceFeeIncurred: boolean;
  traceId: string | null;
};

function parseStreamPackets(raw: string): unknown[] {
  const payloads: string[] = [];
  let current: string[] = [];
  let hasDataLine = false;

  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      hasDataLine = true;
      current.push(line.slice(5).replace(/^ /, ""));
    } else if (line.trim() === "" && current.length > 0) {
      payloads.push(current.join("\n"));
      current = [];
    }
  }
  if (current.length > 0) {
    payloads.push(current.join("\n"));
  }

  if (hasDataLine) {
    const packets: unknown[] = [];
    for (const payload of payloads) {
      if (payload.trim() === "" || payload.trim() === "[DONE]") {
        continue;
      }
      try {
        const parsed = JSON.parse(payload) as unknown;
        if (Array.isArray(parsed)) {
          packets.push(...parsed);
        } else {
          packets.push(parsed);
        }
      } catch {
        throw new AiError(
          "invalid-response",
          "the speech stream is not valid JSON; retry the request.",
        );
      }
    }
    return packets;
  }

  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new AiError(
      "invalid-response",
      "the speech response is not valid JSON; retry the request.",
    );
  }
  return Array.isArray(value) ? value : [value];
}

function findFinalPacket(packets: readonly unknown[]): Record<string, unknown> {
  let final: Record<string, unknown> | null = null;
  for (const packet of packets) {
    if (!isRecord(packet)) {
      continue;
    }
    const data = isRecord(packet.data) ? packet.data : undefined;
    if (data?.status === 2) {
      final = packet;
    }
  }

  if (final === null) {
    throw new AiError(
      "invalid-response",
      "the speech stream ended without a final packet; retry the request.",
    );
  }
  return final;
}

function readTime(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AiError(
      "invalid-response",
      `the speech ${label} time is not a number; retry the request.`,
    );
  }
  return value;
}

function readOffset(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AiError(
      "invalid-response",
      `the speech ${label} offset is not a number; retry the request.`,
    );
  }
  return value;
}

function millisecondsToSeconds(milliseconds: number): number {
  return Math.round(milliseconds * 1000) / 1_000_000;
}

function parseSubtitles(value: unknown): SpeechWord[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AiError(
      "invalid-response",
      "the final speech packet has no subtitles; retry the request.",
    );
  }

  const words: SpeechWord[] = [];
  const seenSegments = new Set<string>();
  const seenWords = new Set<string>();
  let previousSegmentBegin = Number.NEGATIVE_INFINITY;
  let previousSegmentEnd = Number.NEGATIVE_INFINITY;
  let previousWordBegin = Number.NEGATIVE_INFINITY;
  let previousWordEnd = Number.NEGATIVE_INFINITY;

  for (const rawSegment of value) {
    if (!isRecord(rawSegment)) {
      throw new AiError(
        "invalid-response",
        "a speech subtitle is not an object; retry the request.",
      );
    }

    const segmentText = typeof rawSegment.text === "string" ? rawSegment.text : "";
    if (segmentText.trim() === "") {
      throw new AiError("invalid-response", "a speech subtitle has no text; retry the request.");
    }

    const segmentBegin = readTime(rawSegment.time_begin, "segment");
    const segmentEnd = readTime(rawSegment.time_end, "segment");
    if (segmentBegin < 0 || segmentBegin > segmentEnd) {
      throw new AiError(
        "invalid-response",
        "a speech segment has invalid times; retry the request.",
      );
    }
    if (segmentBegin < previousSegmentBegin || segmentEnd < previousSegmentEnd) {
      throw new AiError("invalid-response", "speech segment times decrease; retry the request.");
    }
    const segmentKey = `${segmentBegin}|${segmentEnd}|${segmentText}`;
    if (seenSegments.has(segmentKey)) {
      throw new AiError("invalid-response", "a speech segment appears twice; retry the request.");
    }
    seenSegments.add(segmentKey);
    previousSegmentBegin = segmentBegin;
    previousSegmentEnd = segmentEnd;

    const rawWords = rawSegment.timestamped_words;
    if (!Array.isArray(rawWords) || rawWords.length === 0) {
      throw new AiError("invalid-response", "a speech segment has no words; retry the request.");
    }

    for (const rawWord of rawWords) {
      if (!isRecord(rawWord)) {
        throw new AiError("invalid-response", "a speech word is not an object; retry the request.");
      }

      const wordText = typeof rawWord.word === "string" ? rawWord.word.trim() : "";
      if (wordText === "") {
        throw new AiError("invalid-response", "a speech word has no text; retry the request.");
      }

      const wordBegin = readTime(rawWord.time_begin, "word");
      const wordEnd = readTime(rawWord.time_end, "word");
      if (wordBegin < 0 || wordBegin > wordEnd) {
        throw new AiError(
          "invalid-response",
          "a speech word has invalid times; retry the request.",
        );
      }

      const charBegin = readOffset(rawWord.word_begin, "word character");
      const charEnd = readOffset(rawWord.word_end, "word character");
      if (charBegin >= charEnd) {
        throw new AiError(
          "invalid-response",
          "a speech word has an empty character range; retry the request.",
        );
      }

      if (wordBegin < previousWordBegin || wordEnd < previousWordEnd) {
        throw new AiError("invalid-response", "speech word times decrease; retry the request.");
      }
      previousWordBegin = wordBegin;
      previousWordEnd = wordEnd;

      const wordKey = `${wordBegin}|${wordEnd}|${wordText}`;
      if (seenWords.has(wordKey)) {
        throw new AiError("invalid-response", "a speech word appears twice; retry the request.");
      }
      seenWords.add(wordKey);

      words.push({
        text: wordText,
        startSeconds: millisecondsToSeconds(wordBegin),
        endSeconds: millisecondsToSeconds(wordEnd),
      });
    }
  }

  return words;
}

function parseHexAudio(value: unknown): Uint8Array {
  if (typeof value !== "string" || value === "") {
    throw new AiError(
      "invalid-response",
      "the final speech packet has no audio; retry the request.",
    );
  }
  if (value.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(value)) {
    throw new AiError(
      "invalid-response",
      "the final speech packet audio is not hexadecimal; retry the request.",
    );
  }
  return new Uint8Array(Buffer.from(value, "hex"));
}

export function parseMiniMaxSpeechResponse(raw: string): ParsedMiniMaxSpeech {
  const packets = parseStreamPackets(raw);
  const final = findFinalPacket(packets);

  const base = isRecord(final.base_resp) ? final.base_resp : undefined;
  const statusCode =
    typeof base?.status_code === "number" && Number.isFinite(base.status_code)
      ? base.status_code
      : null;
  if (statusCode === null) {
    throw new AiError(
      "invalid-response",
      "the final speech packet has no base_resp; retry the request.",
    );
  }
  if (statusCode !== 0) {
    const statusMessage =
      typeof base?.status_msg === "string" && base.status_msg.trim() !== ""
        ? base.status_msg.trim()
        : "no message";
    throw new AiError(
      "request-failed",
      `MiniMax speech failed with code ${statusCode}: ${statusMessage}. Check the account and retry.`,
    );
  }

  if (!isRecord(final.data)) {
    throw new AiError(
      "invalid-response",
      "the final speech packet has no data; retry the request.",
    );
  }

  const words = parseSubtitles(final.data.subtitles);
  const audio = parseHexAudio(final.data.audio);

  const extra = isRecord(final.extra_info) ? final.extra_info : undefined;
  const rawLength = extra?.audio_length;
  if (typeof rawLength !== "number" || !Number.isFinite(rawLength) || rawLength <= 0) {
    throw new AiError(
      "invalid-response",
      "the final speech packet has no audio_length; retry the request.",
    );
  }

  const usageRaw = extra?.usage_characters;
  const usageCharacters =
    typeof usageRaw === "number" && Number.isInteger(usageRaw) && usageRaw >= 0 ? usageRaw : null;

  const voiceCount = extra?.usage_voice_count;
  let voiceFeeIncurred = false;
  if (voiceCount !== undefined) {
    if (typeof voiceCount !== "number" || !Number.isInteger(voiceCount) || voiceCount < 0) {
      throw new AiError(
        "invalid-response",
        "the final speech packet has an invalid usage_voice_count; retry the request.",
      );
    }
    if (voiceCount > 1) {
      throw new AiError(
        "invalid-response",
        "the speech provider billed more than one voice for a single-voice request; check the account and retry.",
      );
    }
    voiceFeeIncurred = voiceCount > 0;
  }

  const traceId =
    typeof final.trace_id === "string" && final.trace_id !== "" ? final.trace_id : null;

  return {
    audio,
    words,
    audioLengthSeconds: rawLength / 1000,
    usageCharacters,
    voiceFeeIncurred,
    traceId,
  };
}

export type WavFormat = {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
};

export function readWavFormat(data: Uint8Array): WavFormat | null {
  if (data.length < 12 || ascii(data, 0, 4) !== "RIFF" || ascii(data, 8, 12) !== "WAVE") {
    return null;
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 12;
  while (offset + 8 <= data.length) {
    const id = ascii(data, offset, offset + 4);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      if (size < 16 || offset + 8 + 16 > data.length) {
        return null;
      }
      return {
        audioFormat: view.getUint16(offset + 8, true),
        channels: view.getUint16(offset + 10, true),
        sampleRate: view.getUint32(offset + 12, true),
        bitsPerSample: view.getUint16(offset + 22, true),
      };
    }
    offset += 8 + size + (size % 2);
  }

  return null;
}

export function buildSpeechDecodeArgs(input: string, output: string): string[] {
  return [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-vn",
    "-ar",
    String(SPEECH_SAMPLE_RATE),
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    output,
  ];
}

export function createFfmpegSpeechDecoder(run: LocalRunner = nodeRun): SpeechAudioDecoder {
  return async (mp3, options) => {
    const scratch = await nodeFs.mkdtemp(path.join(os.tmpdir(), "verbal-speech-"));
    const input = path.join(scratch, "audio.mp3");
    const output = path.join(scratch, "audio.wav");

    try {
      await nodeFs.writeFile(input, mp3);

      try {
        await run("ffmpeg", buildSpeechDecodeArgs(input, output), {
          signal: options?.signal,
        });
      } catch (error) {
        if (isMissingBinary(error)) {
          throw new AiError("not-configured", "the ffmpeg binary is not available.");
        }
        if (options?.signal?.aborted === true) {
          throw new AiError("request-failed", "speech cancelled.");
        }
        throw new AiError("request-failed", messageOf(error));
      }

      let data: Uint8Array;
      try {
        data = new Uint8Array(await nodeFs.readFile(output));
      } catch (error) {
        throw new AiError(
          "request-failed",
          `the speech decoder wrote no WAV file: ${messageOf(error)}`,
        );
      }

      let durationSeconds: number;
      try {
        durationSeconds = await probeDurationSeconds(run, output, {
          signal: options?.signal,
        });
      } catch (error) {
        if (options?.signal?.aborted === true) {
          throw new AiError("request-failed", "speech cancelled.");
        }
        throw error;
      }

      return { data, durationSeconds };
    } finally {
      await nodeFs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  };
}

function assertDecodedSpeech(decoded: DecodedSpeechAudio, parsed: ParsedMiniMaxSpeech): void {
  if (!Number.isFinite(decoded.durationSeconds) || decoded.durationSeconds <= 0) {
    throw new AiError("invalid-response", "the speech audio has no duration; retry the request.");
  }

  const difference = Math.abs(decoded.durationSeconds - parsed.audioLengthSeconds);
  if (difference > DURATION_TOLERANCE_SECONDS) {
    throw new AiError(
      "invalid-response",
      `speech audio is ${decoded.durationSeconds.toFixed(3)} s but the provider reported ${parsed.audioLengthSeconds.toFixed(3)} s; retry the request.`,
    );
  }

  const format = readWavFormat(decoded.data);
  if (
    format === null ||
    format.audioFormat !== 1 ||
    format.channels !== 1 ||
    format.sampleRate !== SPEECH_SAMPLE_RATE ||
    format.bitsPerSample !== 16
  ) {
    throw new AiError(
      "invalid-response",
      "the speech decoder did not return 44.1 kHz mono PCM WAV; check the local FFmpeg install.",
    );
  }

  for (const word of parsed.words) {
    if (word.endSeconds > decoded.durationSeconds + WORD_TAIL_TOLERANCE_SECONDS) {
      throw new AiError(
        "invalid-response",
        `a speech word ends at ${word.endSeconds.toFixed(3)} s, after ${decoded.durationSeconds.toFixed(3)} s of audio; retry the request.`,
      );
    }
  }
}

export function createMiniMaxSpeechProvider(config: MiniMaxSpeechConfig): SpeechProvider {
  requireApiKey(config.apiKey);

  const doFetch = config.fetch ?? fetch;
  const baseUrl = resolveSpeechBaseUrl(config.baseUrl);
  const defaultModel = config.model ?? DEFAULT_SPEECH_MODEL;
  const decode = config.decode ?? createFfmpegSpeechDecoder(config.run ?? nodeRun);

  return {
    id: "minimax",

    estimateCost(request, pricing) {
      return estimateSpeechCost(request, pricing);
    },

    async synthesize(request, options) {
      const { text, voiceId, language, settings } = resolveSpeechRequest(request, defaultModel);

      const signal = options?.signal;
      const isAborted = (): boolean => signal?.aborted === true;
      if (isAborted()) {
        throw new AiError(
          "request-failed",
          "speech cancelled before it was sent; no request reached the provider.",
        );
      }

      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/v1/t2a_v2`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
            Accept: "text/event-stream",
          },
          body: JSON.stringify(buildMiniMaxSpeechBody(text, voiceId, language, settings)),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (isAborted()) {
          throw new AiError(
            "request-failed",
            "speech cancelled after it was sent; the provider may bill it.",
          );
        }
        throw new AiError("request-failed", messageOf(error));
      }

      if (!response.ok) {
        throw new AiError(
          "request-failed",
          `speech generation failed with HTTP ${response.status}; check the account and retry.`,
          response.status,
        );
      }

      let raw: string;
      try {
        raw = await response.text();
      } catch (error) {
        if (isAborted()) {
          throw new AiError(
            "request-failed",
            "speech cancelled after it was sent; the provider may bill it.",
          );
        }
        throw new AiError("request-failed", messageOf(error));
      }

      const parsed = parseMiniMaxSpeechResponse(raw);

      let decoded: DecodedSpeechAudio;
      try {
        decoded = await decode(parsed.audio, { signal });
      } catch (error) {
        if (error instanceof AiError) {
          throw error;
        }
        if (isAborted()) {
          throw new AiError("request-failed", "speech cancelled.");
        }
        throw new AiError("request-failed", messageOf(error));
      }

      assertDecodedSpeech(decoded, parsed);

      options?.onProgress?.(1);

      return {
        data: decoded.data,
        mediaType: "audio/wav",
        model: settings.model,
        voiceId,
        language,
        settings,
        durationSeconds: decoded.durationSeconds,
        words: parsed.words,
        usageCharacters: parsed.usageCharacters,
        voiceFeeIncurred: parsed.voiceFeeIncurred,
        traceId: parsed.traceId,
      };
    },
  };
}

function createSilentWav(durationSeconds: number): Uint8Array {
  const frames = Math.max(1, Math.round(durationSeconds * SPEECH_SAMPLE_RATE));
  const dataSize = frames * 2;
  const data = new Uint8Array(44 + dataSize);
  const view = new DataView(data.buffer);

  const write = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      data[offset + index] = text.charCodeAt(index);
    }
  };

  write(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, dataSize, true);

  return data;
}

/** Request-text fragments that already failed once in this process (test-only). */
const firedFailTexts = new Set<string>();

export function createFakeSpeechProvider(config: FakeSpeechConfig = {}): SpeechProvider {
  return {
    id: "fake",

    estimateCost(request, pricing) {
      return estimateSpeechCost(request, pricing);
    },

    async synthesize(request, options) {
      const { text, voiceId, language, settings } = resolveSpeechRequest(request);

      if (options?.signal?.aborted === true) {
        throw new AiError(
          "request-failed",
          "speech cancelled before it was sent; no request reached the provider.",
        );
      }

      // Fires once per fragment per process: the provider is rebuilt for
      // every server request, so instance state alone would fail forever.
      const failedFragment = (config.failTexts ?? []).find(
        (fragment) => text.includes(fragment) && !firedFailTexts.has(fragment),
      );
      if (failedFragment !== undefined) {
        firedFailTexts.add(failedFragment);
        throw new AiError("request-failed", `fake speech failed once for "${text}".`);
      }
      const durationSeconds = config.durationSeconds ?? 0.5;
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw new AiError("invalid-request", "fake speech needs a positive duration.");
      }

      const words = config.words ?? [{ text, startSeconds: 0, endSeconds: durationSeconds }];

      options?.onProgress?.(1);

      return {
        data: config.data ?? createSilentWav(durationSeconds),
        mediaType: "audio/wav",
        model: settings.model,
        voiceId,
        language,
        settings,
        durationSeconds,
        words,
        usageCharacters:
          config.usageCharacters === undefined
            ? countSpeechCharacters(text)
            : config.usageCharacters,
        voiceFeeIncurred: config.voiceFeeIncurred ?? false,
        traceId: config.traceId ?? null,
      };
    },
  };
}
