import { useRef, useState, type KeyboardEvent } from "react";
import type { Card, ChoiceReason, SwapOption } from "@verbal/takes";
import type { Target } from "@verbal/sequence";
import { cardKey } from "../hooks/use-review-cards";

const REASON_LABELS: Record<ChoiceReason, string> = {
  "no-good-attempt": "No good attempt",
  number: "Wrong number",
  name: "Wrong name",
  "two-good-attempts": "Two good attempts",
  skipped: "Beat skipped",
};

export type ReviewCardsProps = {
  cards: readonly Card[];
  takeId: string | null;
  hasDraft: boolean;
  announcement: string;
  swapChoices?: Record<string, number>;
  onKeep: (card: Card) => void;
  onSwap: (card: Card, option: SwapOption) => void;
  onCut: (card: Card, targets: Target[]) => void;
  onPlay: (start: number, end: number) => void;
};

function beatNumber(card: Card): number {
  return card.beatIndex + 1;
}

/** The earliest start and latest end of the targets that carry an attempt. */
function playRange(targets: readonly Target[]): { start: number; end: number } | null {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const target of targets) {
    if (!("inSeconds" in target)) continue;
    start = Math.min(start, target.inSeconds);
    end = Math.max(end, target.outSeconds);
  }
  return Number.isFinite(start) && end > start ? { start, end } : null;
}

function closedText(card: Card, takeId: string, choices: Record<string, number>): string {
  const beat = beatNumber(card);
  if (card.closedBy === "keep") return `Beat ${beat} kept`;
  if (card.closedBy === "cut") return `Beat ${beat} cut`;
  if (card.closedBy === "swap") {
    const attempt = choices[cardKey(takeId, card.id.beatId)];
    return attempt === undefined
      ? `Beat ${beat} swapped`
      : `Beat ${beat} swapped to attempt ${attempt}`;
  }
  return `Beat ${beat} decided`;
}

/** The draft's judgment calls, in beat order, in the Edit inspector. */
export function ReviewCards({
  cards,
  takeId,
  announcement,
  swapChoices = {},
  onKeep,
  onSwap,
  onCut,
  onPlay,
}: ReviewCardsProps) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, number>>({});
  const radioRefs = useRef<Record<string, HTMLInputElement | null>>({});

  if (takeId === null) return null;

  const open = cards.filter((card) => card.open).sort((a, b) => a.beatIndex - b.beatIndex);
  const decided = cards.filter((card) => !card.open).sort((a, b) => a.beatIndex - b.beatIndex);
  const focused = open.find((card) => cardKey(takeId, card.id.beatId) === focusedId) ?? open[0];

  function swap(card: Card): void {
    const key = cardKey(takeId!, card.id.beatId);
    const options = card.options.swap;
    const option = options.length === 1
      ? options[0]
      : options.find((item) => item.attemptIndex === picked[key]);
    if (option !== undefined) onSwap(card, option);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.repeat || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
    ) return;
    if (focused === undefined) return;
    const key = event.key.toLowerCase();
    if (key === "k") {
      event.preventDefault();
      onKeep(focused);
    } else if (key === "x") {
      event.preventDefault();
      if (focused.options.cut !== null) onCut(focused, focused.options.cut.targets);
    } else if (key === "s") {
      event.preventDefault();
      if (focused.options.swap.length === 1) {
        swap(focused);
      } else if (focused.options.swap.length > 1) {
        const first = focused.options.swap[0]!;
        radioRefs.current[cardKey(takeId!, `${first.attemptIndex}`)]?.focus();
      }
    }
  }

  return (
    <div
      className="review-cards"
      role="group"
      aria-label="Review cards"
      onKeyDown={handleKey}
    >
      {cards.length === 0 ? (
        <p className="muted">The draft needs no decisions.</p>
      ) : (
        <>
          {open.length > 0 && (
            <ul className="review-cards__open" aria-label="Open cards">
              {open.map((card) => {
                const key = cardKey(takeId!, card.id.beatId);
                const options = card.options.swap;
                const mustPick = options.length > 1;
                return (
                  <li
                    key={key}
                    className="review-card"
                    tabIndex={0}
                    onFocus={() => setFocusedId(key)}
                  >
                    <div className="review-card__head">
                      <h4>Beat {beatNumber(card)}</h4>
                      <span className="review-card__badge">NEEDS A DECISION</span>
                    </div>
                    <ul className="review-card__reasons" aria-label={`Reasons for beat ${beatNumber(card)}`}>
                      {card.reasons.map((reason) => (
                        <li key={reason}>{REASON_LABELS[reason]}</li>
                      ))}
                    </ul>
                    {options.map((option) => {
                      const range = playRange(option.restore);
                      return (
                        <div key={option.attemptIndex} className="review-card__attempt">
                          {mustPick && (
                            <label>
                              <input
                                ref={(element) => {
                                  radioRefs.current[cardKey(takeId!, `${option.attemptIndex}`)] = element;
                                }}
                                type="radio"
                                name={`attempt-${key}`}
                                checked={picked[key] === option.attemptIndex}
                                onChange={() => setPicked((current) => ({ ...current, [key]: option.attemptIndex }))}
                              />
                              Attempt {option.attemptIndex} — {Math.round(option.coverage * 100)}%
                            </label>
                          )}
                          {range !== null && (
                            <button
                              type="button"
                              className="button button--ghost"
                              aria-label={`Play attempt ${option.attemptIndex}`}
                              onClick={() => onPlay(range.start, range.end)}
                            >
                              Play
                            </button>
                          )}
                        </div>
                      );
                    })}
                    <div className="review-card__actions">
                      <button type="button" className="button button--ghost" onClick={() => onKeep(card)}>
                        Keep
                      </button>
                      {options.length > 0 && (
                        <button
                          type="button"
                          className="button button--ghost"
                          onClick={() => swap(card)}
                        >
                          Swap
                        </button>
                      )}
                      {card.options.cut !== null && (
                        <button
                          type="button"
                          className="button button--ghost"
                          onClick={() => onCut(card, card.options.cut!.targets)}
                        >
                          Cut
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {decided.length > 0 && (
            <div className="review-cards__decided">
              <h4>Decided</h4>
              <ul aria-label="Decided cards">
                {decided.map((card) => (
                  <li key={cardKey(takeId!, card.id.beatId)} className="muted">
                    {closedText(card, takeId!, swapChoices)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
    </div>
  );
}
