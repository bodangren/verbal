import { expectArgs } from "../lib/args.mjs";

export const importMedia = {
  name: "import",
  summary: "Add a media file to a project: a copy, or a reference with --link",
  usage: "import <root> <file> [--link]",
  options: { link: { type: "boolean" } },
  async run({ args, values, client }) {
    const [projectRoot, sourcePath] = expectArgs(args, ["root", "file"], this.usage);
    const mode = values.link ? "reference" : "copy";
    return client.request("POST", "/api/media/import", {
      body: { projectRoot, sourcePath, mode },
      timeoutMs: client.limits.importMs,
    });
  },
};
