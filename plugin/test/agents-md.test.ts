import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// AGENTS.md is loaded whole into every agent's context. Codex cuts project instructions off at 32 KiB by default
// (`project_doc_max_bytes`, shared with any nested AGENTS.md), which would silently drop the last sections. When the
// size check fails, move detail to docs/ (safety rules: docs/SAFETY-INVARIANTS.md) instead of raising the limit.
const MAX_BYTES = 20_000;

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = dirname(join(PLUGIN_ROOT, "."));
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const agents = read("AGENTS.md");
const rules = read("docs/SAFETY-INVARIANTS.md");

/** GitHub's heading anchor. */
const anchorOf = (heading: string) => heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
const sections = [...rules.matchAll(/^## (.+)$/gm)].map((match) => match[1]!);
/** Rows of the "read before touching" table: the linked anchor and the file patterns. */
const rows = [...agents.matchAll(/^\| \[[^\]]+\]\(docs\/SAFETY-INVARIANTS\.md#([^)]+)\) \| (.+) \|$/gm)].map((match) => ({
  anchor: match[1]!,
  patterns: [...match[2]!.matchAll(/`([^`]+\.(?:ts|mjs))`/g)].map((pattern) => pattern[1]!),
}));

describe("AGENTS.md", () => {
  it(`stays under ${MAX_BYTES} bytes`, () => {
    expect(Buffer.byteLength(agents)).toBeLessThan(MAX_BYTES);
  });

  it("links every section of the full safety rules from the table, and no other", () => {
    expect(sections.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.anchor)).toEqual(sections.map(anchorOf));
  });

  it("names only files that exist in the table", () => {
    const files = readdirSync(join(PLUGIN_ROOT, "server"), { recursive: true, encoding: "utf8" }).map((file) => `server/${file.replaceAll("\\", "/")}`);
    for (const row of rows) {
      expect(row.patterns.length, row.anchor).toBeGreaterThan(0);
      for (const pattern of row.patterns) {
        expect(files.some((file) => matchesGlob(file, pattern)), `${pattern} matches no file`).toBe(true);
      }
    }
  });

  it("has a box for every safety section in the PR template", () => {
    const template = read(".github/pull_request_template.md");
    for (const section of ["Terminal writes", ...sections]) {
      expect(template).toContain(`- [ ] \`${section.replace(/ \(#\d+\)$/, "")}\``);
    }
  });

  it("links only to files that exist", () => {
    const targets = [...agents.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map((match) => match[1]!).filter((target) => !/^https?:/.test(target));
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) expect(existsSync(join(REPO_ROOT, target)), target).toBe(true);
  });
});
