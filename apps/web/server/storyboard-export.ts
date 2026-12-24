import type { JobRegistry } from "@verbal/core";
import type { AssemblyStep } from "@verbal/compose";
import { publishAtomically } from "@verbal/media";
import { runExportJob } from "./export-job";
import type { TalkItem } from "./talk-ranges";

/** One run of a scene slice after splitting at generated edges. */
export type SliceRun =
  | { kind: "source"; items: TalkItem[] }
  | { kind: "generated"; item: Extract<TalkItem, { kind: "generated" }> };

/**
 * Splits one scene slice at generated edges (spec D10).
 *
 * A source run keeps the scene visual; a generated run becomes its own step
 * with the matched audio and the same D12 cover. Runs come back in slice
 * order, so the assembly follows the sequence. Touching source items stay in
 * one run.
 */
export function splitSliceRuns(items: readonly TalkItem[]): SliceRun[] {
  const runs: SliceRun[] = [];
  for (const item of items) {
    if (item.kind === "generated") {
      runs.push({ kind: "generated", item });
      continue;
    }
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === "source") {
      last.items.push(item);
    } else {
      runs.push({ kind: "source", items: [item] });
    }
  }
  return runs;
}

export type StoryboardExportAssemble = (
  plan: readonly AssemblyStep[],
  outputPath: string,
  report: (fraction: number, message?: string) => void,
  signal: AbortSignal,
) => Promise<{ files: string[]; warnings?: string[] }>;

export type StoryboardExportInput = {
  registry: JobRegistry;
  jobId: string;
  plan: readonly AssemblyStep[];
  outputPath: string;
  sequenceId: string;
  revision: number;
  assemble: StoryboardExportAssemble;
  writeProvenance: (outputPath: string) => Promise<string>;
  rename?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  /**
   * Runs after the provenance write, before the job completes. A throw fails
   * the job with its message. Normal exports pass none.
   */
  verifyRender?: (outputPath: string) => Promise<void>;
  /** Where a verified render was published, when verifyRender moved it. */
  publishedPath?: string;
};

/**
 * Runs a storyboard export as a job.
 *
 * Assembly and provenance share the job lifecycle, so progress, cancellation,
 * and failure behave exactly like the cut-list export. The concatenation
 * writes to a unique partial file, which is renamed over the destination only
 * after the concat succeeds; provenance is written only after that rename.
 */
export async function runStoryboardExport(input: StoryboardExportInput): Promise<void> {
  await runExportJob(input.registry, input.jobId, async (report, signal) => {
    let files: string[] = [];
    let warnings: string[] = [];
    let manifestPath = "";

    await publishAtomically({
      outputPath: input.outputPath,
      jobId: input.jobId,
      write: async (partialPath) => {
        const assembled = await input.assemble(input.plan, partialPath, report, signal);
        files = assembled.files;
        warnings = assembled.warnings ?? [];
      },
      rename: input.rename,
      unlink: input.unlink,
      beforeRename: () => input.registry.beginPublish(input.jobId),
      afterRename: async () => {
        manifestPath = await input.writeProvenance(input.outputPath);
      },
    });

    if (input.verifyRender !== undefined) {
      await input.verifyRender(input.outputPath);
    }

    // A render that verification moved is reported at its published path.
    const published = input.publishedPath;
    return {
      outputPath: published ?? input.outputPath,
      manifestPath: published === undefined ? manifestPath : `${published}.provenance.json`,
      files: files.length,
      sequenceId: input.sequenceId,
      revision: input.revision,
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  });
}
