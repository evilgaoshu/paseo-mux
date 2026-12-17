import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { PASEO_MUX_INSTALL_COMMAND } from "../client/helpers.js";

// The registry listing pins a reviewed commit; a git source without --ref installs whatever is on main.
const REGISTRY_INSTALL = "paseo plugin install evilgaoshu/paseo-mux";
const GIT_SOURCE_RE = /git:evilgaoshu\/paseo-mux(?::plugin)?/g;
const CLONE_ONLY_SCRIPT_PATH_RE = /\bplugin\/scripts\/[^\s`'")]+/g;
const HOOK_SCRIPT_PATH_RE = /\bscripts\/(?:install-tmux-hooks|uninstall-hooks)\.mjs\b/g;

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE_RE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const SHIPPED_ROOTS = ["index.server.ts", "index.client.tsx", "server", "client", "shared"];
const EXCLUDED_SOURCES = new Set(["server/harness/pi/companion-source.ts"]);

const USER_DOCS = [
  "../../README.md",
  "../../README.zh-CN.md",
  "../../docs/INSTALL-FOR-AGENTS.md",
  "../../docs/USAGE.md",
  "../../docs/TROUBLESHOOTING.md",
  "../OVERVIEW.md",
  "../OVERVIEW.zh-CN.md",
];

/** Lines that name the git source without pinning a release tag with --ref. */
function unpinnedGitInstalls(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => {
    const matches = [...line.matchAll(GIT_SOURCE_RE)];
    return matches.some((match) => !/^\s+--ref\s+\S/.test(line.slice((match.index ?? 0) + match[0].length)));
  });
}

function cloneOnlyScriptPaths(text: string): string[] {
  return [...text.matchAll(CLONE_ONLY_SCRIPT_PATH_RE)].map((match) => match[0]);
}

function hookScriptPaths(text: string): string[] {
  return [...text.matchAll(HOOK_SCRIPT_PATH_RE)].map((match) => match[0]);
}

function walkSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walkSources(full);
    return SOURCE_RE.test(entry.name) && !DECLARATION_RE.test(entry.name) ? [full] : [];
  });
}

function shippedSourceFiles(): string[] {
  return SHIPPED_ROOTS.flatMap((root) => {
    const full = join(PLUGIN_ROOT, root);
    return SOURCE_RE.test(root) ? [full] : walkSources(full);
  }).filter((file) => {
    const rel = relative(PLUGIN_ROOT, file).split("\\").join("/");
    return !EXCLUDED_SOURCES.has(rel);
  });
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.[cm]?js$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Collects string literals, template literal chunks, and JSX text nodes (ignoring comments). */
function extractSourceStrings(fileName: string, content: string): string[] {
  const strings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      if (node.text) strings.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  visit(sf);
  return strings;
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

describe("no clone-only plugin/scripts paths in user copy or user docs", () => {
  it("user docs never reference clone-only plugin/scripts/ paths", async () => {
    for (const doc of USER_DOCS) {
      expect(cloneOnlyScriptPaths(await readFile(new URL(doc, import.meta.url), "utf8")), doc).toEqual([]);
    }
  });

  it("shipped source literals and JSX text never reference clone-only plugin/scripts/ paths", () => {
    const violations: string[] = [];
    for (const file of shippedSourceFiles()) {
      const rel = relative(PLUGIN_ROOT, file).split("\\").join("/");
      const strings = extractSourceStrings(rel, readFileSync(file, "utf8"));
      for (const text of strings) {
        for (const match of cloneOnlyScriptPaths(text)) {
          violations.push(`${rel}: ${match}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("client UI and backend status diagnostics never reference hook CLI script filenames", () => {
    const checkedFiles = [
      ...walkSources(join(PLUGIN_ROOT, "client")),
      join(PLUGIN_ROOT, "server/backend/status.ts"),
    ];
    const violations: string[] = [];
    for (const file of checkedFiles) {
      const rel = relative(PLUGIN_ROOT, file).split("\\").join("/");
      const strings = extractSourceStrings(rel, readFileSync(file, "utf8"));
      for (const text of strings) {
        for (const match of hookScriptPaths(text)) {
          violations.push(`${rel}: ${match}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("self-test: catches clone-only script commands and hook CLI paths while allowing UI guidance and paseo plugin remove", () => {
    expect(cloneOnlyScriptPaths("node plugin/scripts/install-tmux-hooks.mjs --optional")).toEqual([
      "plugin/scripts/install-tmux-hooks.mjs",
    ]);
    expect(cloneOnlyScriptPaths("node plugin/scripts/uninstall-hooks.mjs")).toEqual([
      "plugin/scripts/uninstall-hooks.mjs",
    ]);
    expect(
      cloneOnlyScriptPaths("Install or update it from Mux → Hooks or Settings → Plugins → Mux → Session hooks."),
    ).toEqual([]);
    expect(cloneOnlyScriptPaths("paseo plugin remove paseo-mux")).toEqual([]);

    expect(
      hookScriptPaths('Optional tmux session hook for "claude" is outdated; update with scripts/install-tmux-hooks.mjs'),
    ).toEqual(["scripts/install-tmux-hooks.mjs"]);
    expect(hookScriptPaths("node scripts/uninstall-hooks.mjs")).toEqual(["scripts/uninstall-hooks.mjs"]);
    expect(
      hookScriptPaths(
        'Optional tmux session hook for "claude" is outdated; update from Mux → Hooks or Settings → Plugins → Mux → Session hooks',
      ),
    ).toEqual([]);

    const sampleInterp = ["$", "{name}"].join("");
    const sampleStrings = extractSourceStrings(
      "sample.tsx",
      [
        "// plugin/scripts/install-tmux-hooks.mjs in a comment is ignored",
        'const a = "node plugin/scripts/install-tmux-hooks.mjs --optional";',
        `const b = \`update with scripts/install-tmux-hooks.mjs for ${sampleInterp}\`;`,
        "const c = <Text>node plugin/scripts/uninstall-hooks.mjs</Text>;",
      ].join("\n"),
    );
    expect(sampleStrings.flatMap(cloneOnlyScriptPaths)).toEqual([
      "plugin/scripts/install-tmux-hooks.mjs",
      "plugin/scripts/uninstall-hooks.mjs",
    ]);
    expect(sampleStrings.flatMap(hookScriptPaths)).toEqual([
      "scripts/install-tmux-hooks.mjs",
      "scripts/install-tmux-hooks.mjs",
      "scripts/uninstall-hooks.mjs",
    ]);
  });
});
