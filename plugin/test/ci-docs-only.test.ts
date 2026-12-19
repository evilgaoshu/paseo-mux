import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isDocsOnly, resolveDocsOnly } from "../../.github/scripts/docs-only.mjs";

const SCRIPT = fileURLToPath(new URL("../../.github/scripts/docs-only.mjs", import.meta.url));
const CI = new URL("../../.github/workflows/ci.yml", import.meta.url);

/** The text of one top-level job in ci.yml. */
function job(ci: string, id: string): string {
  const body = ci.split(/^ {2}(?=[a-z0-9-]+:$)/m).find((part) => part.startsWith(`${id}:\n`));
  if (!body) throw new Error(`ci.yml has no job ${id}`);
  return body;
}

describe("docs-only pull requests", () => {
  let repo: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const write = async (file: string, text: string) => {
    await mkdir(dirname(join(repo, file)), { recursive: true });
    await writeFile(join(repo, file), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  /** Check out a merge commit like GitHub's refs/pull/N/merge: first parent is the base, second the PR head. */
  const mergePr = () => {
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  };

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "pmx-docs-only-"));
    git("init", "-q", "-b", "main");
    await write("README.md", "readme\n");
    await write("plugin/server/a.ts", "export const a = 1;\nexport const b = 2;\n");
    commit("base");
    git("checkout", "-q", "-b", "pr");
  });
  afterEach(() => rm(repo, { recursive: true, force: true }));

  it("accepts only non-empty lists of .md files", () => {
    expect(isDocsOnly(["README.md", "docs/USAGE.md", "plugin/OVERVIEW.zh-CN.md"])).toBe(true);
    expect(isDocsOnly([])).toBe(false);
    expect(isDocsOnly(["README.md", "plugin/package.json"])).toBe(false);
    expect(isDocsOnly(["docs/shot.png"])).toBe(false);
    expect(isDocsOnly(["plugin/server/readme.md.ts"])).toBe(false);
  });

  it("compares the whole PR with its base, ignoring what landed on main meanwhile", async () => {
    await write("docs/中文.md", "doc\n");
    commit("docs");
    git("checkout", "-q", "main");
    await write("plugin/server/a.ts", "export const a = 3;\n");
    commit("code on main");
    mergePr();
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: repo }).docsOnly).toBe(true);
  });

  it("sees code changed in an earlier commit of the PR", async () => {
    await write("plugin/server/a.ts", "export const a = 4;\n");
    commit("code");
    await write("README.md", "new\n");
    commit("docs");
    mergePr();
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: repo }).docsOnly).toBe(false);
  });

  it("treats code renamed to .md as a code change", () => {
    git("mv", "plugin/server/a.ts", "a.md");
    commit("rename");
    mergePr();
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: repo }).docsOnly).toBe(false);
  });

  it("runs everything when HEAD is not a merge commit, git fails, or the event is not a pull request", async () => {
    await write("README.md", "new\n");
    commit("docs");
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: repo }).docsOnly).toBe(false);
    mergePr();
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: repo }).docsOnly).toBe(true);
    for (const eventName of ["push", "workflow_dispatch", undefined]) {
      expect(resolveDocsOnly({ eventName, cwd: repo }).docsOnly).toBe(false);
    }
    expect(resolveDocsOnly({ eventName: "pull_request", cwd: join(repo, "missing") }).docsOnly).toBe(false);
  });

  it("prints exactly one output line for $GITHUB_OUTPUT", async () => {
    await write("README.md", "new\n");
    commit("docs");
    mergePr();
    const env = { ...process.env, GITHUB_EVENT_NAME: "pull_request" };
    expect(execFileSync(process.execPath, [SCRIPT], { cwd: repo, encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] })).toBe(
      "docs_only=true\n",
    );
  });

  it("gates only the smoke and e2e jobs in ci.yml, and runs them when detection fails", async () => {
    const ci = await readFile(CI, "utf8");
    const gate = /^ {4}needs: \[changes\]\n {4}if: \$\{\{ !cancelled\(\) && needs\.changes\.outputs\.docs_only != 'true' \}\}$/m;
    for (const id of ["tmux-smoke", "herdr-core-smoke", "rex-smoke", "e2e-daemon-shard", "e2e-frontend"]) {
      expect(job(ci, id), id).toMatch(gate);
    }
    for (const id of ["lint", "test"]) expect(job(ci, id), id).not.toMatch(/^ {4}(needs|if):/m);
    expect(ci).not.toMatch(/^\s+paths(-ignore)?:/m);
  });

  it("lets the required daemon e2e check accept skipped shards only for a docs-only PR", async () => {
    const script = job(await readFile(CI, "utf8"), "e2e-daemon").match(/run: \|\n((?: {10}.*\n)+)/)?.[1];
    expect(script).toBeDefined();
    const passes = (SHARDS: string, DOCS_ONLY: string) =>
      spawnSync("bash", ["-e", "-c", script!], { env: { PATH: process.env.PATH, SHARDS, DOCS_ONLY } }).status === 0;
    expect(passes("success", "false")).toBe(true);
    expect(passes("success", "")).toBe(true);
    expect(passes("skipped", "true")).toBe(true);
    for (const docsOnly of ["false", ""]) expect(passes("skipped", docsOnly)).toBe(false);
    for (const result of ["failure", "cancelled"]) {
      for (const docsOnly of ["true", "false", ""]) expect(passes(result, docsOnly)).toBe(false);
    }
  });
});
