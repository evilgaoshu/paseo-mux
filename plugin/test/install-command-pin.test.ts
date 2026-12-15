import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { PASEO_MUX_INSTALL_COMMAND } from "../client/helpers.js";

// The registry listing pins a reviewed commit; a git source without --ref installs whatever is on main.
const REGISTRY_INSTALL = "paseo plugin install evilgaoshu/paseo-mux";
const GIT_SOURCE_RE = /git:evilgaoshu\/paseo-mux(?::plugin)?/g;

const USER_DOCS = [
  "../../README.md",
  "../../README.zh-CN.md",
  "../../docs/INSTALL-FOR-AGENTS.md",
  "../../docs/USAGE.md",
  "../../docs/TROUBLESHOOTING.md",
];

/** Lines that name the git source without pinning a release tag with --ref. */
function unpinnedGitInstalls(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => {
    const matches = [...line.matchAll(GIT_SOURCE_RE)];
    return matches.some((match) => !/^\s+--ref\s+\S/.test(line.slice((match.index ?? 0) + match[0].length)));
  });
}

describe("install commands", () => {
  it("in-app remote setup command installs the reviewed registry release", () => {
    expect(PASEO_MUX_INSTALL_COMMAND).toContain(REGISTRY_INSTALL);
    expect(unpinnedGitInstalls(PASEO_MUX_INSTALL_COMMAND)).toEqual([]);
  });

  it("README and agent guide lead with the registry install", async () => {
    for (const doc of USER_DOCS.slice(0, 3)) {
      expect(await readFile(new URL(doc, import.meta.url), "utf8"), doc).toContain(REGISTRY_INSTALL);
    }
  });

  it("user docs never show an unpinned git install", async () => {
    for (const doc of USER_DOCS) {
      expect(unpinnedGitInstalls(await readFile(new URL(doc, import.meta.url), "utf8")), doc).toEqual([]);
    }
  });

  it("flags a git source without --ref and accepts one with it", () => {
    expect(unpinnedGitInstalls("paseo plugin install git:evilgaoshu/paseo-mux:plugin")).toHaveLength(1);
    expect(unpinnedGitInstalls("`paseo plugin install git:evilgaoshu/paseo-mux:plugin`")).toHaveLength(1);
    expect(unpinnedGitInstalls("paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.5.0")).toEqual([]);
  });
});
