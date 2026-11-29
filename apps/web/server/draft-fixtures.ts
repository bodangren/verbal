// Fixture builder for the real-engine draft integration test (spec NFR1/NFR3).
//
// It cuts and joins real cached recordings with FFmpeg argv arrays, wraps the
// audio in a small video so it looks like a recording, and returns the splice
// plan (beat spans, pause, markers) the test asserts against. No media is
// committed to the repository.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { NewTakeMarker, ProjectLanguage } from "@verbal/core/project-db";

const run = promisify(execFile);

export const THAI_DIR = "/home/daniebo/.cache/verbal-s1/thai";
export const ENGLISH_DIR = "/home/daniebo/.cache/verbal-crime";

export type Word = { text: string; start: number; end: number };

export type FixtureBeat = { beatId: string; text: string };

/** One piece of the spliced audio: a cut of a source file, or inserted silence. */
export type FixturePiece =
  | { kind: "cut"; source: string; start: number; end: number; label: string }
  | { kind: "silence"; seconds: number; label: string };

export type RetriedBeat = {
  beatId: string;
  spoiled: { start: number; end: number };
  good: { start: number; end: number };
};

export type PausePlan = { start: number; end: number; insertedSeconds: number };

export type BuiltFixture = {
  videoPath: string;
  audioPath: string;
  /** The probed duration of the built file, in seconds. */
  durationSeconds: number;
  recordedSeconds: number;
  scriptText: string;
  beats: FixtureBeat[];
  language: ProjectLanguage;
  markers: NewTakeMarker[];
  retried: RetriedBeat;
  numberBeatId: string;
  pause: PausePlan;
};

/** The sources one fixture needs; a missing file skips the suite. */
export function missingSources(paths: readonly string[]): string[] {
  return paths.filter((file) => !existsSync(file));
}

export function thaiWordsPath(take: "a" | "b" | "c"): string {
  return path.join(THAI_DIR, `words-${take}.json`);
}

export async function readWords(file: string): Promise<Word[]> {
  const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
  const value =
    typeof raw === "object" && raw !== null && "words" in raw
      ? (raw as { words: unknown }).words
      : raw;
  if (!Array.isArray(value)) {
    throw new Error(`${file} has no words`);
  }
  return value.map((entry) => {
    const record = entry as Record<string, unknown>;
    if (
      typeof record.text !== "string" ||
      typeof record.start !== "number" ||
      typeof record.end !== "number"
    ) {
      throw new Error(`${file} has a malformed word`);
    }
    return { text: record.text, start: record.start, end: record.end };
  });
}

/** Lower-case letters, marks and digits only (spec D3). */
export function normalizeText(text: string): string {
  let out = "";
  for (const char of text.toLowerCase()) {
    if (/[\p{L}\p{M}\p{N}]/u.test(char)) {
      out += char;
    }
  }
  return out;
}

function wordMatches(token: string, word: string): boolean {
  if (token === word) return true;
  const shorter = token.length < word.length ? token : word;
  const longer = token.length < word.length ? word : token;
  return shorter.length >= 3 && longer.startsWith(shorter);
}

/**
 * Locates one sentence in a word-timed transcript and returns its word span.
 *
 * English sentences are matched token by token with a small lookahead, so an
 * edited number ("twelve" against a spoken "11") skips that token only. Thai
 * has no word separators, so its words are consumed character by character
 * against the sentence, which tolerates an inserted syllable. A `cursor` makes
 * the search start after the previous beat, so a repeated phrase is found in
 * order.
 */
