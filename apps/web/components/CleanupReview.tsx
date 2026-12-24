import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  categoryCheckState,
  confidenceWord,
  isEligible,
  retuneAggressiveness,
  toggleCategoryIds,
  toggleRowId,
  type Acceptance,
  type AudioFix,
  type CleanupProposal,
  type ProposalCategory,
} from "@verbal/cleanup";
import { formatClock } from "../lib/timecode";

/** The review label of one proposal category (spec FR3). */
const CATEGORY_LABEL: Record<ProposalCategory, string> = {
  filler: "Filler Words",
  stutter: "Stutters",
  "dead-air": "Dead Air",
  "false-start": "False Starts",
  repetition: "Repetitions",
};

const CATEGORY_ORDER: readonly ProposalCategory[] = [
  "filler",
  "stutter",
  "repetition",
  "dead-air",
  "false-start",
];

/** One review row: the proposal in context, named by its words and time. */
export type CleanupRowView = {
  id: string;
  before: string;
  words: string;
  after: string;
  atSeconds: number;
};

export type CleanupReviewProps = {
  proposals: readonly CleanupProposal[];
  rows: readonly CleanupRowView[];
  audioFixes: readonly AudioFix[];
  acceptance: Acceptance;
  onAcceptanceChange: (acceptance: Acceptance) => void;
  removeCount: number;
  /** `onRefused` runs when the removal does not happen. */
  onRemove: (onRefused: () => void) => void;
  onSelectRow: (id: string) => void;
  busy?: boolean;
  refreshFailed?: boolean;
  /** True while no settled answer for the view exists yet: first read, recovery
   *  read or a refetch. The empty line states a result, so it waits. */
  pending?: boolean;
  onRetry?: () => void;
};

/** The row words in context: one space between adjacent non-empty parts. */
function RowContext({ row }: { row: CleanupRowView }) {
  const parts: ReactNode[] = [];
  const add = (part: ReactNode) => {
    if (parts.length > 0) parts.push(" ");
    parts.push(part);
  };
  if (row.before !== "") {
    add(
      <span key="before" className="cleanup__before">
        {row.before}
      </span>,
    );
  }
  if (row.words !== "") add(<s key="words">{row.words}</s>);
  if (row.after !== "") {
    add(
      <span key="after" className="cleanup__after">
        {row.after}
      </span>,
    );
  }
  return <>{parts}</>;
}

/** The checkbox of one category, including its mixed state. */
function CategoryCheckbox({
  label,
  category,
  proposals,
  acceptance,
  onChange,
}: {
  label: string;
  category: ProposalCategory;
  proposals: readonly CleanupProposal[];
  acceptance: Acceptance;
  onChange: (next: Acceptance) => void;
}) {
  const state = categoryCheckState(acceptance, proposals, category);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = state === "mixed";
  }, [state]);
  return (
    <label className="cleanup__select-all">
      <input
        ref={ref}
        type="checkbox"
        aria-label={`Select all ${label}`}
        checked={state === "checked"}
        disabled={state === "disabled"}
        onChange={() => onChange(toggleCategoryIds(acceptance, proposals, category))}
      />
      Select all {label}
    </label>
  );
}

/**
 * Review surface for cleanup proposals (spec FR3). One card per category with
 * a count; one review list at a time; each row names its words and time,
 * shows confidence as a word, and moves the id and cover to a details line.
 * The empty line states a result, so it waits for a settled answer.
 */
