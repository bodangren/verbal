import { StudioOverlay } from "./StudioOverlay";
import { jobMessageFor, useStudio, type StudioDeps } from "../hooks/use-studio";
import { useJob } from "../hooks/use-job";

/**
 * Mounts the Studio subtree: `useStudio` owns every piece of capture and
 * prompter state, so a prompter tick re-renders only this subtree, never Home.
 * Home stays mounted regardless; this returns null until the Studio opens.
 */
export function StudioHost({ deps }: { deps: StudioDeps }) {
  const studio = useStudio(deps);
  const { job } = useJob();

  if (!deps.open) {
    return null;
  }

  return (
    <StudioOverlay
      projectName={deps.projectName}
      language={deps.language}
      languageError={deps.languageError}
      onLanguageSave={deps.onLanguageSave}
      script={deps.script}
      words={deps.words}
      readTime={deps.readTime}
      offsetWords={studio.prompter.offsetWords}
      wpm={studio.prompter.wpm}
      fontSize={studio.prompter.fontSize}
      mirror={studio.prompter.mirror}
      playing={studio.prompter.playing}
      reducedMotion={deps.reducedMotion}
      videoRef={studio.videoRef}
      capture={studio.capture}
      jobMessage={jobMessageFor(job, studio.capture.jobId ?? null)}
      panelRequest={studio.capture.panelRequest}
      review={studio.review}
      reviewing={studio.reviewing}
      reviewLlm={studio.reviewLlm}
      dimmedBeatIds={studio.dimmedBeatIds}
      cut={studio.cut ?? undefined}
      onBuildCut={studio.onBuildCut}
      rendering={studio.rendering}
      onRenderCut={studio.onRenderCut}
      error={deps.paneError?.copy ?? null}
      onDismissError={deps.onDismissError}
      takeUrl={deps.hasMedia ? `/api/media/file?root=${encodeURIComponent(deps.root)}` : undefined}
      onReview={studio.onReview}
      onReread={studio.onReread}
      onStatusChange={studio.onStatusChange}
      onSeek={studio.onSeek}
      onClose={studio.close}
      onScriptChange={deps.onScriptChange}
      onUseTranscript={deps.onUseTranscript}
      onTogglePlay={studio.onTogglePlay}
      onWpmChange={studio.onWpmChange}
      onFontSizeChange={studio.onFontSizeChange}
      onToggleMirror={studio.onToggleMirror}
      onReset={studio.onReset}
    />
  );
}
