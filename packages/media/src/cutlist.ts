export type CutRange = {
  /** Seconds from the start of the source media. */
  start: number;
  end: number;
};

export type CutList = {
  durationSeconds: number;
  kept: CutRange[];
  removed: CutRange[];
  keptDurationSeconds: number;
};

export type CutListErrorCode = "invalid-duration" | "invalid-option";

/** Error raised when cut-list inputs are unusable. */
export class CutListError extends Error {
  readonly code: CutListErrorCode;

  constructor(code: CutListErrorCode, message: string) {
    super(message);
    this.name = "CutListError";
    this.code = code;
  }
}
