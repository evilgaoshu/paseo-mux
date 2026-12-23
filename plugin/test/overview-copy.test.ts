import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Drift-detection and registry compliance guard for `plugin/OVERVIEW.md` and `plugin/OVERVIEW.zh-CN.md`.
// Ensures listing overviews follow Paseo registry rules (no em dashes, no plugin install commands)
// and that every Settings breadcrumb and referenced UI label exists in shipped plugin sources.

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const OVERVIEW_FILES = ["OVERVIEW.md", "OVERVIEW.zh-CN.md"] as const;
const MANIFEST_PATH = join(PLUGIN_ROOT, "paseo-plugin.json");

const SOURCE_RE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const RUNTIME_ROOTS = ["index.server.ts", "index.client.tsx", "server", "client", "shared", "harness-extension"];
const EXCLUDED_SOURCES = new Set(["server/harness/pi/companion-source.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return SOURCE_RE.test(entry.name) && !DECLARATION_RE.test(entry.name) ? [full] : [];
  });
}

function shippedSourceFiles(): string[] {
  return RUNTIME_ROOTS.flatMap((root) => {
    const full = join(PLUGIN_ROOT, root);
    return SOURCE_RE.test(root) ? [full] : walk(full);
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

function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ");
}

function collectExactLiterals(files: ReadonlyArray<{ name: string; content: string }>): Set<string> {
  const literals = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.add(normalizeWs(node.text));
    } else if (ts.isJsxText(node)) {
      const text = normalizeWs(node.text).trim();
      if (text) literals.add(text);
    }
    ts.forEachChild(node, visit);
  };
  for (const file of files) {
    const sf = ts.createSourceFile(file.name, file.content, ts.ScriptTarget.Latest, true, scriptKind(file.name));
    visit(sf);
  }
  return literals;
}

function checkOverviewRegistryRules(markdown: string, filename = "OVERVIEW.md"): string[] {
  const problems: string[] = [];
  if (!markdown.replace(/<!--[\s\S]*?-->/g, "").trim()) {
    problems.push(`${filename} must not be empty`);
  }
  if (markdown.includes("—")) {
    problems.push(`${filename} must not contain em dashes (—)`);
  }
  if (/\bpaseo\s+plugin\s+(?:add|install)\b/i.test(markdown)) {
    problems.push(`${filename} must not contain plugin installation commands (paseo plugin add/install)`);
  }
  if (/\bnpm\s+(?:install|i)\b/i.test(markdown)) {
    problems.push(`${filename} must not contain npm install commands`);
  }
  return problems;
}

const UI_LABELS = [
  "Mux",
  "Rex (Experimental)",
  "Disable usage polling",
  "Hooks",
  "Session hooks",
  "Install hooks",
  "Confirm install",
  "Remove hooks",
  "Confirm remove",
  "Enable input",
  "Install",
  "Update",
  "Update companion",
  "Pi input companion",
  "Replace file",
  "Replace",
  "Needs you",
  "Finished",
  "Working",
  "Idle",
  "Terminals",
  "+ New",
  "Chat",
  "Terminal",
  "Backends",
  "Backend mode",
  "Default launch backend",
  "Remote host aliases",
  "Agents",
  "Timeline",
  "Compact tool & thinking activity",
  "Notifications",
  "Native notifications",
  "Approvals",
  "Hook approval wait (seconds)",
  "Experimental",
  "Hook-first status detection (Experimental)",
  "Diagnostics",
  "Health check",
  "Run check",
  "Bug report info",
  "Copy diagnostics",
  "Allow once",
  "Trust folder",
  "Deny",
  "via hook",
  "via screen",
  "Awaiting confirmation",
  "Confirmed",
  "Unconfirmed",
  "Not applied",
  "Refresh Antigravity quota",
] as const;

// Slash commands are registered without the leading `/` in `client.addSlashCommand({ name })`.
const SLASH_COMMANDS = ["refresh-quota"] as const;

