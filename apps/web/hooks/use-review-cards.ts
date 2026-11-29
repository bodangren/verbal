import { useCallback, useEffect, useState } from "react";
import type { Card, SwapOption } from "@verbal/takes";
import type { Operation, Target } from "@verbal/sequence";
import {
  getSequence,
  getTakeCards,
  keepCard,
  listTakes,
} from "../lib/api-client";
import type { IntentOptions } from "./use-sequence";

export type ReviewCardsDeps = {
  root: string;
  revision: number | null;
  applyPrepared: (op: Operation, subject: string, options?: IntentOptions) => void;
  onRevised: () => void | Promise<void>;
};

export type ReviewCardsController = {
  takeId: string | null;
  cards: Card[];
  hasDraft: boolean;
  announcement: string;
  swapChoices: Record<string, number>;
  keep: (card: Card) => Promise<void>;
  swap: (card: Card, option: SwapOption) => Promise<void>;
  cut: (card: Card, targets: Target[]) => Promise<void>;
};

export function cardKey(takeId: string, beatId: string): string {
  return `${takeId}:${beatId}`;
}

function beatNumber(card: Card): number {
  return card.beatIndex + 1;
}

/** Reads review cards for the take whose source Edit shows. */
export function useReviewCards(deps: ReviewCardsDeps): ReviewCardsController {
  const { root, revision, applyPrepared } = deps;
  const [takeId, setTakeId] = useState<string | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [hasDraft, setHasDraft] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [swapChoices, setSwapChoices] = useState<Record<string, number>>({});

  useEffect(() => {
    let cancelled = false;
    const clear = () => {
      if (cancelled) return;
      setTakeId(null);
      setCards([]);
      setHasDraft(false);
    };
    if (root === "" || revision === null) {
      clear();
      return () => { cancelled = true; };
    }
    void (async () => {
      try {
        const view = await getSequence(root);
        if (view.sourceId === null || cancelled) {
          clear();
          return;
        }
        const listed = await listTakes(root);
        const owner = listed.takes.find((take) =>
          take.draft?.sourceId === view.sourceId && take.draft.step === "drafted",
        );
        if (owner === undefined || cancelled) {
          clear();
          return;
        }
        const result = await getTakeCards(root, owner.id);
        if (cancelled) return;
        setTakeId(owner.id);
        setCards(result.cards);
        setHasDraft(true);
      } catch {
        clear();
      }
    })();
    return () => { cancelled = true; };
  }, [root, revision]);

  const keep = useCallback(
    async (card: Card) => {
      const result = await keepCard(root, card.id);
      setCards(result.cards);
      setAnnouncement(`Beat ${beatNumber(card)} kept.`);
    },
    [root],
  );

  const reloadCards = useCallback(async () => {
    if (takeId === null) return;
    try {
      const result = await getTakeCards(root, takeId);
      setCards(result.cards);
    } catch {
      // Keep the last cards; the next revision change retries the load.
    }
  }, [root, takeId]);

  const apply = useCallback(
    (op: Operation, subject: string, message: string) => {
      applyPrepared(op, subject, {
        onAck: () => setAnnouncement(message),
        onFail: () => void reloadCards(),
      });
    },
    [applyPrepared, reloadCards],
  );

  const swap = useCallback(
    async (card: Card, option: SwapOption) => {
      setSwapChoices((current) => ({
        ...current,
        [cardKey(card.id.takeId, card.id.beatId)]: option.attemptIndex,
      }));
      apply(
        { kind: "swap", restore: option.restore, cut: option.cut, card: card.id },
        `Swap beat ${beatNumber(card)}`,
        `Beat ${beatNumber(card)} swapped to attempt ${option.attemptIndex}.`,
      );
    },
    [apply],
  );

  const cut = useCallback(
    async (card: Card, targets: Target[]) => {
      apply(
        { kind: "cut", targets, card: card.id },
        `Cut beat ${beatNumber(card)}`,
        `Beat ${beatNumber(card)} cut.`,
      );
    },
    [apply],
  );

  return {
    takeId,
    cards,
    hasDraft,
    announcement,
    swapChoices,
    keep,
    swap,
    cut,
  };
}
