import { useEffect, useRef, type RefObject } from "react";

export type FocusReturnOptions = {
  /** A dialog holds the focus; the return is due when it closes. */
  asking: boolean;
  /** The request that the dialog started is still on its way. */
  waiting: boolean;
  button: RefObject<HTMLButtonElement | null>;
  /** Holds the focus while the button cannot take it. Needs `tabIndex={-1}`. */
  holder: RefObject<HTMLElement | null>;
};

/**
 * Gives the focus back to a button after a dialog.
 *
 * The button can be disabled when the dialog closes, or turn disabled while the
 * accepted job runs, and a disabled button loses the focus. Then the holder has
 * it, and the button gets it once it is ready, unless the person moved it.
 *
 * The reply asks for the same return without a dialog.
 */
export function useFocusReturn({ asking, waiting, button, holder }: FocusReturnOptions): () => void {
  const wish = useRef<"none" | "asked" | "held">("none");

  // No dependency list: the button turns enabled or disabled with any draw.
  useEffect(() => {
    if (asking) {
      wish.current = "asked";
      return;
    }
    if (wish.current === "none") {
      return;
    }
    const target = button.current;
    const panel = holder.current;
    const moved = wish.current === "held" && document.activeElement !== panel;
    if (target === null || panel === null || moved) {
      wish.current = "none";
    } else if (!waiting && !target.disabled) {
      wish.current = "none";
      target.focus();
    } else if (wish.current === "asked") {
      wish.current = "held";
      panel.focus();
    }
  });

  return () => {
    // The control that asks is about to leave, so the holder takes the focus now.
    wish.current = "held";
    holder.current?.focus();
  };
}
