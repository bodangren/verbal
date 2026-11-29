import { useCallback, useEffect, useRef, useState } from "react";
import type { Card, SwapOption } from "@verbal/takes";
import type { Operation, Target } from "@verbal/sequence";
import {
  getSequence,
  getTakeCards,
  keepCard,
  listTakes,
  type TakeCardsResult,
} from "../lib/api-client";
import type { IntentOptions } from "./use-sequence";

export type ReviewCardsDeps = {
  root: string;
  revision: number | null;
  sequenceId: string | null;
  queueIdle: () => boolean;
  applyPrepared: (op: Operation, subject: string, options?: IntentOptions) => void;
  onRevised: () => void | Promise<void>;
};

export type ReviewCardsController = {
  takeId: string | null;
  cards: Card[];
  hasDraft: boolean;
  announcement: string;
  keep: (card: Card) => Promise<void>;
  swap: (card: Card, option: SwapOption) => Promise<void>;
  cut: (card: Card, targets: Target[]) => Promise<void>;
};

type Binding = { sourceId: string; sequenceId: string; revision: number };

const CHANGED_MESSAGE = "The draft changed. Check the card again.";

export function cardKey(takeId: string, beatId: string): string {
  return `${takeId}:${beatId}`;
}

function beatNumber(card: Card): number {
  return card.beatIndex + 1;
}

function bindingOf(result: TakeCardsResult): Binding {
  return {
    sourceId: result.sourceId,
    sequenceId: result.sequenceId,
    revision: result.revision,
  };
}

/** Reads review cards for the take whose source Edit shows, bound to its revision. */
export function useReviewCards(deps: ReviewCardsDeps): ReviewCardsController {
  const { root, revision, sequenceId, queueIdle, applyPrepared } = deps;
  const [takeId, setTakeId] = useState<string | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [hasDraft, setHasDraft] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [binding, setBinding] = useState<Binding | null>(null);
  const bindingRef = useRef<Binding | null>(null);
  const sourceRef = useRef<string | null>(null);
  const queueIdleRef = useRef(queueIdle);
  const loadRef = useRef(0);

  useEffect(() => {
    queueIdleRef.current = queueIdle;
  }, [queueIdle]);

  useEffect(() => {
    bindingRef.current = binding;
  }, [binding]);

  useEffect(() => {
    const token = ++loadRef.current;
    sourceRef.current = null;
    queueMicrotask(() => {
      if (token !== loadRef.current) return;
      setTakeId(null);
      setCards([]);
      setHasDraft(false);
      setBinding(null);
    });
    if (root === "" || revision === null) return;

    void (async () => {
      try {
        const view = await getSequence(root);
        if (token !== loadRef.current || view.sourceId === null) return;
        sourceRef.current = view.sourceId;
        const listed = await listTakes(root);
        if (token !== loadRef.current || sourceRef.current !== view.sourceId) return;
        const owner = listed.takes.find((take) =>
          take.draft?.sourceId === view.sourceId && take.draft.step === "drafted",
        );
        if (owner === undefined) return;
        const result = await getTakeCards(root, owner.id);
        if (
          token !== loadRef.current ||
          sourceRef.current !== view.sourceId ||
          result.sourceId !== view.sourceId ||
          result.sequenceId !== sequenceId
        ) return;
        bindingRef.current = bindingOf(result);
        setBinding(bindingRef.current);
        setTakeId(owner.id);
        setCards(result.cards);
        setHasDraft(true);
      } catch {
        // The next revision change retries the load.
      }
    })();
  }, [root, revision, sequenceId]);

  const reloadCards = useCallback(async (source: string | null) => {
    const current = bindingRef.current;
    if (takeId === null || current === null || current.sourceId !== source) return;
    try {
      const result = await getTakeCards(root, takeId);
      if (bindingRef.current?.sourceId !== current.sourceId || result.sourceId !== current.sourceId) {
        return;
      }
      bindingRef.current = bindingOf(result);
      setBinding(bindingRef.current);
      setCards(result.cards);
    } catch {
      // Keep the last cards; the next revision change retries the load.
    }
  }, [root, takeId]);

  const waitForQueue = useCallback(async () => {
    while (!queueIdleRef.current()) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }, []);

  const keep = useCallback(
    async (card: Card) => {
      const current = bindingRef.current;
      if (current === null) return;
      await waitForQueue();
      const source = current.sourceId;
      try {
        const result = await keepCard(root, {
          takeId: card.id.takeId,
          scriptRevision: card.id.scriptRevision,
          beatId: card.id.beatId,
          sequenceId: current.sequenceId,
          expectedRevision: current.revision,
        });
        if (bindingRef.current?.sourceId !== source) return;
        bindingRef.current = bindingOf(result);
        setBinding(bindingRef.current);
        setCards(result.cards);
        setAnnouncement(`Beat ${beatNumber(card)} kept.`);
      } catch {
        if (bindingRef.current?.sourceId !== source) return;
        setAnnouncement(CHANGED_MESSAGE);
        await reloadCards(source);
      }
    },
    [root, reloadCards, waitForQueue],
  );

  const apply = useCallback(
    (op: Operation, subject: string, message: string) => {
      const current = bindingRef.current;
      if (current === null) return;
      const source = current.sourceId;
      applyPrepared(op, subject, {
        bound: { sequenceId: current.sequenceId, revision: current.revision },
        onAck: () => {
          if (bindingRef.current?.sourceId === source) setAnnouncement(message);
        },
        onFail: () => {
          if (bindingRef.current?.sourceId !== source) return;
          setAnnouncement(CHANGED_MESSAGE);
          void reloadCards(source);
        },
      });
    },
    [applyPrepared, reloadCards],
  );

  const swap = useCallback(
    async (card: Card, option: SwapOption) => {
      apply(
        {
          kind: "swap",
          restore: option.restore,
          cut: option.cut,
          card: { ...card.id, attemptIndex: option.attemptIndex },
        },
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

  return { takeId, cards, hasDraft, announcement, keep, swap, cut };
}
