import type {
  PreviewOutput,
  PreviewPlan,
  PreviewSceneSource,
  PreviewTier,
} from "@verbal/compose";

const SOURCE_LABEL: Record<PreviewSceneSource, string> = {
  cached: "Cached",
  render: "Rendering",
  placeholder: "Placeholder",
  asset: "Asset",
  talk: "Speaker",
};

/** The unresolved reason the preview reports for a word-anchored scene. */
const RECORDING_WORDS = "recording-words";

/** One sentence that tells the creator how to make a scene previewable. */
const RECORDING_WORDS_MESSAGE =
  "This scene uses recording words. Anchor it to the script to preview it.";

export function previewUnresolvedMessage(reason: string): string {
  if (reason === RECORDING_WORDS) {
    return RECORDING_WORDS_MESSAGE;
  }
  return `This scene cannot be previewed: ${reason}.`;
}

export type StoryboardPreviewProps = {
  plan: PreviewPlan;
  tier: PreviewTier;
  onTierChange: (tier: PreviewTier) => void;
  /** The plan reads a synthetic-voice preview, not the recording. */
  synthetic?: boolean;
  /** The output timeline of a synthetic-voice preview, with the PREVIEW card. */
  output?: PreviewOutput;
  /** Unresolved scenes by id, with the resolver reason of each one. */
  unresolved?: Readonly<Record<string, string>>;
  /** Starts the cached animatic render; absent means the player is unavailable. */
  onPlayAnimatic?: (() => void) | null;
  /** True while the animatic render runs. */
  animaticBusy?: boolean;
  /** True while the shown plan is stale; the render stays unavailable. */
  animaticDisabled?: boolean;
  /** The stale note shown next to the animatic action, or null when fresh. */
  animaticNote?: string | null;
  /** Job progress of the running animatic render, or null when unknown. */
  animaticProgress?: number | null;
  /** The playable animatic URL once a render is ready. */
  animaticUrl?: string | null;
};

/**
 * Shows which scenes a preview will use and at which tier.
 *
 * This is the request surface, not the player: it makes the cheap/expensive
 * distinction visible before a render is started. A synthetic-voice preview
 * carries its "Preview (synthetic voice)" label, the first PREVIEW card step,
 * the camera placeholder text of talk scenes and the anchor note of scenes
 * that still use recording words.
 */
export function StoryboardPreview({
  plan,
  tier,
  onTierChange,
  synthetic = false,
  output,
  unresolved,
  onPlayAnimatic = null,
  animaticBusy = false,
  animaticDisabled = false,
  animaticNote = null,
  animaticProgress = null,
  animaticUrl = null,
}: StoryboardPreviewProps) {
  const cards = (output ?? plan.output)?.steps.filter((step) => step.kind === "preview-card") ?? [];
  return (
    <section className="preview" aria-label="Storyboard preview">
      <header className="preview__header">
        <span className="preview__version">v{plan.version}</span>
        {synthetic && <span className="preview__label">Preview (synthetic voice)</span>}
        <div className="preview__tiers" role="group" aria-label="Preview tier">
          <button
            type="button"
            className="preview__tier"
            aria-pressed={tier === "fast"}
            onClick={() => onTierChange("fast")}
          >
            Fast
          </button>
          <button
            type="button"
            className="preview__tier"
            aria-pressed={tier === "full"}
            onClick={() => onTierChange("full")}
          >
            Full
          </button>
        </div>
      </header>

      {synthetic && cards.length > 0 && (
        <ol className="preview__cards" aria-label="Preview cards">
          {cards.map((step) => (
            <li key={step.id} className="preview__card">
              <span className="preview__card-label">{step.label ?? "Preview card"}</span>
              <span className="preview__scene-time">
                {(step.endSeconds - step.startSeconds).toFixed(2)}s
              </span>
            </li>
          ))}
        </ol>
      )}

      {onPlayAnimatic !== null && (
        <div className="preview__animatic">
          {animaticUrl === null ? (
            <>
              <button
                type="button"
                className="button button--primary"
                disabled={animaticBusy || animaticDisabled}
                onClick={onPlayAnimatic}
              >
                {animaticBusy ? "Rendering animatic…" : "Play animatic"}
              </button>
              {animaticNote !== null && <p className="muted">{animaticNote}</p>}              {animaticBusy && animaticProgress !== null && (
                <div className="export-busy">
                  <span className="export-busy__label">
                    Rendering animatic · {animaticProgress}%
                  </span>
                  <progress aria-label="Animatic render progress" value={animaticProgress} max={100} />
                </div>
              )}
              {animaticBusy && animaticProgress === null && (
                <div className="export-busy">
                  <span className="export-busy__label">Rendering animatic…</span>
                  <progress aria-label="Animatic render progress" max={100} />
                </div>
              )}
            </>
          ) : (
            <video className="preview__video" controls preload="metadata" src={animaticUrl} aria-label="Animatic preview" />
          )}
        </div>
      )}

      <ol className="preview__scenes">
        {plan.scenes.map((scene) => {
          const span = `${scene.startSeconds.toFixed(2)}–${scene.endSeconds.toFixed(2)}s`;
          const reason = unresolved?.[scene.sceneId];
          return (
            <li key={scene.sceneId} className="preview__scene" data-source={scene.source}>
              <span className="preview__scene-id">{scene.sceneId}</span>
              <span className="preview__scene-source">{SOURCE_LABEL[scene.source]}</span>
              {scene.previewLayout === "full-frame" && (
                <span className="preview__scene-layout">Full frame</span>
              )}
              {scene.placeholderText !== undefined && (
                <span className="preview__scene-placeholder">{scene.placeholderText}</span>
              )}
              {reason !== undefined && (
                <span className="preview__scene-unresolved">
                  {previewUnresolvedMessage(reason)}
                </span>
              )}
              {scene.playSeconds === undefined ? (
                <span className="preview__scene-time">{span}</span>
              ) : (
                <span className="preview__scene-time" title={`Source ${span}`}>
                  {`Plays ${scene.playSeconds.toFixed(2)}s`}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
