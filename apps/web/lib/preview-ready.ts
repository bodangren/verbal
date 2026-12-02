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
