import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ProjectError } from "@verbal/core";
import { inTransaction, openSpeechDatabase } from "./speech-db";

export type SpeechPricingRow = {
  model: string;
  revision: number;
  currency: "USD";
  usdPerCharacter: number;
  firstUseFeeUsd: number;
  approvedBy: string;
  approvedAt: string;
};

export type SpeechLiveLanguageRow = {
  language: "th" | "en";
  model: string;
  probeId: string;
  approvedBy: string;
  approvedAt: string;
};

export type SetSpeechPricingInput = {
  model: string;
  usdPerCharacter: number;
  firstUseFeeUsd: number;
  approvedBy: string;
};

export type ApproveSpeechLanguageInput = {
  language: "th" | "en";
  model: string;
  probeId: string;
  approvedBy: string;
};

export type ApproveSpeechTextInput = {
  language: "th";
  text: string;
  approvedBy: string;
};

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProjectError("invalid-document", `${field} must be a non-empty string`);
  }
  return value.trim();
}

function readPricingRow(row: Record<string, unknown>): SpeechPricingRow {
  return {
    model: String(row["model"]),
    revision: Number(row["revision"]),
    currency: "USD",
    usdPerCharacter: Number(row["usd_per_character"]),
    firstUseFeeUsd: Number(row["first_use_fee_usd"]),
    approvedBy: String(row["approved_by"]),
    approvedAt: String(row["approved_at"]),
  };
}

export function pricingFromDb(db: DatabaseSync, model: string): SpeechPricingRow | null {
  const row = db.prepare("SELECT * FROM speech_pricing WHERE model = ?").get(model) as
    Record<string, unknown> | undefined;
  return row ? readPricingRow(row) : null;
}

export function readSpeechPricing(root: string, model: string): SpeechPricingRow | null {
  const db = openSpeechDatabase(root);
  try {
    return pricingFromDb(db, model);
  } finally {
    db.close();
  }
}

/** Owner-only pricing write. A second write increments the revision. */
export function setSpeechPricing(
  root: string,
  input: SetSpeechPricingInput,
  now: () => Date = () => new Date(),
): SpeechPricingRow {
  const model = requireText(input.model, "model");
  const approvedBy = requireText(input.approvedBy, "approver");
  if (!Number.isFinite(input.usdPerCharacter) || input.usdPerCharacter <= 0) {
    throw new ProjectError("invalid-document", "the rate must be greater than zero");
  }
  if (!Number.isFinite(input.firstUseFeeUsd) || input.firstUseFeeUsd < 0) {
    throw new ProjectError("invalid-document", "the first-use fee must not be negative");
  }

  const db = openSpeechDatabase(root);
  try {
    return inTransaction(db, () => {
      const existing = pricingFromDb(db, model);
      const revision = existing === null ? 1 : existing.revision + 1;
      const approvedAt = now().toISOString();
      db.prepare(
        `INSERT INTO speech_pricing
           (model, revision, currency, usd_per_character, first_use_fee_usd, approved_by, approved_at)
         VALUES (?, ?, 'USD', ?, ?, ?, ?)
         ON CONFLICT (model) DO UPDATE SET
           revision = excluded.revision,
           currency = excluded.currency,
           usd_per_character = excluded.usd_per_character,
           first_use_fee_usd = excluded.first_use_fee_usd,
           approved_by = excluded.approved_by,
           approved_at = excluded.approved_at`,
      ).run(model, revision, input.usdPerCharacter, input.firstUseFeeUsd, approvedBy, approvedAt);
      return {
        model,
        revision,
        currency: "USD" as const,
        usdPerCharacter: input.usdPerCharacter,
        firstUseFeeUsd: input.firstUseFeeUsd,
        approvedBy,
        approvedAt,
      };
    });
  } finally {
    db.close();
  }
}

export function liveLanguageFromDb(
  db: DatabaseSync,
  language: string,
): SpeechLiveLanguageRow | null {
  const row = db.prepare("SELECT * FROM speech_live_languages WHERE language = ?").get(language) as
    Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    language: row["language"] === "th" ? "th" : "en",
    model: String(row["model"]),
    probeId: String(row["probe_id"]),
    approvedBy: String(row["approved_by"]),
    approvedAt: String(row["approved_at"]),
  };
}

/** Owner-only language eligibility. */
export function approveSpeechLanguage(
  root: string,
  input: ApproveSpeechLanguageInput,
  now: () => Date = () => new Date(),
): SpeechLiveLanguageRow {
  if (input.language !== "th" && input.language !== "en") {
    throw new ProjectError("invalid-document", "language must be th or en");
  }
  const model = requireText(input.model, "model");
  const probeId = requireText(input.probeId, "probe id");
  const approvedBy = requireText(input.approvedBy, "approver");
  const approvedAt = now().toISOString();

  const db = openSpeechDatabase(root);
  try {
    db.prepare(
      `INSERT INTO speech_live_languages
         (language, model, probe_id, approved_by, approved_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (language) DO UPDATE SET
         model = excluded.model,
         probe_id = excluded.probe_id,
         approved_by = excluded.approved_by,
         approved_at = excluded.approved_at`,
    ).run(input.language, model, probeId, approvedBy, approvedAt);
    return { language: input.language, model, probeId, approvedBy, approvedAt };
  } finally {
    db.close();
  }
}

export function speechTextHash(text: string): string {
  return createHash("sha256").update(text.trim().normalize("NFC")).digest("hex");
}

export function isSpeechTextApprovedInDb(
  db: DatabaseSync,
  language: string,
  text: string,
): boolean {
  if (language !== "th") return true;
  const row = db
    .prepare("SELECT text_hash FROM speech_live_texts WHERE text_hash = ? AND language = 'th'")
    .get(speechTextHash(text)) as { text_hash?: string } | undefined;
  return row !== undefined;
}

/** Owner-only approval of one exact Thai text. */
export function approveSpeechText(
  root: string,
  input: ApproveSpeechTextInput,
  now: () => Date = () => new Date(),
): { textHash: string; language: "th"; approvedBy: string; approvedAt: string } {
  if (input.language !== "th") {
    throw new ProjectError("invalid-document", "only Thai text needs approval");
  }
  if (typeof input.text !== "string" || input.text.trim() === "") {
    throw new ProjectError("invalid-document", "text must not be empty");
  }
  const approvedBy = requireText(input.approvedBy, "approver");
  const textHash = speechTextHash(input.text);
  const approvedAt = now().toISOString();

  const db = openSpeechDatabase(root);
  try {
    db.prepare(
      `INSERT INTO speech_live_texts (text_hash, language, approved_by, approved_at)
       VALUES (?, 'th', ?, ?)
       ON CONFLICT (text_hash) DO UPDATE SET
         language = 'th',
         approved_by = excluded.approved_by,
         approved_at = excluded.approved_at`,
    ).run(textHash, approvedBy, approvedAt);
    return { textHash, language: "th", approvedBy, approvedAt };
  } finally {
    db.close();
  }
}
