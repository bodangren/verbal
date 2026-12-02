/** A root-scoped preview-ready signal, delivered to callbacks without polling. */

type PreviewReadyListener = () => void;

const listeners = new Map<string, Set<PreviewReadyListener>>();

/** Runs every listener subscribed for `root`. Listeners never outlive their owner. */
export function notifyPreviewReady(root: string): void {
  for (const listener of [...(listeners.get(root) ?? [])]) {
    listener();
  }
}

/** Runs `listener` on every ready notice for `root`. The reply unsubscribes. */
export function subscribePreviewReady(root: string, listener: PreviewReadyListener): () => void {
  let scoped = listeners.get(root);
  if (scoped === undefined) {
    scoped = new Set();
    listeners.set(root, scoped);
  }
  scoped.add(listener);
  return () => {
    scoped.delete(listener);
  };
}

type PreviewBuildListener = (jobId: string) => void;

const buildListeners = new Map<string, Set<PreviewBuildListener>>();

/** Runs every build watcher subscribed for `root` with the new build job id. */
export function notifyPreviewBuild(root: string, jobId: string): void {
  for (const listener of [...(buildListeners.get(root) ?? [])]) {
    listener(jobId);
  }
}

/**
 * Watches preview builds of one project across workspaces. The preview panel
 * unmounts when the creator leaves Edit, but Deliver stays mounted and
 * refetches the pointer when a tracked build finishes. The reply unsubscribes.
 */
export function subscribePreviewBuild(
  root: string,
  listener: PreviewBuildListener,
): () => void {
  let scoped = buildListeners.get(root);
  if (scoped === undefined) {
    scoped = new Set();
    buildListeners.set(root, scoped);
  }
  scoped.add(listener);
  return () => {
    scoped.delete(listener);
  };
}
