import { describe, expect, it } from "vitest";
import { errorCopyFor, exportRequestErrorCopy } from "./error-copy";

describe("errorCopyFor", () => {
  it("turns a missing folder into a message with a next step", () => {
    const copy = errorCopyFor(new Error("no folder at /tmp/gone"));

    expect(copy.message).toMatch(/Home or Up/);
    expect(copy.detail).toContain("no folder");
  });

  it("turns a media-less project into a next step", () => {
    expect(errorCopyFor(new Error("project has no media")).message).toMatch(
      /Import a take in Ingest/,
    );
  });

  it("turns an existing project into a next step", () => {
    expect(errorCopyFor(new Error("already exists at /x")).message).toMatch(
      /another name/,
    );
  });

  it("explains a missing Remotion package", () => {
    const raw =
      "Cannot find package '@remotion/bundler' imported from /x/tools/remotion/render.mjs";
    const copy = errorCopyFor(new Error(raw));

    expect(copy.message).toBe(
      "The slide renderer is not installed. Run npm install in tools/remotion, then export again.",
    );
    expect(copy.detail).toBe(raw);
  });

  it("explains a missing Remotion module in either order", () => {
    const raw =
      "Error in tools/remotion/render.mjs: Cannot find module '@remotion/bundler'";
    const copy = errorCopyFor(new Error(raw));

    expect(copy.message).toBe(
      "The slide renderer is not installed. Run npm install in tools/remotion, then export again.",
    );
    expect(copy.detail).toBe(raw);
  });

  it("explains a missing speech engine", () => {
    const raw = "no speech engine is set up: install whisper-cli and a model in /data/verbal";
    const copy = errorCopyFor(new Error(raw));

    expect(copy.message).toBe(
      "No speech engine is set up. Install whisper (see README, Transcription setup) or set OPENAI_API_KEY, then try again.",
    );
    expect(copy.detail).toBe(raw);
  });

  it("explains a missing API key without raw provider text", () => {
    const copy = errorCopyFor(new Error("OPENAI_API_KEY is not set"));

    expect(copy.message).toBe(
      "No speech engine is set up. Install whisper (see README, Transcription setup) or set OPENAI_API_KEY, then try again.",
    );
    expect(copy.detail).toBe("OPENAI_API_KEY is not set");
  });

  it("keeps a fallback message actionable and the raw detail", () => {
    const copy = errorCopyFor(new Error("boom"));

    expect(copy.message).toMatch(/Try again/);
    expect(copy.detail).toBe("boom");
  });

  it("keeps an unrelated error on the fallback", () => {
    expect(errorCopyFor(new Error("disk full")).message).toBe(
      "Something went wrong. Try again, or check the server log.",
    );
  });

  it("shows the text of a body that is too large", () => {
    for (const [raw, next] of [
      ["The recording is too large to save. Record a shorter take.", /shorter take/],
      ["The storyboard is too large to save. Remove scenes or shorten their text.", /Remove scenes/],
    ] as const) {
      const copy = errorCopyFor(new Error(raw));

      expect(copy.message).toBe(raw);
      expect(copy.message).toMatch(next);
      expect(copy.detail).toBe(raw);
    }
  });
});

describe("errorCopyFor and a name of the person", () => {
  const FALLBACK = "Something went wrong. Try again, or check the server log.";
  const folder = (name: string) =>
    `Verbal cannot save the export as "${name}.mp4", because that name is a folder.`;
  const job = (name: string) => `FFmpeg failed: /p/exports/${name}.partial.mp4: Invalid argument`;

  it.each([
    "File name too long",
    "ENAMETOOLONG: name too long, x",
    "project has no media",
    "no folder at x",
    "does not exist",
    "no transcript",
    "transcript not found",
    "already exists",
    "must be an absolute path",
    "cancelled",
    "the destination changed while the export ran",
    "is too large to save",
    "no speech engine",
    "Cannot find module remotion",
  ])("takes no cause from the name %s", (name) => {
    for (const sentence of [folder(name), job(name)]) {
      expect(errorCopyFor(new Error(sentence)).message, sentence).toBe(FALLBACK);
    }
  });

  it.each([
    "ENAMETOOLONG: name too long, open '/p/talk.partial.mp4'",
    "cannot check the export destination: ENAMETOOLONG",
    "ffmpeg exited with code 1: [out#0/mp4 @ 0x1] Error opening output /p/a.mp4: File name too long\nError opening output files: File name too long",
  ])("still says that a name is too long for %s", (sentence) => {
    expect(errorCopyFor(new Error(sentence)).message).toBe(
      "A file or folder name is too long. Use a shorter name, then try again.",
    );
  });

  it.each([
    ["the project at /p/demo has no media", /Import a take/],
    ["no media file at /p/demo/takes/a.mp4", /Import a take/],
    ["no transcript at /p/demo", /Transcribe it/],
    ["no transcript version 2 for source s1", /Transcribe it/],
    ["The project has no transcript.", /Transcribe it/],
    ["a project already exists at /p/demo", /another name/],
    ["The take does not exist.", /could not be opened/],
    ["revision 4 does not exist", /could not be opened/],
    ["external media paths must be absolute: talk.mp4", /from the browser/],
    ["transcription cancelled", /was cancelled/],
    ["export cancelled", /was cancelled/],
    ["The destination changed while the export ran. The export did not replace it.", /Press Export Video again/],
    [
      "The export was not saved, because something else has the name provenance.j1.partial in the folder of the output file.",
      /^The export was not saved, .+ output file\. Press Export Video again\.$/,
    ],
  ])("keeps the copy of the sentence %s", (sentence, copy) => {
    expect(errorCopyFor(new Error(sentence)).message).toMatch(copy);
  });
});

describe("the copy for a recording at the output path", () => {
  const SENTENCE = "This file is a recording of this project. Choose another name.";

  it("says that the export did not start, and what to do", () => {
    const refused = Object.assign(new Error(SENTENCE), { status: 400 });

    expect(exportRequestErrorCopy(refused).message).toBe(
      `The export did not start. ${SENTENCE} Then press Export Video again.`,
    );
  });

  it("keeps the sentence for a job that failed before the rename", () => {
    expect(errorCopyFor(new Error(SENTENCE)).message).toBe(
      "This file is a recording of this project. Choose another name, then press Export Video again.",
    );
  });
});
