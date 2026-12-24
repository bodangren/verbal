// The word-level edit commands. Each sends one intent; the server holds every rule.
import { expectArgs } from "../lib/args.mjs";
import { HISTORY_OPTIONS, WORD_OPTIONS, sendEdit } from "../lib/edit.mjs";
import { CliError } from "../lib/output.mjs";

const WORD_USAGE =
  "--sequence-id <id> --revision <n> --transcript-version <n> [--reason <text>]";

/** Exactly one of the two options names the choice. */
function oneOf(values, first, second) {
  if ((values[first] === undefined) === (values[second] === undefined)) {
    throw new CliError("invalid-arguments", `give --${first} or --${second}, and not both`);
  }
}

/** `cut` and `restore`: the words from one key to another. */
function rangeCommand(kind, summary) {
  return {
    name: kind,
    summary,
    usage: `${kind} <root> <from> <to> ${WORD_USAGE}`,
    options: WORD_OPTIONS,
    async run({ args, values, client }) {
      const [root, from, to] = expectArgs(args, ["root", "from", "to"], this.usage);
      return sendEdit(client, { root, values, intent: { kind, from, to } });
    },
  };
}

/** `undo` and `redo`. */
function historyCommand(kind, summary) {
  return {
    name: kind,
    summary,
    usage: `${kind} <root> [--sequence-id <id> --revision <n>]`,
    options: HISTORY_OPTIONS,
    async run({ args, values, client }) {
      const [root] = expectArgs(args, ["root"], this.usage);
      return sendEdit(client, { root, values, intent: { kind }, history: true });
    },
  };
}

export const cut = rangeCommand("cut", "Cut the kept words from one key to another");
export const restore = rangeCommand("restore", "Restore the removed words from one key to another");
export const undo = historyCommand("undo", "Undo the last edit");
export const redo = historyCommand("redo", "Redo the last undone edit");

export const move = {
  name: "move",
  summary: "Move words before a key or to the end",
  usage: `move <root> <from> <to> --before <key>|--end ${WORD_USAGE}`,
  options: { ...WORD_OPTIONS, before: { type: "string" }, end: { type: "boolean" } },
  async run({ args, values, client }) {
    const [root, from, to] = expectArgs(args, ["root", "from", "to"], this.usage);
    oneOf(values, "before", "end");
    const intent = { kind: "move", from, to, before: values.before ?? null };
    return sendEdit(client, { root, values, intent });
  },
};

export const gap = {
  name: "gap",
  summary: "Insert silence after a word",
  usage: `gap <root> <after> <seconds> ${WORD_USAGE}`,
  options: WORD_OPTIONS,
  async run({ args, values, client }) {
    const [root, after, text] = expectArgs(args, ["root", "after", "seconds"], this.usage);
    const seconds = Number(text);
    if (!Number.isFinite(seconds)) {
      throw new CliError("invalid-arguments", "<seconds> takes a number");
    }
    return sendEdit(client, { root, values, intent: { kind: "gap", after, seconds } });
  },
};

export const paragraph = {
  name: "paragraph",
  summary: "Start or join a paragraph at a word",
  usage: `paragraph <root> <at> --on|--off ${WORD_USAGE}`,
  options: { ...WORD_OPTIONS, on: { type: "boolean" }, off: { type: "boolean" } },
  async run({ args, values, client }) {
    const [root, at] = expectArgs(args, ["root", "at"], this.usage);
    oneOf(values, "on", "off");
    const intent = { kind: "paragraph", at, on: values.on === true };
    return sendEdit(client, { root, values, intent });
  },
};
