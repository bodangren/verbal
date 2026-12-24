import {
  DEFAULT_ACCEPTANCE,
  type Acceptance,
  type CleanupProposal,
  type ProposalCategory,
} from "./types";

export { DEFAULT_ACCEPTANCE };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Aggressiveness maps to a confidence threshold: 0 requires certainty, 1 accepts anything. */
export function thresholdFor(aggressiveness: number): number {
  // 1 - 0.7 is 0.30000000000000004, so a score exactly on the boundary would
  // fail. Round to six places: the slider steps in hundredths at most.
  return Math.round((1 - clamp(aggressiveness, 0, 1)) * 1e6) / 1e6;
}

export function isEnabled(proposal: CleanupProposal, acceptance: Acceptance): boolean {
  return (
    acceptance.categories.includes(proposal.category) || acceptance.ids.includes(proposal.id)
  );
}

/**
 * The proposals an acceptance setting actually removes.
 *
 * A proposal must be enabled (by category or id) and must clear the
 * aggressiveness threshold.
 */
export function resolveAccepted(
  proposals: readonly CleanupProposal[],
  acceptance: Acceptance,
): CleanupProposal[] {
  const threshold = thresholdFor(acceptance.aggressiveness);

  return proposals.filter(
    (proposal) => isEnabled(proposal, acceptance) && proposal.confidence >= threshold,
  );
}

export function toggleCategory(
  acceptance: Acceptance,
  category: ProposalCategory,
): Acceptance {
  const categories = acceptance.categories.includes(category)
    ? acceptance.categories.filter((entry) => entry !== category)
    : [...acceptance.categories, category];

  return { ...acceptance, categories };
}

export function toggleProposal(acceptance: Acceptance, id: string): Acceptance {
  const ids = acceptance.ids.includes(id)
    ? acceptance.ids.filter((entry) => entry !== id)
    : [...acceptance.ids, id];

  return { ...acceptance, ids };
}

export function withAggressiveness(acceptance: Acceptance, value: number): Acceptance {
  return { ...acceptance, aggressiveness: clamp(value, 0, 1) };
}

/** The three confidence words a proposal can show (FR3). */
export type ConfidenceWord = "High" | "Medium" | "Low";

/** High from 0.9, Medium from 0.7 and Low below 0.7, as one word. */
export function confidenceWord(confidence: number): ConfidenceWord {
  if (confidence >= 0.9) return "High";
  if (confidence >= 0.7) return "Medium";
  return "Low";
}

/** True when a proposal clears the threshold of the aggressiveness. */
export function isEligible(proposal: CleanupProposal, aggressiveness: number): boolean {
  return proposal.confidence >= thresholdFor(aggressiveness);
}

/** The state of one category checkbox (F4). */
export type CheckState = "unchecked" | "checked" | "mixed" | "disabled";

/** The eligible proposals of one category, in list order. */
function eligibleOf(
  rows: readonly CleanupProposal[],
  category: ProposalCategory,
  aggressiveness: number,
): CleanupProposal[] {
  return rows.filter(
    (row) => row.category === category && isEligible(row, aggressiveness),
  );
}

/** The state of a category checkbox: no eligible row disables it (F4). */
export function categoryCheckState(
  acceptance: Acceptance,
  rows: readonly CleanupProposal[],
  category: ProposalCategory,
): CheckState {
  const eligible = eligibleOf(rows, category, acceptance.aggressiveness);
  if (eligible.length === 0) return "disabled";
  const checked = eligible.filter((row) => acceptance.ids.includes(row.id)).length;
  if (checked === 0) return "unchecked";
  return checked === eligible.length ? "checked" : "mixed";
}

/** The ids the acceptance checks, in list order, ignoring categories (F4). */
export function checkedRows(
  rows: readonly CleanupProposal[],
  acceptance: Acceptance,
): CleanupProposal[] {
  return rows.filter(
    (row) => acceptance.ids.includes(row.id) && isEligible(row, acceptance.aggressiveness),
  );
}

/**
 * Checks every eligible row of a category unless all are checked, then clears
 * them. Ineligible rows are never touched (F4).
 */
export function toggleCategoryIds(
  acceptance: Acceptance,
  rows: readonly CleanupProposal[],
  category: ProposalCategory,
): Acceptance {
  const eligible = eligibleOf(rows, category, acceptance.aggressiveness);
  if (eligible.length === 0) return acceptance;
  const ids = new Set(acceptance.ids);
  const allChecked = eligible.every((row) => ids.has(row.id));
  for (const row of eligible) {
    if (allChecked) ids.delete(row.id);
    else ids.add(row.id);
  }
  return { ...acceptance, ids: [...ids] };
}

/** Checks or clears one eligible row and leaves the rest alone (F4). */
export function toggleRowId(
  acceptance: Acceptance,
  rows: readonly CleanupProposal[],
  id: string,
): Acceptance {
  const row = rows.find((candidate) => candidate.id === id);
  if (row === undefined || !isEligible(row, acceptance.aggressiveness)) return acceptance;
  return {
    ...acceptance,
    ids: acceptance.ids.includes(id)
      ? acceptance.ids.filter((entry) => entry !== id)
      : [...acceptance.ids, id],
  };
}

/**
 * Moves the aggressiveness and drops checked ids that are no longer eligible or
 * no longer listed. A newly eligible row stays unchecked (F4).
 */
export function retuneAggressiveness(
  acceptance: Acceptance,
  rows: readonly CleanupProposal[],
  value: number,
): Acceptance {
  const aggressiveness = clamp(value, 0, 1);
  const ids = acceptance.ids.filter((id) => {
    const row = rows.find((candidate) => candidate.id === id);
    return row !== undefined && isEligible(row, aggressiveness);
  });
  return { ...acceptance, aggressiveness, ids };
}

