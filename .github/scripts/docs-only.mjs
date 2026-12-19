#!/usr/bin/env node
// Decides whether a pull request changes only Markdown files, so ci.yml can skip the smoke and e2e jobs.
// Prints `docs_only=true|false` for $GITHUB_OUTPUT. Any doubt (not a pull request, not GitHub's merge commit, an
// empty diff, a git error) is `false`, which runs everything.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** @param {readonly string[]} files */
export function isDocsOnly(files) {
  return files.length > 0 && files.every((file) => file.endsWith(".md"));
}

/**
 * Files changed by the checked-out pull request merge commit relative to its base branch parent.
 * @param {string} cwd
 */
export function changedFiles(cwd) {
  /** @param {string[]} args */
  const git = (args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  // Fails unless HEAD is a merge commit: diffing an ordinary commit would see only the last commit of the PR.
  git(["rev-parse", "--verify", "HEAD^2"]);
  // --no-renames lists both sides of a rename, so moving code to a .md path still counts as a code change.
  return git(["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"]).split("\0").filter(Boolean);
}

/**
 * @param {{ eventName: string | undefined, cwd: string }} input
 * @returns {{ docsOnly: boolean, reason: string }}
 */
export function resolveDocsOnly({ eventName, cwd }) {
  if (eventName !== "pull_request") return { docsOnly: false, reason: `event is ${eventName || "unknown"}` };
  try {
    const files = changedFiles(cwd);
    return { docsOnly: isDocsOnly(files), reason: `${files.length} changed file(s)` };
  } catch (error) {
    return { docsOnly: false, reason: `cannot read the changed files: ${error instanceof Error ? error.message : error}` };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { docsOnly, reason } = resolveDocsOnly({ eventName: process.env.GITHUB_EVENT_NAME, cwd: process.cwd() });
  console.error(`docs_only=${docsOnly} (${reason})`);
  console.log(`docs_only=${docsOnly}`);
}
