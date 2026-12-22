#!/usr/bin/env node
// The mechanical checks of one exported video, for a machine without the local check script.
// `npm run e2e` runs it through VERBAL_VERIFY_SH.
//
// Usage: node tools/ci/verify-export.mjs --json <mp4> [expected video frames]
// Prints one JSON report. Exit: 0 pass, 1 black or freeze findings, 2 failure.
// Loudness is not measured: each walkthrough journey judges it itself.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const STUCK_REPEAT_LIMIT = 60;

function intervals(log, prefix, end) {
  const read = (key) =>
    [...log.matchAll(new RegExp(`${prefix}_${key}:\\s*([0-9.]+)`, "g"))].map((match) => Number(match[1]));
  const ends = read("end");
  return read("start").map((start, index) => ({ start, end: ends[index] ?? Math.max(start, end) }));
}

export function buildReport({ probe, blackLog, freezeLog, flatnessLog, expected }) {
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  const actual = video?.nb_read_frames === undefined ? null : Number(video.nb_read_frames);
  const durationSeconds = Number(probe.format.duration);
  const flatness = [...flatnessLog.matchAll(/flatness=([0-9.eE+-]+)/g)].map((match) => Number(match[1]));
  const repeats = flatness.filter((value, index) => index >= 2 && value > 0 && value === flatness[index - 2]).length;

  const failures = [];
  if (video === undefined) failures.push("no video stream");
  if (actual === null) failures.push("video frame count is unavailable");
  else if (expected !== null && actual !== expected) failures.push(`frame mismatch: ${actual}, plan ${expected}`);
  if (audio === undefined) failures.push("no audio stream");
  else if (audio.channels !== 2) failures.push(`audio is not stereo: ${audio.channels} channels`);
  if (repeats >= STUCK_REPEAT_LIMIT) {
    failures.push(`stuck-audio repeats ${repeats} in the first 60 s (limit ${STUCK_REPEAT_LIMIT})`);
  }

  return {
    frames: { actual, expected, ok: actual !== null && (expected === null || actual === expected) },
    video: { codec: video?.codec_name ?? null },
    audio: {
      codec: audio?.codec_name ?? null,
      present: audio !== undefined,
      sampleRate: audio === undefined ? null : Number(audio.sample_rate),
      stereo: audio?.channels === 2,
    },
    durationSeconds,
    stuckAudio: { repeats, ok: repeats < STUCK_REPEAT_LIMIT },
    black: { intervals: intervals(blackLog, "black", durationSeconds) },
    freeze: { intervals: intervals(freezeLog, "freeze", durationSeconds) },
    failures,
  };
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 64 });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${(result.error?.message ?? result.stderr).slice(-400)}`);
  }
  return result;
}

const filter = (file, args) => run("ffmpeg", ["-hide_banner", "-nostats", ...args(file), "-f", "null", "-"]);

function measure(file, expected) {
  const probe = JSON.parse(
    run("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-show_entries",
      "stream=codec_type,codec_name,channels,sample_rate,nb_read_frames:format=duration",
      "-of",
      "json",
      file,
    ]).stdout,
  );
  const black = filter(file, (input) => ["-i", input, "-vf", "blackdetect=d=0.5:pix_th=0.10", "-an"]);
  const freeze = filter(file, (input) => ["-i", input, "-vf", "freezedetect=n=0.001:d=1.0", "-an"]);
  const flatness = filter(file, (input) => [
    "-t",
    "60",
    "-i",
    input,
    "-map",
    "0:a",
    "-af",
    "aformat=channel_layouts=mono,asetnsamples=48000,aspectralstats=measure=flatness,ametadata=print:key=lavfi.aspectralstats.1.flatness:file=-",
  ]);
  return buildReport({
    probe,
    blackLog: black.stderr,
    freezeLog: freeze.stderr,
    flatnessLog: flatness.stdout,
    expected,
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, frames] = process.argv.slice(2).filter((argument) => argument !== "--json");
  try {
    if (file === undefined) throw new Error("usage: verify-export.mjs --json <mp4> [expected frames]");
    const report = measure(file, frames === undefined ? null : Number(frames));
    console.log(JSON.stringify(report));
    const review = report.black.intervals.length > 0 || report.freeze.intervals.length > 0;
    process.exitCode = report.failures.length > 0 ? 2 : review ? 1 : 0;
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 2;
  }
}
