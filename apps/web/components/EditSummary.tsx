import type { EditTotals } from "@verbal/sequence";
import { formatTimecode } from "../lib/timecode";

export type EditSummaryProps = {
  /** The cuts of the acknowledged view, or null when there is no view. */
  summary: EditTotals | null;
};

/**
 * The Edit summary card: shows the cut count and the removed and kept
 * timecodes. It adds no tab stops or live regions.
 */
export function EditSummary({ summary }: EditSummaryProps) {
  if (summary === null) {
    return null;
  }
  const cutsLabel = summary.cuts === 1 ? "1 Cut" : `${summary.cuts} Cuts`;
  return (
    <section className="inspector__section edit-summary" role="region" aria-label="Edit summary">
      <h3>Edit summary</h3>
      <p className="edit-summary__count">{cutsLabel}</p>
      <dl className="edit-summary__rows">
        <div className="summary-row">
          <dt>Removed · Source time</dt>
          <dd>{formatTimecode(summary.removedSeconds)}</dd>
        </div>
        <div className="summary-row">
          <dt>Kept · Edit time</dt>
          <dd>{formatTimecode(summary.keptSeconds)}</dd>
        </div>
      </dl>
    </section>
  );
}