export function spanOfSentence(
  words: readonly Word[],
  sentence: string,
  language: ProjectLanguage,
  cursor = 0,
): { first: number; last: number } {
  if (language === "th") {
    const target = normalizeText(sentence);
    let first = -1;
    let index = cursor;
    while (index < words.length) {
      const norm = normalizeText(words[index]!.text);
      if (norm !== "" && (target.startsWith(norm) || norm.startsWith(target.slice(0, 4)))) {
        first = index;
        break;
      }
      index += 1;
    }
    if (first < 0) {
      throw new Error(`the Thai sentence is not in the transcript: ${sentence.slice(0, 30)}`);
    }
    let consumed = 0;
    let last = first;
    for (let current = first; current < words.length && consumed < target.length; current += 1) {
      // The repeat mark is not a word: the Aligner repeats the previous token.
      while (target[consumed] === "ๆ") consumed += 1;
      const norm = normalizeText(words[current]!.text);
      if (norm === "ๆ") continue;
      if (norm !== "" && target.startsWith(norm, consumed)) {
        consumed += norm.length;
        last = current;
      }
    }
    while (target[consumed] === "ๆ") consumed += 1;
    if (consumed < target.length * 0.9) {
      throw new Error(`the Thai sentence only matched ${consumed}/${target.length}: ${sentence.slice(0, 30)}`);
    }
    return { first, last };
  }

  const tokens = sentence
    .split(/\s+/)
    .map(normalizeText)
    .filter((token) => token !== "");
  let index = cursor;
  while (index < words.length && !wordMatches(tokens[0]!, normalizeText(words[index]!.text))) {
    index += 1;
  }
  if (index >= words.length) {
    throw new Error(`the English sentence is not in the transcript: ${sentence.slice(0, 30)}`);
  }
  const first = index;
  let last = index;
  let token = 0;
  while (index < words.length && token < tokens.length) {
    const word = normalizeText(words[index]!.text);
    if (wordMatches(tokens[token]!, word)) {
      last = index;
      token += 1;
      index += 1;
    } else if (token + 1 < tokens.length && wordMatches(tokens[token + 1]!, word)) {
      // The narration skipped this script word (an edited number, for example).
      token += 1;
    } else if (
      index + 1 < words.length &&
      wordMatches(tokens[token]!, normalizeText(words[index + 1]!.text))
    ) {
      // The narration added a word.
      index += 1;
    } else {
      index += 1;
    }
  }
  if (token < Math.ceil(tokens.length * 0.7)) {
    throw new Error(`the English sentence only matched ${token}/${tokens.length}: ${sentence.slice(0, 30)}`);
  }
  return { first, last };
}

export function segmentFor(
  source: string,
  words: readonly Word[],
  sentence: string,
  language: ProjectLanguage,
  cursor: number,
  label: string,
): { piece: FixturePiece; nextCursor: number; start: number; end: number } {
  const span = spanOfSentence(words, sentence, language, cursor);
  const start = words[span.first]!.start;
  const end = words[span.last]!.end;
  return { piece: { kind: "cut", source, start, end, label }, nextCursor: span.last + 1, start, end };
}

async function ffmpeg(args: string[]): Promise<void> {
  await run("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 16 * 1024 * 1024 });
}

async function probeDuration(file: string): Promise<number> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    file,
  ]);
  return Number(stdout.trim());
}

export async function probeStreams(file: string): Promise<Record<string, string>> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,codec_type,width,height,r_frame_rate,sample_rate,channels",
    "-of",
    "json",
    file,
  ]);
  return JSON.parse(stdout) as Record<string, string>;
}

/** Cuts the pieces to 16 kHz mono WAV and joins them. */
export async function joinPieces(
  workspace: string,
  pieces: readonly FixturePiece[],
): Promise<{ audioPath: string; durationSeconds: number; pieceStarts: number[] }> {
  await mkdir(workspace, { recursive: true });
  const parts: string[] = [];
  for (const [index, piece] of pieces.entries()) {
    const out = path.join(workspace, `part-${String(index).padStart(2, "0")}.wav`);
    if (piece.kind === "silence") {
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono",
        "-t",
        piece.seconds.toFixed(3),
        "-c:a",
        "pcm_s16le",
        out,
      ]);
    } else {
      await ffmpeg([
        "-ss",
        piece.start.toFixed(3),
        "-t",
        (piece.end - piece.start).toFixed(3),
        "-i",
        piece.source,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        out,
      ]);
    }
    parts.push(out);
  }

  const joined = path.join(workspace, "joined.wav");
  const args: string[] = [];
  for (const part of parts) args.push("-i", part);
  args.push("-filter_complex", `concat=n=${parts.length}:v=0:a=1`, "-c:a", "pcm_s16le", joined);
  await ffmpeg(args);

  const durationSeconds = await probeDuration(joined);
  const pieceStarts: number[] = [];
  let cursor = 0;
  for (const piece of pieces) {
    pieceStarts.push(cursor);
    cursor += piece.kind === "silence" ? piece.seconds : piece.end - piece.start;
  }
  return { audioPath: joined, durationSeconds, pieceStarts };
}

