import type { HistoryEntry } from "@verbal/sequence";

export type UndoHistoryProps = {
  /** The server history: newest first, at most 20 entries. */
  history: readonly HistoryEntry[];
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  onUndo: () => void;
  onRedo: () => void;
  onJump: (seq: number) => void;
};

/** A time as `m:ss`, floored to whole seconds (spec FR4). */
function timecode(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

/** The label of one history row, with its time when one is known. */
function rowText(entry: HistoryEntry): string {
  return entry.atSeconds === null
    ? entry.label
    : `${entry.label} at ${timecode(entry.atSeconds)}`;
}

/**
 * The Undo history of the Edit inspector (spec FR4, F6). Undo and Redo sit at
 * the top of the list and keep their one-step names and shortcuts. Each row
 * names one edit and its time, when known; clicking it jumps to the state after
 * that edit. The current row is disabled, and redo rows end in "(undone)".
 */
export function UndoHistory({
  history,
  canUndo,
  canRedo,
  undoLabel,
  redoLabel,
  onUndo,
  onRedo,
  onJump,
}: UndoHistoryProps) {
  const undoName = undoLabel ? `Undo ${undoLabel}` : "Undo";
  const redoName = redoLabel ? `Redo ${redoLabel}` : "Redo";
  return (
    <section className="inspector__section history" aria-label="Undo history">
      <h3>Undo history</h3>
      <div className="history__actions">
        <button
          type="button"
          className="button button--ghost"
          onClick={onUndo}
          disabled={!canUndo}
          aria-label={undoName}
          title={`${undoName} (Ctrl+Z)`}
        >
          Undo
        </button>
        <button
          type="button"
          className="button button--ghost"
          onClick={onRedo}
          disabled={!canRedo}
          aria-label={redoName}
          title={`${redoName} (Ctrl+Shift+Z)`}
        >
          Redo
        </button>
      </div>
      {history.length === 0 ? (
        <p className="history__empty muted">No edits yet</p>
      ) : (
        <ol className="history__list">
          {history.map((entry) => {
            const current = entry.state === "current";
            const text = rowText(entry);
            return (
              <li key={entry.seq} className="history__item" data-state={entry.state}>
                <button
                  type="button"
                  className="history__jump"
                  disabled={current}
                  aria-current={current ? "true" : undefined}
                  aria-label={entry.state === "redo" ? `${text} (undone)` : text}
                  onClick={() => {
                    if (!current) onJump(entry.seq);
                  }}
                >
                  <span className="history__label">{entry.label}</span>
                  {entry.atSeconds !== null && (
                    <span className="history__time">{timecode(entry.atSeconds)}</span>
                  )}
                </button>
                {entry.reason !== undefined && <p className="history__reason">{entry.reason}</p>}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
