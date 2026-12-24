import { useRef } from "react";
import { Dialog } from "./Dialog";

export type ReplaceConfirmProps = {
  /** The file the export writes, as the server named it. */
  outputPath: string;
  onReplace: () => void;
  onKeep: () => void;
};

/** Asks before an export replaces the file at its output path (spec FR9). */
export function ReplaceConfirm({ outputPath, onReplace, onKeep }: ReplaceConfirmProps) {
  const keepRef = useRef<HTMLButtonElement>(null);
  // A server path: only "/" separates folders, and a name can hold a backslash.
  const name = outputPath.split("/").filter(Boolean).slice(-1)[0] ?? outputPath;

  return (
    <Dialog
      open
      compact
      title="Replace existing file?"
      onClose={onKeep}
      initialFocus={keepRef}
      footer={
        <>
          <button ref={keepRef} type="button" className="button button--ghost" onClick={onKeep}>
            Keep existing
          </button>
          <button type="button" className="button button--danger" onClick={onReplace}>
            Replace
          </button>
        </>
      }
    >
      <p className="dialog__message">{`${name} already exists. Replace overwrites the file on disk.`}</p>
    </Dialog>
  );
}