/** Wraps one audio file in a small video, so it looks like a recording. */
export async function wrapVideo(
  audioPath: string,
  videoPath: string,
  durationSeconds: number,
): Promise<void> {
  await ffmpeg([
    "-i",
    audioPath,
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=25",
    "-t",
    durationSeconds.toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "16000",
    "-movflags",
    "+faststart",
    videoPath,
  ]);
}

/** Joins the pieces and wraps the result in a video. */
export async function renderFixture(
  workspace: string,
  pieces: readonly FixturePiece[],
): Promise<{ videoPath: string; durationSeconds: number; pieceStarts: number[] }> {
  const joined = await joinPieces(workspace, pieces);
  const videoPath = path.join(workspace, "take.mp4");
  await wrapVideo(joined.audioPath, videoPath, joined.durationSeconds);
  return { videoPath, durationSeconds: joined.durationSeconds, pieceStarts: joined.pieceStarts };
}

/** Reads one take's script lines. */
export async function readLines(file: string): Promise<string[]> {
  const text = await readFile(file, "utf8");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Writes a text file and returns its path. */
export async function writeText(file: string, text: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

export type NfrFixture = {
  videoPath: string;
  durationSeconds: number;
  scriptText: string;
  beats: FixtureBeat[];
  language: ProjectLanguage;
};

/** The cached Thai takes and their word timings (spec NFR3). */
export const THAI_SOURCES: readonly string[] = [
  path.join(THAI_DIR, "take-a.wav"),
  path.join(THAI_DIR, "take-b.wav"),
  path.join(THAI_DIR, "take-c.wav"),
  thaiWordsPath("a"),
  thaiWordsPath("b"),
  thaiWordsPath("c"),
  path.join(THAI_DIR, "script.txt"),
  path.join(THAI_DIR, "take-a.txt"),
  path.join(THAI_DIR, "take-b.txt"),
];

/** The cached English narration and its word timings. */
export const ENGLISH_SOURCES: readonly string[] = [
  path.join(ENGLISH_DIR, "narration-v2.wav"),
  path.join(ENGLISH_DIR, "words-v3.json"),
];

/** The English beats: six sentences of the narration, one number edited. */
export const ENGLISH_BEATS: readonly string[] = [
  "October 19, 1998, 2.14 a.m.",
  "A security camera at the Port Ellery ferry terminal records twelve seconds of footage.",
  "A figure.",
  "A red umbrella.",
  "And then nothing.",
  "By sunrise, 2.4 million dollars had vanished from the Halloway Ferry Company.",
];

/** The widest silence between two words inside one span. */
function widestGap(words: readonly Word[], first: number, last: number): number {
  let best = first;
  let width = 0;
  for (let index = first; index < last; index += 1) {
    const gap = words[index + 1]!.start - words[index]!.end;
    if (gap > width) {
      width = gap;
      best = index;
    }
  }
  return (words[best]!.end + words[best + 1]!.start) / 2;
}

function markersFor(
  labels: readonly string[],
  starts: readonly number[],
  plan: ReadonlyArray<{ kind: "start" | "next" | "retry"; beatId: string; attempt: number; label: string }>,
): NewTakeMarker[] {
  return plan.map((entry, seq) => {
    const index = labels.indexOf(entry.label);
    if (index < 0) throw new Error(`the fixture has no piece ${entry.label}`);
    return {
      seq,
      kind: entry.kind,
      beatId: entry.beatId,
      attempt: entry.attempt,
      recordedSeconds: Number((starts[index] ?? 0).toFixed(3)),
    };
  });
}

/**
 * The Thai draft fixture: beats 0-2 from Take B, the spoiled half of beat 3
 * from Take A, the good beat 3 from Take B, beat 4 from Take A, and the wrong
 * number of beat 5 from Take A. One 1.5 s silence sits inside beat 2.
 */
export async function buildThaiDraftFixture(workspace: string): Promise<BuiltFixture> {
  const aWords = await readWords(thaiWordsPath("a"));
  const bWords = await readWords(thaiWordsPath("b"));
  const script = await readLines(path.join(THAI_DIR, "script.txt"));
  const aLines = await readLines(path.join(THAI_DIR, "take-a.txt"));
  const bLines = await readLines(path.join(THAI_DIR, "take-b.txt"));

  const takeA = path.join(THAI_DIR, "take-a.wav");
  const takeB = path.join(THAI_DIR, "take-b.wav");

  const b0 = segmentFor(takeB, bWords, bLines[0]!, "th", 0, "b0");
  const b1 = segmentFor(takeB, bWords, bLines[1]!, "th", b0.nextCursor, "b1");
  const b2Span = spanOfSentence(bWords, bLines[2]!, "th", b1.nextCursor);
  const b2Words = bWords;
  const split = widestGap(b2Words, b2Span.first, b2Span.last);
  const b2Start = b2Words[b2Span.first]!.start;
  const b2End = b2Words[b2Span.last]!.end;
  const spoiled = segmentFor(takeA, aWords, aLines[3]!, "th", 0, "spoiled");
  const good = segmentFor(takeB, bWords, bLines[3]!, "th", b1.nextCursor, "good");
  const b4 = segmentFor(takeA, aWords, aLines[4]!, "th", spoiled.nextCursor, "b4");
  const b5 = segmentFor(takeA, aWords, aLines[5]!, "th", b4.nextCursor, "b5");

  // Typhoon drops about 6.5 s of words after a long inserted pause. The filler
  // puts that loss on disposable audio, so beat 2 still hears its own words on
  // both sides of the pause and the draft trims the gap to 0.3 s.
  const gap = (label: string): FixturePiece => ({ kind: "silence", seconds: 0.4, label });
  const pieces: FixturePiece[] = [
    { ...b0.piece, label: "b0" },
    gap("gap-b0"),
    { ...b1.piece, label: "b1" },
    gap("gap-b1"),
    { kind: "cut", source: takeB, start: b2Start, end: split, label: "b2a" },
    { kind: "silence", seconds: 1.5, label: "pause" },
    { kind: "cut", source: takeB, start: good.piece.kind === "cut" ? (good.piece as { start: number }).start : 0, end: good.piece.kind === "cut" ? (good.piece as { end: number }).end : 0, label: "filler-good" },
    { ...spoiled.piece, label: "filler-spoiled" },
    { kind: "cut", source: takeB, start: split, end: split + 1.3, label: "filler-tail" },
    { kind: "cut", source: takeB, start: split, end: b2End, label: "b2b" },
    gap("gap-b2"),
    { ...spoiled.piece, label: "spoiled" },
    gap("gap-spoiled"),
    { ...good.piece, label: "good" },
    gap("gap-good"),
    { ...b4.piece, label: "b4" },
    gap("gap-b4"),
    { ...b5.piece, label: "b5" },
  ];
  const labels = pieces.map((piece) => piece.label);
  const rendered = await renderFixture(workspace, pieces);

  const spoiltStart = rendered.pieceStarts[labels.indexOf("spoiled")]!;
  const goodStart = rendered.pieceStarts[labels.indexOf("good")]!;
  const b4Start = rendered.pieceStarts[labels.indexOf("b4")]!;
  const pauseStart = rendered.pieceStarts[labels.indexOf("pause")]!;

  return {
    videoPath: rendered.videoPath,
    audioPath: path.join(path.dirname(rendered.videoPath), "joined.wav"),
    durationSeconds: rendered.durationSeconds,
    recordedSeconds: rendered.durationSeconds,
    scriptText: script.join("\n"),
    beats: script.map((text, index) => ({ beatId: `b${index}`, text })),
    language: "th",
    markers: markersFor(labels, rendered.pieceStarts, [
      { kind: "start", beatId: "b0", attempt: 1, label: "b0" },
      { kind: "next", beatId: "b1", attempt: 1, label: "b1" },
      { kind: "next", beatId: "b2", attempt: 1, label: "b2a" },
      { kind: "next", beatId: "b3", attempt: 1, label: "spoiled" },
      { kind: "retry", beatId: "b3", attempt: 2, label: "good" },
      { kind: "next", beatId: "b4", attempt: 1, label: "b4" },
      { kind: "next", beatId: "b5", attempt: 1, label: "b5" },
    ]),
    retried: {
      beatId: "b3",
      spoiled: { start: spoiltStart, end: goodStart },
      good: { start: goodStart, end: b4Start },
    },
    numberBeatId: "b5",
    pause: { start: pauseStart, end: pauseStart + 1.5, insertedSeconds: 1.5 },
  };
}

/**
 * The English draft fixture: the narration's first beats, the fourth spoken
 * twice (a short first reading, then the full sentence), one 1.5 s silence
 * inside beat 5, and the script's beat 2 saying twelve seconds where the
 * narration says eleven.
 */
export async function buildEnglishDraftFixture(workspace: string): Promise<BuiltFixture> {
  const words = await readWords(path.join(ENGLISH_DIR, "words-v3.json"));
  const source = path.join(ENGLISH_DIR, "narration-v2.wav");
  const beats = ENGLISH_BEATS;

  const b0 = spanOfSentence(words, beats[0]!, "en", 0);
  const b1 = spanOfSentence(words, beats[1]!, "en", b0.last + 1);
  const b2 = spanOfSentence(words, beats[2]!, "en", b1.last + 1);
  const b3 = spanOfSentence(words, beats[3]!, "en", b2.last + 1);
  const b4 = spanOfSentence(words, beats[4]!, "en", b3.last + 1);
  const b5 = spanOfSentence(words, beats[5]!, "en", b4.last + 1);

  const cut = (first: number, last: number, label: string): FixturePiece => ({
    kind: "cut",
    source,
    start: words[first]!.start,
    end: words[last]!.end,
    label,
  });

  // A pause after a comma is absorbed into the next whisper token, so the
  // English pause sits between two full words: "dollars" and "had".
  let split: number;
  const dollars = words.findIndex(
    (word, index) => index > b5.first && index < b5.last && normalizeText(word.text) === "dollars",
  );
  if (dollars >= 0) {
    split = (words[dollars]!.end + words[dollars + 1]!.start) / 2;
  } else {
    split = widestGap(words, b5.first, b5.last);
  }
  const gap = (label: string): FixturePiece => ({ kind: "silence", seconds: 0.4, label });
  const pieces: FixturePiece[] = [
    cut(b0.first, b0.last, "b0"),
    gap("gap-b0"),
    cut(b1.first, b1.last, "b1"),
    gap("gap-b1"),
    cut(b2.first, b2.last, "b2"),
    gap("gap-b2"),
    cut(b3.first, Math.min(b3.first + 1, b3.last), "spoiled"),
    gap("gap-spoiled"),
    cut(b3.first, b3.last, "good"),
    gap("gap-good"),
    cut(b4.first, b4.last, "b4"),
    gap("gap-b4"),
    { kind: "cut", source, start: words[b5.first]!.start, end: split, label: "b5a" },
    { kind: "silence", seconds: 1.5, label: "pause" },
    { kind: "cut", source, start: split, end: words[b5.last]!.end, label: "b5b" },
  ];
  const labels = pieces.map((piece) => piece.label);
  const rendered = await renderFixture(workspace, pieces);

  const spoiltStart = rendered.pieceStarts[labels.indexOf("spoiled")]!;
  const goodStart = rendered.pieceStarts[labels.indexOf("good")]!;
  const b4Start = rendered.pieceStarts[labels.indexOf("b4")]!;
  const pauseStart = rendered.pieceStarts[labels.indexOf("pause")]!;

  return {
    videoPath: rendered.videoPath,
    audioPath: path.join(path.dirname(rendered.videoPath), "joined.wav"),
    durationSeconds: rendered.durationSeconds,
    recordedSeconds: rendered.durationSeconds,
    scriptText: beats.join("\n"),
    beats: beats.map((text, index) => ({ beatId: `b${index}`, text })),
    language: "en",
    markers: markersFor(labels, rendered.pieceStarts, [
      { kind: "start", beatId: "b0", attempt: 1, label: "b0" },
      { kind: "next", beatId: "b1", attempt: 1, label: "b1" },
      { kind: "next", beatId: "b2", attempt: 1, label: "b2" },
      { kind: "next", beatId: "b3", attempt: 1, label: "spoiled" },
      { kind: "retry", beatId: "b3", attempt: 2, label: "good" },
      { kind: "next", beatId: "b4", attempt: 1, label: "b4" },
      { kind: "next", beatId: "b5", attempt: 1, label: "b5a" },
    ]),
    retried: {
      beatId: "b3",
      spoiled: { start: spoiltStart, end: goodStart },
      good: { start: goodStart, end: b4Start },
    },
    numberBeatId: "b1",
    pause: { start: pauseStart, end: pauseStart + 1.5, insertedSeconds: 1.5 },
  };
}

/** Joins the three Thai takes and loops them to a fixed length (NFR1). */
export async function buildThaiLongFixture(workspace: string): Promise<NfrFixture> {
  const takes = ["take-a.wav", "take-b.wav", "take-c.wav"].map((name) => ({
    file: path.join(THAI_DIR, name),
    seconds: 0,
  }));
  const pieces: FixturePiece[] = [];
  for (const take of takes) {
    take.seconds = await probeDuration(take.file);
    pieces.push({ kind: "cut", source: take.file, start: 0, end: take.seconds, label: take.file });
  }
  const joined = await joinPieces(workspace, pieces);
  const looped = path.join(workspace, "looped.wav");
  await ffmpeg(["-stream_loop", "-1", "-i", joined.audioPath, "-t", "120", "-c:a", "pcm_s16le", looped]);
  const script = await readLines(path.join(THAI_DIR, "script.txt"));
  return finaliseLongFixture(workspace, looped, "th", script);
}

/** The first 120 s of the English narration (NFR1). */
export async function buildEnglishLongFixture(workspace: string): Promise<NfrFixture> {
  const source = path.join(ENGLISH_DIR, "narration-v2.wav");
  const piece: FixturePiece = { kind: "cut", source, start: 0, end: 120, label: "narration" };
  const rendered = await renderFixture(workspace, [piece]);
  return {
    videoPath: rendered.videoPath,
    durationSeconds: rendered.durationSeconds,
    scriptText: ENGLISH_BEATS.join("\n"),
    beats: ENGLISH_BEATS.map((text, index) => ({ beatId: `b${index}`, text })),
    language: "en",
  };
}

async function finaliseLongFixture(
  workspace: string,
  audio: string,
  language: ProjectLanguage,
  lines: readonly string[],
): Promise<NfrFixture> {
  const durationSeconds = await probeDuration(audio);
  const videoPath = path.join(workspace, "long.mp4");
  await wrapVideo(audio, videoPath, durationSeconds);
  return {
    videoPath,
    durationSeconds,
    scriptText: lines.join("\n"),
    beats: lines.map((text, index) => ({ beatId: `b${index}`, text })),
    language,
  };
}
