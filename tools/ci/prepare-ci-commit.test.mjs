// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./prepare-ci-commit.mjs", import.meta.url));

// The planted values are built at run time, so that this file passes the scan of the script.
const PLANTED_KEY = ["sk", "a1B2c3D4e5F6g7H8i9J0"].join("-");
const PLANTED_HOME = ["", "home", "somebody", "notes.txt"].join("/");

let root;
let repo;
let temp;
let env;

const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();

function write(file, content) {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
}

function commit(files) {
  for (const [file, content] of Object.entries(files)) write(file, content);
  git("add", "--all");
  git("commit", "-q", "-m", "change");
  return git("rev-parse", "HEAD");
}

function run(extra = {}, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    env: { ...env, ...extra },
    encoding: "utf8",
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const branch = () => git("branch", "--list", "ci/check");
const refs = () => git("for-each-ref", "--format=%(refname) %(objectname)");

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "ci-commit-test-"));
  repo = path.join(root, "repo");
  temp = path.join(root, "tmp");
  mkdirSync(repo);
  mkdirSync(temp);
  env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TMPDIR: temp });
  git("init", "-q", "-b", "master");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.com");
  const base = commit({ "src/app.js": "one\n", "measure/plan.md": "published\n" });
  git("update-ref", "refs/remotes/origin/master", base);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("prepare-ci-commit", () => {
  it("takes the code of the commit and keeps measure/ of origin/master", () => {
    const head = commit({
      "src/app.js": "two\n",
      "src/new.js": "new\n",
      "measure/plan.md": "private\n",
      "measure/added.md": "private\n",
    });
    const result = run();
    expect(result.output).toContain("identity: same");
    expect(result.status, result.output).toBe(0);
    const base = git("rev-parse", "origin/master");
    expect(git("rev-parse", "ci/check^")).toBe(base);
    expect(git("rev-list", "--count", "origin/master..ci/check")).toBe("1");
    expect(git("diff", "--name-only", "origin/master", "ci/check")).toBe("src/app.js\nsrc/new.js");
    expect(git("diff", "--name-only", head, "ci/check")).toBe("measure/added.md\nmeasure/plan.md");
    expect(git("show", "ci/check:measure/plan.md")).toBe("published");
    expect(git("log", "-1", "--format=%s", "ci/check")).toMatch(/^ci: Check [0-9a-f]+$/);
  });

  it("leaves HEAD, the index, the work tree and the temporary folder as they were", () => {
    commit({ "src/app.js": "two\n" });
    write("src/app.js", "staged\n");
    git("add", "src/app.js");
    write("src/app.js", "not staged\n");
    write("loose.txt", "untracked\n");
    const state = () => ({
      head: git("rev-parse", "HEAD"),
      current: git("symbolic-ref", "HEAD"),
      index: git("ls-files", "--stage"),
      status: git("--no-optional-locks", "status", "--porcelain"),
      file: readFileSync(path.join(repo, "src/app.js"), "utf8"),
    });
    const before = state();
    const result = run();
    expect(result.status, result.output).toBe(0);
    expect(state()).toEqual(before);
    expect(readdirSync(temp)).toEqual([]);
  });

  it.each([
    ["a key", "src/config.js", `const key = "${PLANTED_KEY}";\n`, "src/config.js:1: token (sk-)"],
    ["a home path", "src/paths.js", `\nopen("${PLANTED_HOME}");\n`, "src/paths.js:2: home path"],
    ["an .env file", "apps/.env", "NAME=value\n", "apps/.env:0: .env file"],
    ["a media file", "assets/clip.mp4", "frames", "assets/clip.mp4:0: media file"],
    ["a binary file", "assets/blob.bin", "a\0b", "assets/blob.bin:0: binary file"],
  ])("stops on %s and does not print the value", (_what, file, content, hit) => {
    commit({ [file]: content });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain(`hit: ${hit}`);
    expect(result.output).not.toContain(PLANTED_KEY);
    expect(result.output).not.toContain(PLANTED_HOME);
    expect(branch()).toBe("");
    expect(readdirSync(temp)).toEqual([]);
  });

  it("stops when the git identity differs from origin/master", () => {
    commit({ "src/app.js": "two\n" });
    git("config", "user.email", "other@example.com");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.output).toContain("identity: different");
    expect(result.output).not.toContain("other@example.com");
    expect(branch()).toBe("");
  });

  it("sets the branch that --branch names, and no ci/check", () => {
    commit({ "src/app.js": "two\n" });
    const result = run({}, ["--branch", "ci/agent_cli_20261222"]);
    expect(result.status, result.output).toBe(0);
    expect(git("rev-parse", "ci/agent_cli_20261222^")).toBe(git("rev-parse", "origin/master"));
    expect(result.output).toContain("ci/agent_cli_20261222: ");
    expect(branch()).toBe("");
  });

  it("accepts 60 characters after ci/ and a commit beside the option", () => {
    const first = commit({ "src/app.js": "two\n" });
    commit({ "src/app.js": "three\n" });
    const name = `ci/${"a".repeat(60)}`;
    const result = run({}, [first, "--branch", name]);
    expect(result.status, result.output).toBe(0);
    expect(git("show", `${name}:src/app.js`)).toBe("two");
  });

  it.each(["main", "ci/", "ci/A", "ci/a/b", `ci/${"a".repeat(61)}`, ""])(
    "exits 2 on the branch name %j and changes no ref",
    (name) => {
      commit({ "src/app.js": "two\n" });
      const before = refs();
      const result = run({}, ["--branch", name]);
      expect(result.status, result.output).toBe(2);
      expect(result.output).toContain(`invalid branch name: ${name}`);
      expect(refs()).toBe(before);
    },
  );

  it("sets ci/check without the option", () => {
    commit({ "src/app.js": "two\n" });
    const result = run();
    expect(result.status, result.output).toBe(0);
    expect(branch()).toContain("ci/check");
  });
});
