// Every command of the `verbal` CLI. A new command is one new module and one entry here.
import { cancel } from "./cancel.mjs";
import { cleanup } from "./cleanup.mjs";
import { cut, gap, move, paragraph, redo, restore, undo } from "./edit.mjs";
import { find } from "./find.mjs";
import { history } from "./history.mjs";
import { importMedia } from "./import.mjs";
import { jobs } from "./jobs.mjs";
import { project } from "./project.mjs";
import { status } from "./status.mjs";
import { transcribe } from "./transcribe.mjs";
import { wait } from "./wait.mjs";
import { words } from "./words.mjs";

/** Each entry: `{name, summary, usage, options?, run({args, values, client})}`. */
export const COMMANDS = [
  status,
  project,
  importMedia,
  transcribe,
  wait,
  cancel,
  jobs,
  words,
  find,
  history,
  cut,
  restore,
  move,
  gap,
  paragraph,
  undo,
  redo,
  cleanup,
];
