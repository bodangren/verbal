import { constants } from "node:fs";
import {
  lstat,
  open,
  rename as renameFile,
  unlink as unlinkFile,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import type { JobRegistry } from "@verbal/core";
import { isVerbalProvenance, type AssemblyStep } from "@verbal/compose";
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

/**
 * The provenance file of the video at `outputPath`. The export renames over it,
 * so its checks and its rename take the name from here.
 */
export function provenancePathFor(outputPath: string): string {
  return `${outputPath}.provenance.json`;
}

/** A real manifest is far smaller. A larger file is never read. */
const MAX_PROVENANCE_BYTES = 10 * 1024 * 1024;

/**
 * True when the export may rename its provenance over `sidecarPath`: nothing is
 * there, or a provenance file of Verbal is there. Every other entry stays, also
 * one that cannot be read.
 */
async function mayReplaceProvenance(sidecarPath: string): Promise<boolean> {
  try {
    await lstat(sidecarPath);
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT";
  }
  try {
    // The open follows no link and does not wait on a pipe. The handle then
    // tells what the export reads.
    const handle = await open(
      sidecarPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const entry = await handle.stat();
      if (!entry.isFile() || entry.size > MAX_PROVENANCE_BYTES) return false;
      // One byte more than the size shows a file that grew.
      const bytes = Buffer.alloc(entry.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== entry.size) return false;
      // Bytes that are not UTF-8 throw: they would not stay equal as text.
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      return isVerbalProvenance(decoder.decode(bytes.subarray(0, length)));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** True when the entry at `file` is the file that `handle` holds open. */
async function isEntryOf(file: string, handle: FileHandle): Promise<boolean> {
  try {
    const [entry, own] = await Promise.all([lstat(file), handle.stat()]);
    return entry.dev === own.dev && entry.ino === own.ino;
  } catch {
    return false;
  }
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
  /**
   * Answers the text of the provenance file of `outputPath`. The export writes
   * it to a new partial file and renames that file to
   * `<outputPath>.provenance.json` after the video, when nothing is there or a
   * provenance file of Verbal is there.
   */
  provenanceText: (outputPath: string) => Promise<string>;
  /**
   * Checks the rendered partial file and throws when it must not replace the
   * destination. A text that it answers is a warning of the finished job.
   */
  verifyPartial?: (partialPath: string) => Promise<string | void>;
  rename?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
  /**
   * Runs after the publication, before the job completes. A throw fails
   * the job with its message. Normal exports pass none.
   */
  verifyRender?: (outputPath: string) => Promise<void>;
  /** Where a verified render was published, when verifyRender moved it. */
  publishedPath?: string;
  /**
   * Runs directly before publication and throws when the destination is not
   * the one that the request consented to. Private cache renders pass none.
   */
  checkDestination?: () => Promise<void>;
};

/**
 * Runs a storyboard export as a job.
 *
 * Assembly and provenance share the job lifecycle, so progress, cancellation,
 * and failure behave exactly like the cut-list export. The order is fixed
 * (spec FR9): video partial, check of it, provenance partial, destination
 * check, video rename, provenance rename. A failure before the video rename
 * keeps the old video and its provenance. A failure after it cannot fail the
 * job: the video is published, so the job reports a warning.
 */
export async function runStoryboardExport(input: StoryboardExportInput): Promise<void> {
  await runExportJob(input.registry, input.jobId, async (report, signal) => {
    let files: string[] = [];
    let warnings: string[] = [];
    let manifestPath: string | undefined;
    // Open until the job is done with the name of the partial. So no new entry
    // can get the file number of this one.
    let partial = undefined as FileHandle | undefined;
    const sidecarPath = provenancePathFor(input.outputPath);
    // Short, and without the output name: a long output name stays usable.
    const sidecarPartial = path.join(
      path.dirname(input.outputPath),
      `provenance.${input.jobId}.partial`,
    );
    const rename = input.rename ?? renameFile;
    const unlink = input.unlink ?? unlinkFile;

    try {
      await publishAtomically({
        outputPath: input.outputPath,
        jobId: input.jobId,
        write: async (partialPath) => {
          const assembled = await input.assemble(input.plan, partialPath, report, signal);
          files = assembled.files;
          warnings = assembled.warnings ?? [];
          const warning = await input.verifyPartial?.(partialPath);
          if (typeof warning === "string") warnings = [...warnings, warning];
          const text = await input.provenanceText(input.outputPath);
          // "wx" makes a new file and follows no link.
          partial = await open(sidecarPartial, "wx").catch((error: unknown) => {
            if ((error as { code?: unknown }).code !== "EEXIST") throw error;
            throw new Error(
              `The export was not saved, because something else has the name ${path.basename(sidecarPartial)} in the folder of the output file.`,
            );
          });
          await partial.writeFile(text, "utf8");
          await partial.sync();
        },
        rename: input.rename,
        unlink: input.unlink,
        beforeRename: async () => {
          await input.checkDestination?.();
          return input.registry.beginPublish(input.jobId);
        },
        afterRename: async () => {
          if (!(await mayReplaceProvenance(sidecarPath))) {
            warnings = [
              ...warnings,
              `The export was saved. Verbal did not write the provenance file ${path.basename(sidecarPath)}, because something else has that name, or Verbal could not check it. Move it, or export with another name.`,
            ];
            return;
          }
          try {
            // Another entry at the name is not published.
            if (partial === undefined || !(await isEntryOf(sidecarPartial, partial))) {
              throw new Error("The provenance partial is gone.");
            }
            await rename(sidecarPartial, sidecarPath);
            manifestPath = sidecarPath;
          } catch {
            warnings = [
              ...warnings,
              `The export was saved, but Verbal could not update the provenance file ${path.basename(sidecarPath)}. It can describe an earlier file.`,
            ];
          }
        },
      });
    } finally {
      if (partial !== undefined) {
        // Gone already after its rename. An entry that this job did not make stays.
        if (manifestPath === undefined && (await isEntryOf(sidecarPartial, partial))) {
          await unlink(sidecarPartial).catch(() => undefined);
        }
        await partial.close().catch(() => undefined);
      }
    }

    if (input.verifyRender !== undefined) {
      await input.verifyRender(input.outputPath);
    }

    // Each file has its name now, so the job can say "complete".
    report(1, "Export complete");

    // A render that verification moved is reported at its published path.
    const published = input.publishedPath;
    return {
      outputPath: published ?? input.outputPath,
      ...(manifestPath === undefined
        ? {}
        : {
            manifestPath: published === undefined ? manifestPath : provenancePathFor(published),
          }),
      files: files.length,
      sequenceId: input.sequenceId,
      revision: input.revision,
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  });
}
