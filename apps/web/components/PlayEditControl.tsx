import type { PlayEditStatus } from "../hooks/use-play-edit";

export type PlayEditControlProps = {
  status: PlayEditStatus;
  /** True when the player should show the rendered edit. */
  playingEdit: boolean;
  /** False before the sequence revision is known. */
  canPlay: boolean;
  onStart: () => void;
  onBackToSource: () => void;
};

/**
 * The Play edit action next to the player.
 *
 * A click renders the edited revision through the plain-export path and
 * plays the rendered file. A revision change marks the file stale and
 * returns the player to the source; a missing matched asset shows the one
 * sentence instead of playing.
 */
export function PlayEditControl({
  status,
  playingEdit,
  canPlay,
  onStart,
  onBackToSource,
}: PlayEditControlProps) {
  if (status.stage === "rendering") {
    return (
      <p className="status" role="status">
        Rendering the edit… {Math.round(status.progress * 100)}%
      </p>
    );
  }
  if (status.stage === "ready" && playingEdit) {
    return (
      <p className="status">
        Playing the edit{" "}
        <button type="button" className="playback__button" onClick={onBackToSource}>
          Back to source
        </button>
      </p>
    );
  }
  if (status.stage === "stale") {
    return (
      <p className="status">
        The edit changed.{" "}
        <button type="button" className="playback__button" onClick={onStart} disabled={!canPlay}>
          Play edit
        </button>
      </p>
    );
  }
  if (status.stage === "error") {
    return (
      <p className="status" role="alert">
        {status.message}{" "}
        {status.detail !== null && status.detail !== "" ? (
          <span className="muted">{status.detail}</span>
        ) : null}{" "}
        <button type="button" className="playback__button" onClick={onStart} disabled={!canPlay}>
          Play edit
        </button>
      </p>
    );
  }
  return (
    <button type="button" className="playback__button" onClick={onStart} disabled={!canPlay}>
      Play edit
    </button>
  );
}