export function CleanupReview({
  proposals,
  rows,
  audioFixes,
  acceptance,
  onAcceptanceChange,
  removeCount,
  onRemove,
  onSelectRow,
  busy = false,
  refreshFailed = false,
  pending = false,
  onRetry,
}: CleanupReviewProps) {
  const [openCategory, setOpenCategory] = useState<ProposalCategory | null>(null);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // A proposal without a row (unmapped or removed words) is not offered.
  const mapped = proposals.filter((proposal) => byId.has(proposal.id));
  const categories = CATEGORY_ORDER.filter((category) =>
    mapped.some((proposal) => proposal.category === category),
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  /** The checked ids at the Remove press, kept until the removal is acknowledged. */
  const removePendingRef = useRef<readonly string[] | null>(null);

  const requestRemove = () => {
    removePendingRef.current = [...acceptance.ids];
    onRemove(() => {
      removePendingRef.current = null;
    });
  };

  // Retry goes away with its alert, so the section takes the focus first.
  const requestRetry = () => {
    sectionRef.current?.focus({ preventScroll: true });
    onRetry?.();
  };

  // Focus must not fall to the body when the pressed Remove button goes away.
  // After the acknowledged removal and the read of the new list, a lost focus
  // moves to the first Review toggle, or to the section when no card remains.
  useEffect(() => {
    const removePending = removePendingRef.current;
    if (removePending === null) return;
    // The cards are gone while the list reads, so a toggle cannot keep focus.
    if (busy || (pending && !refreshFailed)) return;
    const shown = new Set(
      proposals
        .filter((proposal) => rows.some((row) => row.id === proposal.id))
        .map((proposal) => proposal.id),
    );
    if (removePending.some((id) => shown.has(id) && acceptance.ids.includes(id))) return;
    removePendingRef.current = null;
    // A disabled button cannot keep focus, so it counts as lost.
    const active = document.activeElement;
    if (active !== null && active !== document.body && !active.matches(":disabled")) return;
    const toggle = sectionRef.current?.querySelector<HTMLButtonElement>(".cleanup__card-header button");
    if (toggle !== undefined && toggle !== null) toggle.focus();
    else sectionRef.current?.focus();
  }, [proposals, rows, acceptance.ids, busy, pending, refreshFailed]);

  return (
    <section ref={sectionRef} className="cleanup" aria-label="Cleanup review" tabIndex={-1}>
      {audioFixes.length > 0 && (
        <div className="cleanup__audio">
          <h4>Audio Fixes</h4>
          <ul className="cleanup__audio-list">
            {audioFixes.map((fix) => (
              <li key={fix.id} className="cleanup__audio-fix" data-kind={fix.kind}>
                <span className="cleanup__badge">{fix.kind.toUpperCase()}</span>
                <span>{fix.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <label className="cleanup__aggressiveness">
        <span className="cleanup__aggressiveness-label">Aggressiveness</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={acceptance.aggressiveness}
          aria-label="Aggressiveness"
          aria-valuetext={`${Math.round(acceptance.aggressiveness * 100)}%`}
          onChange={(event) =>
            onAcceptanceChange(
              retuneAggressiveness(acceptance, mapped, Number(event.target.value)),
            )
          }
        />
        <span className="cleanup__aggressiveness-value">
          {Math.round(acceptance.aggressiveness * 100)}%
        </span>
      </label>

      {categories.map((category) => {
        const label = CATEGORY_LABEL[category];
        const inCategory = mapped.filter((proposal) => proposal.category === category);
        const open = openCategory === category;
        return (
          <article className="cleanup__card" key={category} data-category={category}>
            <header className="cleanup__card-header">
              <h4>{`${label} · ${inCategory.length} Found`}</h4>
              <button
                type="button"
                className="button"
                aria-expanded={open}
                onClick={() => setOpenCategory(open ? null : category)}
              >
                Review {label}
              </button>
            </header>
            {open && (
              <div className="cleanup__review">
                <CategoryCheckbox
                  label={label}
                  category={category}
                  proposals={mapped}
                  acceptance={acceptance}
                  onChange={onAcceptanceChange}
                />
                <ul className="cleanup__rows">
                  {inCategory.map((proposal) => {
                    const row = byId.get(proposal.id);
                    if (row === undefined) return null;
                    const eligible = isEligible(proposal, acceptance.aggressiveness);
                    return (
                      <li key={proposal.id} className="cleanup__row" data-category={category}>
                        <label className="cleanup__row-check">
                          <input
                            type="checkbox"
                            aria-label={`Remove “${row.words}” at ${formatClock(row.atSeconds)}`}
                            checked={acceptance.ids.includes(proposal.id)}
                            disabled={!eligible}
                            onChange={() => onAcceptanceChange(toggleRowId(acceptance, mapped, proposal.id))}
                          />
                        </label>
                        <button
                          type="button"
                          className="cleanup__row-context"
                          onClick={() => onSelectRow(proposal.id)}
                        >
                          <RowContext row={row} />
                        </button>
                        <span className="cleanup__meta">
                          <span className="cleanup__time">{formatClock(row.atSeconds)}</span>
                          <span className="cleanup__confidence">
                            {confidenceWord(proposal.confidence)}
                          </span>
                        </span>
                        <span className="cleanup__details">
                          {proposal.id} · Cover: {proposal.cover}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </article>
        );
      })}

      {!pending && mapped.length === 0 && !refreshFailed && (
        <p className="cleanup__empty">No filler words, stutters, or repetitions found.</p>
      )}

      {refreshFailed && (
        <div className="cleanup__refresh" role="alert">
          <p>The transcript changed. Refresh Cleanup.</p>
          {onRetry !== undefined && (
            <button type="button" className="button" onClick={requestRetry}>
              Retry
            </button>
          )}
        </div>
      )}

      <div className="cleanup__actions">
        <button
          type="button"
          className="button button--primary"
          disabled={removeCount === 0 || busy || refreshFailed}
          onClick={requestRemove}
        >
          Remove {removeCount}
        </button>
      </div>
    </section>
  );
}
