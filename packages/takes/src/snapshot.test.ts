import { describe, expect, it } from "vitest";
import { splitBeats } from "./beats";
import { scriptSnapshot } from "./index";

describe("scriptSnapshot", () => {
  it("serializes exactly the beats a take stores", () => {
    const text = "Hello.\nWorld.";

    const snapshot = scriptSnapshot(text);

    expect(snapshot.beats).toEqual(splitBeats(text));
    expect(snapshot.snapshotJson).toBe(
      JSON.stringify([
        { beatId: "b0", text: "Hello." },
        { beatId: "b1", text: "World." },
      ]),
    );
    expect(snapshot.snapshotJson).not.toContain("wordCount");
  });

  it("keeps repeated beat text with distinct ids", () => {
    const snapshot = scriptSnapshot("Hi.\nHi.");

    expect(snapshot.snapshotJson).toBe(
      JSON.stringify([
        { beatId: "b0", text: "Hi." },
        { beatId: "b1", text: "Hi." },
      ]),
    );
  });

  it("returns an empty snapshot for an empty script", () => {
    expect(scriptSnapshot("   ")).toEqual({ beats: [], snapshotJson: "[]" });
  });
});
