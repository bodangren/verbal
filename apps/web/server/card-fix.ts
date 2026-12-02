import { ProjectDb } from "@verbal/core/project-db";
import type { Target } from "@verbal/sequence";
import { canonicalJson } from "@verbal/storyboard/hash";
import { deriveFixTarget, keptExtent } from "@verbal/takes";
import { openSpeechDatabase } from "./speech-db";
import { buildCards, buildTakePlan } from "./review-cards";

/** The card a Fix acts on, as the panel sends it. */
export type FixCardIdentity = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
};

export type CardFixInput = {
  card: FixCardIdentity;
  sequenceId: string;
  expectedRevision: number;
  transcriptVersion: number;
  heardId: string;
};

export type CardFixCheck =
  | { ok: true; targets: Target[]; text: string }
  | { ok: false; code: "card-changed"; message: string };

function changed(message: string): CardFixCheck {
  return { ok: false, code: "card-changed", message };
}

/** One Hear record row, as the binding compares it. */
type HearBindingRow = {
  targets_json: string;
};

/** Reads one Hear record's targets, or null when no Hear wrote it. */
function readHearTargets(root: string, heardId: string): HearBindingRow | null {
  const db = openSpeechDatabase(root);
  try {
    const row = db.prepare("SELECT targets_json FROM hear_records WHERE heard_id = ?").get(heardId) as
      | { targets_json: string }
      | undefined;
    return row === undefined ? null : { targets_json: row.targets_json };
  } finally {
    db.close();
  }
}

/**
 * Re-derives the single Fix span from stored data and binds it to the card
 * and the Hear (spec D14). Card identity, script revision, transcript
 * version, sequence revision, card openness and the span list all refuse with
 * 409 `card-changed` when they differ. The sequence route calls it from the
 * `applyOperation` card check, inside the Insert transaction, so nothing can
 * change between the check and the Insert.
 */
export function checkCardFix(
  db: ProjectDb,
  root: string,
  input: CardFixInput,
): CardFixCheck {
  const row = readHearTargets(root, input.heardId);
  if (row === null) {
    return changed("The Hear changed. Make a new Hear.");
  }
  const take = db.take(input.card.takeId);
  if (take === null) {
    return changed("The take does not exist.");
  }
  if (take.scriptRevision !== input.card.scriptRevision) {
    return changed("The script changed since the card was reviewed. Make a new Hear.");
  }
  if (take.sourceId === null) {
    return changed("The take has no source. Check the card again.");
  }
  const current = db.latestTranscript(take.sourceId);
  if (current === null || current.version !== input.transcriptVersion) {
    return changed("The transcript changed since the card was reviewed. Make a new Hear.");
  }
  const planned = buildTakePlan(db, take, {
    sequenceId: input.sequenceId,
    revision: input.expectedRevision,
    transcriptVersion: input.transcriptVersion,
  });
  if (planned.kind !== "ok") {
    return changed("The draft changed. Check the card again.");
  }
  const built = buildCards(db, take, {
    sequenceId: input.sequenceId,
    revision: input.expectedRevision,
    transcriptVersion: input.transcriptVersion,
  });
  if ("response" in built) {
    return changed("The draft changed. Check the card again.");
  }
  const card = built.cards.find((candidate) => candidate.id.beatId === input.card.beatId);
  if (card === undefined || !card.open) {
    return changed("The card is not open. Check the card again.");
  }
  if (!card.reasons.includes("number") && !card.reasons.includes("name")) {
    return changed("The card no longer names a fixable error.");
  }
  const decision = planned.bundle.plan.beats.find((beat) => beat.beatId === input.card.beatId);
  const attempt = decision?.attempt ?? null;
  if (decision === undefined || attempt === null) {
    return changed("The card is not open. Check the card again.");
  }
  const beat = planned.bundle.beats.find((entry) => entry.id === input.card.beatId);
  if (beat === undefined) {
    return changed("The card is not open. Check the card again.");
  }
  const usableExtents = planned.bundle.plan.attempts
    .filter((candidate) => candidate.beatId === decision.beatId && candidate.usable)
    .flatMap((candidate) => {
      const extent = keptExtent(candidate);
      return extent === null ? [] : [extent];
    });
  const fix = deriveFixTarget({
    beatText: beat.text,
    language: planned.bundle.language,
    reasons: card.reasons,
    words: attempt.words,
    state: planned.bundle.state,
    usableExtents,
  });
  if (fix.kind !== "ready") {
    return changed("The error span changed. Make a new Hear.");
  }
  if (canonicalJson(fix.targets) !== row.targets_json) {
    return changed("The error span changed. Make a new Hear.");
  }
  return { ok: true, targets: fix.targets, text: fix.text };
}