describe("plugin/OVERVIEW*.md registry and copy alignment", () => {
  const sourceFiles = shippedSourceFiles().map((file) => ({
    name: relative(PLUGIN_ROOT, file).split("\\").join("/"),
    content: readFileSync(file, "utf8"),
  }));
  const exactLiterals = collectExactLiterals(sourceFiles);
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as { name: string };

  it("self-test: registry rule checker rejects empty content, em dashes, and install commands", () => {
    expect(checkOverviewRegistryRules("Plain factual text.")).toEqual([]);
    expect(checkOverviewRegistryRules("<!-- comment only -->")).toContain("OVERVIEW.md must not be empty");
    expect(checkOverviewRegistryRules("Uses an em dash — forbidden.")).toContain(
      "OVERVIEW.md must not contain em dashes (—)",
    );
    expect(checkOverviewRegistryRules("包含中文破折号——禁止。", "OVERVIEW.zh-CN.md")).toContain(
      "OVERVIEW.zh-CN.md must not contain em dashes (—)",
    );
    expect(checkOverviewRegistryRules("Run `paseo plugin add evilgaoshu/paseo-mux`.")).toContain(
      "OVERVIEW.md must not contain plugin installation commands (paseo plugin add/install)",
    );
    expect(checkOverviewRegistryRules("Run `paseo plugin install git:evilgaoshu/paseo-mux:plugin`.")).toContain(
      "OVERVIEW.md must not contain plugin installation commands (paseo plugin add/install)",
    );
    expect(checkOverviewRegistryRules("Run `npm install` or `npm i` first.")).toContain(
      "OVERVIEW.md must not contain npm install commands",
    );
  });

  describe.each(OVERVIEW_FILES)("plugin/%s", (filename) => {
    const readOverview = (): string => readFileSync(join(PLUGIN_ROOT, filename), "utf8");

    it("complies with Paseo registry overview rules (no em dashes, no install commands)", () => {
      expect(checkOverviewRegistryRules(readOverview(), filename)).toEqual([]);
    });

    it(`Settings breadcrumbs in plugin/${filename} use the plugin display name and live Settings labels`, () => {
      const markdown = readOverview();
      const breadcrumbs = [...markdown.matchAll(/\*\*(Settings → Plugins → [^*]+)\*\*/g)].map((m) => m[1]);
      expect(breadcrumbs.length).toBeGreaterThan(0);

      for (const crumb of breadcrumbs) {
        const parts = crumb.split(" → ").map((p) => p.trim());
        expect(parts[2], `Breadcrumb "${crumb}" in plugin/${filename} should name plugin "${manifest.name}"`).toBe(
          manifest.name,
        );
        for (const leaf of parts.slice(3)) {
          expect(
            exactLiterals.has(leaf),
            `Settings label "${leaf}" in breadcrumb "${crumb}" in plugin/${filename} not found in plugin sources`,
          ).toBe(true);
        }
      }
    });

    it(`documented UI labels in plugin/${filename} exist verbatim in shipped plugin sources`, () => {
      const markdown = readOverview();

      for (const label of UI_LABELS) {
        expect(
          markdown.includes(`**${label}**`) || markdown.includes(`\`${label}\``),
          `Expected plugin/${filename} to reference UI label "${label}"`,
        ).toBe(true);
        expect(
          exactLiterals.has(label),
          `UI label "${label}" referenced in plugin/${filename} was not found in plugin sources`,
        ).toBe(true);
      }

      for (const cmd of SLASH_COMMANDS) {
        expect(
          markdown.includes(`\`/${cmd}\``),
          `Expected plugin/${filename} to reference slash command "/${cmd}"`,
        ).toBe(true);
        expect(
          exactLiterals.has(cmd),
          `Slash command "${cmd}" referenced in plugin/${filename} was not found in plugin sources`,
        ).toBe(true);
      }

      // "Install companion" is only an accessibilityLabel (never a visible button label).
      expect(markdown).not.toContain("**Install companion**");
    });
  });
});
