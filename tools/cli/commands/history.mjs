import { expectArgs } from "../lib/args.mjs";
import { sequencePath } from "../lib/edit.mjs";

export const history = {
  name: "history",
  summary: "List the newest edits with their reasons",
  usage: "history <root>",
  async run({ args, client }) {
    const [root] = expectArgs(args, ["root"], this.usage);
    const view = await client.request("GET", sequencePath(root));
    const { sequenceId, revision, transcriptVersion } = view;
    return { sequenceId, revision, transcriptVersion, history: view.history };
  },
};
