// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildReport } from "./verify-export.mjs";

const probe = {
  streams: [
    { codec_type: "video", codec_name: "h264", width: 640, height: 360, nb_read_frames: "90" },
    { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
  format: { duration: "3.000000" },
};
const clean = { probe, blackLog: "", freezeLog: "", flatnessLog: "", expected: 90 };

describe("verify-export", () => {
  it("passes a stereo file with the planned frames", () => {
    const report = buildReport(clean);
    expect(report.failures).toEqual([]);
    expect(report.frames).toEqual({ actual: 90, expected: 90, ok: true });
    expect(report.video.codec).toBe("h264");
    expect(report.audio).toEqual({ codec: "aac", present: true, sampleRate: 48000, stereo: true });
    expect(report.durationSeconds).toBe(3);
    expect(report.stuckAudio).toEqual({ repeats: 0, ok: true });
  });

  it("fails on another frame count, mono sound and a missing video stream", () => {
    expect(buildReport({ ...clean, expected: 91 }).frames.ok).toBe(false);
    expect(buildReport({ ...clean, expected: 91 }).failures).toEqual(["frame mismatch: 90, plan 91"]);
    const mono = { ...probe, streams: [probe.streams[0], { ...probe.streams[1], channels: 1 }] };
    expect(buildReport({ ...clean, probe: mono }).failures).toEqual(["audio is not stereo: 1 channels"]);
    const silent = { ...probe, streams: [] };
    expect(buildReport({ ...clean, probe: silent }).failures).toEqual([
      "no video stream",
      "video frame count is unavailable",
      "no audio stream",
    ]);
  });

  it("reads black and freeze intervals, and ends an open one at the end of the file", () => {
    const report = buildReport({
      ...clean,
      blackLog: "[blackdetect @ 0x1] black_start:0 black_end:0.6 black_duration:0.6\n",
      freezeLog:
        "[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 1\n" +
        "[freezedetect @ 0x1] lavfi.freezedetect.freeze_end: 2\n" +
        "[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 2.5\n",
    });
    expect(report.black.intervals).toEqual([{ start: 0, end: 0.6 }]);
    expect(report.freeze.intervals).toEqual([
      { start: 1, end: 2 },
      { start: 2.5, end: 3 },
    ]);
  });

  it("fails when the same spectrum repeats 60 times", () => {
    const log = (count) =>
      Array.from({ length: count }, () => "lavfi.aspectralstats.1.flatness=0.5").join("\n");
    expect(buildReport({ ...clean, flatnessLog: log(61) }).stuckAudio).toEqual({ repeats: 59, ok: true });
    const stuck = buildReport({ ...clean, flatnessLog: log(62) });
    expect(stuck.stuckAudio).toEqual({ repeats: 60, ok: false });
    expect(stuck.failures).toEqual(["stuck-audio repeats 60 in the first 60 s (limit 60)"]);
  });
});
