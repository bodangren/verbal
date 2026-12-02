import { useRef, useState, type KeyboardEvent } from "react";
import type { Card, ChoiceReason, FixOffer, SwapOption } from "@verbal/takes";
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
  onKeep: (card: Card) => void;
  onSwap: (card: Card, option: SwapOption) => void;
  onCut: (card: Card, targets: Target[]) => void;
  onFix: (card: Card) => void;
  onPlay: (start: number, end: number) => void;
};

function beatNumber(card: Card): number {
  return card.beatIndex + 1;
}

/** A radio belongs to one card identity and one attempt, not just an attempt. */
function attemptKey(card: Card, attempt: number): string {
  return `${card.id.takeId}:${card.id.scriptRevision}:${card.id.beatId}:${attempt}`;
}

function closedText(card: Card): string {
  const beat = beatNumber(card);
  if (card.closedBy === "keep") return `Beat ${beat} kept`;
  if (card.closedBy === "cut") return `Beat ${beat} cut`;
  if (card.closedBy === "punchIn") return `Beat ${beat} fixed with voice`;
  if (card.closedBy === "swap") {
    return card.selectedAttempt === null
      ? `Beat ${beat} swapped`
      : `Beat ${beat} swapped to attempt ${card.selectedAttempt}`;
  }
  return `Beat ${beat} decided`;
}

/** The Fix action control of one open card (spec D14). */
function FixControl({ card, onFix }: { card: Card; onFix: (card: Card) => void }) {
  const fix: FixOffer = card.fix ?? { kind: "off" };
  if (fix.kind === "off") return null;
  if (fix.kind === "disabled") {
    return (
      <div className="review-card__fix">
        <button type="button" className="button button--ghost" disabled title={fix.reason}>
          Fix with my voice
        </button>
        <p className="muted">{fix.reason}</p>
      </div>
    );
  }
  return (
    <button type="button" className="button button--ghost" onClick={() => onFix(card)}>
      Fix with my voice
    </button>
  );
}

/** The draft's judgment calls, in beat order, in the Edit inspector. */
export function ReviewCards({
  cards,
  takeId,
  announcement,
  onKeep,
  onSwap,
  onCut,
  onFix,
  onPlay,
}: ReviewCardsProps) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<string, number>>({});
  const radioRefs = useRef<Record<string, HTMLInputElement | null>>({});

  if (takeId === null) return null;

  const open = cards.filter((card) => card.open).sort((a, b) => a.beatIndex - b.beatIndex);
  const decided = cards.filter((card) => !card.open).sort((a, b) => a.beatIndex - b.beatIndex);
  const focused = (target: EventTarget | null): Card | undefined => {
    const fromEvent = target instanceof Element
      ? target.closest("[data-card-key]")?.getAttribute("data-card-key") ?? null
      : null;
    return open.find((card) => cardKey(takeId, card.id.beatId) === (fromEvent ?? focusedId)) ?? open[0];
  };

  function swap(card: Card): void {
    const key = cardKey(takeId!, card.id.beatId);
    const options = card.options.swap;
    const option = options.length === 1
      ? options[0]
      : options.find((item) => item.attemptIndex === picked[key]);
    if (option !== undefined) onSwap(card, option);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
    ) return;
    const card = focused(target);
    if (card === undefined) return;
    const key = event.key.toLowerCase();
    if (key === "k") {
      event.preventDefault();
      onKeep(card);
    } else if (key === "x") {
      event.preventDefault();
      if (card.options.cut !== null) onCut(card, card.options.cut.targets);
    } else if (key === "s") {
      event.preventDefault();
      if (card.options.swap.length === 1) {
        swap(card);
      } else if (card.options.swap.length > 1) {
        const first = card.options.swap[0]!;
        radioRefs.current[attemptKey(card, first.attemptIndex)]?.focus();
      }
    } else if (key === "f") {
      event.preventDefault();
      if (card.fix.kind === "ready") onFix(card);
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
                    data-card-key={key}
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
                      const range = option.playback;
                      return (
                        <div key={option.attemptIndex} className="review-card__attempt">
                          {mustPick && (
                            <label>
                              <input
                                ref={(element) => {
                                  radioRefs.current[attemptKey(card, option.attemptIndex)] = element;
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
                      <FixControl card={card} onFix={onFix} />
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
                    {closedText(card)}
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
