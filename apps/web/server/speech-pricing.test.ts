import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectDb } from "@verbal/core/project-db";
import {
  approveSpeechLanguage,
  approveSpeechText,
  readSpeechPricing,
  setSpeechPricing,
} from "./speech-pricing";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function project(): string {
  const parent = mkdtempSync(path.join(tmpdir(), "verbal-pricing-"));
  const root = path.join(parent, "project");
  ProjectDb.create(root, { name: "Pricing" }).close();
  roots.push(parent);
  return root;
}

describe("speech pricing", () => {
  it("writes and increments the owner revision", () => {
    const root = project();
    expect(readSpeechPricing(root, "speech-2.8-hd")).toBeNull();

    const first = setSpeechPricing(root, {
      model: "speech-2.8-hd",
      usdPerCharacter: 0.0001,
      firstUseFeeUsd: 0.01,
      approvedBy: "owner",
    });
    const second = setSpeechPricing(root, {
      model: "speech-2.8-hd",
      usdPerCharacter: 0.0002,
      firstUseFeeUsd: 0,
      approvedBy: "owner-2",
    });

    expect(first).toMatchObject({ revision: 1, currency: "USD", usdPerCharacter: 0.0001 });
    expect(second).toMatchObject({ revision: 2, usdPerCharacter: 0.0002, approvedBy: "owner-2" });
    expect(readSpeechPricing(root, "speech-2.8-hd")).toEqual(second);
  });

  it("refuses a negative rate or fee and an empty approver", () => {
    const root = project();
    expect(() =>
      setSpeechPricing(root, {
        model: "speech-2.8-hd",
        usdPerCharacter: -0.1,
        firstUseFeeUsd: 0,
        approvedBy: "owner",
      }),
    ).toThrow(/rate/i);
    expect(() =>
      setSpeechPricing(root, {
        model: "speech-2.8-hd",
        usdPerCharacter: 0.1,
        firstUseFeeUsd: -0.01,
        approvedBy: "owner",
      }),
    ).toThrow(/fee/i);
    expect(() =>
      setSpeechPricing(root, {
        model: "speech-2.8-hd",
        usdPerCharacter: 0.1,
        firstUseFeeUsd: 0,
        approvedBy: " ",
      }),
    ).toThrow(/approver/i);
  });

  it("records one live language and the exact Thai text hash", () => {
    const root = project();
    approveSpeechLanguage(root, {
      language: "en",
      model: "speech-2.8-hd",
      probeId: "probe-en",
      approvedBy: "owner",
    });
    approveSpeechText(root, {
      language: "th",
      text: "สวัสดีครับ",
      approvedBy: "owner",
    });

    const db = new DatabaseSync(path.join(root, "project.db"));
    try {
      expect(db.prepare("SELECT language, model FROM speech_live_languages").all()).toEqual([
        { language: "en", model: "speech-2.8-hd" },
      ]);
      expect(db.prepare("SELECT language FROM speech_live_texts").all()).toEqual([
        { language: "th" },
      ]);
    } finally {
      db.close();
    }
  });
});
