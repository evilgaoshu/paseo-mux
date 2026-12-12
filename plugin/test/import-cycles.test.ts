import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Paseo bundles the plugin to CJS / Metro modules, where a runtime import cycle can leave a binding `undefined` while
// the modules initialize. Type-only cycles are fine: the compiler erases those imports.

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DIRS = ["server", "client", "shared", "harness-extension"];
const ENTRY_FILES = ["index.server.ts", "index.client.tsx"];
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Module path -> paths it imports at runtime. Paths are relative to plugin/ and use "/". */
type Graph = Map<string, string[]>;

function isErased(statement: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  // tsc and esbuild (Paseo's bundler) erase `{ type A, type B }` like `type { A, B }`.
  const allTypes = (elements: readonly (ts.ImportSpecifier | ts.ExportSpecifier)[]) => elements.every((element) => element.isTypeOnly);
  if (ts.isExportDeclaration(statement)) {
    const clause = statement.exportClause;
    return statement.isTypeOnly || (!!clause && ts.isNamedExports(clause) && allTypes(clause.elements));
  }
  const clause = statement.importClause;
  if (!clause) return false; // side-effect import
  const bindings = clause.namedBindings;
  return clause.isTypeOnly || (!clause.name && !!bindings && ts.isNamedImports(bindings) && allTypes(bindings.elements));
}

/**
 * Specifiers evaluated while the module initializes: static imports, side-effect imports, re-exports and module-level
 * require(). Dynamic import() and require() inside a function are left out on purpose: they run lazily, normally after
 * every module has initialized, and are the usual way to break a cycle. An import whose names are used only as types
 * but that lacks the `type` keyword does count, so the fix for such a report is to add the keyword.
 */
function runtimeSpecifiers(path: string, source: string): string[] {
  const specifiers: string[] = [];
  const add = (node: ts.Node | undefined) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (!isErased(node)) add(node.moduleSpecifier);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
      return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require") {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
  return specifiers;
}

function resolveModule(from: string, specifier: string, has: (path: string) => boolean): string | undefined {
  const target = posix.join(posix.dirname(from), specifier).replace(/\/$/, "");
  // TypeScript sources are imported by their output name: ./a.js is a.ts or a.tsx, ./a.mjs is a.mts.
  const asSource = target.match(/^(.*)\.([cm]?)jsx?$/);
  const candidates = asSource ? [`${asSource[1]}.${asSource[2]}ts`, `${asSource[1]}.tsx`] : [];
  candidates.push(target);
  for (const base of [target, posix.join(target, "index")]) candidates.push(`${base}.ts`, `${base}.tsx`);
  return candidates.find(has);
}

/** Relative specifiers that name neither a scanned module nor an existing non-code asset end up in `unresolved`. */
function buildGraph(
  sources: ReadonlyMap<string, string>,
  assetExists: (path: string) => boolean = () => false,
): { graph: Graph; unresolved: string[] } {
  const graph: Graph = new Map();
  const unresolved: string[] = [];
  for (const [path, source] of sources) {
    const targets = new Set<string>();
    for (const specifier of runtimeSpecifiers(path, source)) {
      if (!/^\.\.?(?:\/|$)/.test(specifier)) continue;
      const target = resolveModule(path, specifier, (candidate) => sources.has(candidate));
      if (target) {
        targets.add(target);
        continue;
      }
      const asset = posix.join(posix.dirname(path), specifier);
      const isAsset = posix.extname(asset) !== "" && !CODE_FILE.test(asset) && assetExists(asset);
      if (!isAsset) unresolved.push(`${path} -> ${specifier}`);
    }
    graph.set(path, [...targets]);
  }
  return { graph, unresolved };
}

/** Shortest import path from `start` back to itself, e.g. [a, b, a]. */
function shortestCycle(graph: Graph, start: string): string[] | undefined {
  const seen = new Set<string>();
  const queue = [[start]];
  for (const path of queue) {
    for (const next of graph.get(path[path.length - 1]!) ?? []) {
      if (next === start) return [...path, start];
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return undefined;
}

/**
 * Readable cycles such as "a.ts -> b.ts -> a.ts", shortest first. One bad import often closes many overlapping cycles,
 * so a cycle that shares a module with an already reported, shorter one is left out.
 */
function findCycles(graph: Graph): string[] {
  const cycles = [...graph.keys()]
    .sort()
    .flatMap((path) => {
      const cycle = shortestCycle(graph, path);
      return cycle ? [cycle] : [];
    })
    .sort((left, right) => left.length - right.length);
  const reported = new Set<string>();
  return cycles.flatMap((cycle) => {
    if (cycle.some((path) => reported.has(path))) return [];
    for (const path of cycle) reported.add(path);
    return [cycle.join(" -> ")];
  });
}

function readPluginSources(): Map<string, string> {
  const paths = [...ENTRY_FILES];
  for (const dir of SOURCE_DIRS) {
    for (const entry of readdirSync(join(PLUGIN_ROOT, dir), { recursive: true, encoding: "utf8" })) {
      if (CODE_FILE.test(entry) && !DECLARATION_FILE.test(entry)) paths.push(`${dir}/${entry.split(sep).join("/")}`);
    }
  }
  return new Map(paths.map((path) => [path, readFileSync(join(PLUGIN_ROOT, path), "utf8")]));
}

const graphOf = (sources: Record<string, string>) => buildGraph(new Map(Object.entries(sources)));
const cyclesOf = (sources: Record<string, string>) => {
  const { graph, unresolved } = graphOf(sources);
  expect(unresolved).toEqual([]);
  return findCycles(graph);
};

describe("plugin runtime imports", () => {
  const { graph, unresolved } = buildGraph(readPluginSources(), (path) => existsSync(join(PLUGIN_ROOT, path)));

  it("scans the whole plugin", () => {
    const edges = [...graph.values()].flat().length;
    // Floors well below the real numbers (about 190 files and 600 edges), so that an empty or partial scan fails.
    expect(graph.size).toBeGreaterThan(150);
    expect(edges).toBeGreaterThan(300);
    for (const dir of SOURCE_DIRS) {
      expect([...graph.keys()].some((path) => path.startsWith(`${dir}/`)), `${dir}/ was not scanned`).toBe(true);
    }
    for (const entry of ENTRY_FILES) {
      expect(graph.get(entry)?.length, `${entry} has no runtime imports`).toBeGreaterThan(0);
    }
  });

  it("resolves every relative import", () => {
    expect(unresolved, `Relative imports outside the scanned modules:\n${unresolved.join("\n")}`).toEqual([]);
  });

  it("has no import cycles", () => {
    const cycles = findCycles(graph);
    expect(cycles, `Runtime import cycles (use \`import type\` or move the shared code):\n${cycles.join("\n")}`).toEqual([]);
  });
});

describe("import cycle detector", () => {
  it("finds two-module, longer and self-import cycles", () => {
    expect(cyclesOf({ "a.ts": 'import { b } from "./b.js";', "b.ts": 'import { a } from "./a.js";' })).toEqual([
      "a.ts -> b.ts -> a.ts",
    ]);
    expect(
      cyclesOf({
        "entry.ts": 'import "./x/a.js";',
        "x/a.ts": 'import "../y/b.js";',
        "y/b.ts": 'export * from "./c.js";',
        "y/c.ts": 'import * as a from "../x/a.js";',
      }),
    ).toEqual(["x/a.ts -> y/b.ts -> y/c.ts -> x/a.ts"]);
    expect(cyclesOf({ "a.ts": 'import "./a.js";' })).toEqual(["a.ts -> a.ts"]);
  });

  it("reports separate cycles separately", () => {
    expect(
      cyclesOf({
        "a.ts": 'import "./b.js"; import "./c.js";',
        "b.ts": 'import "./a.js";',
        "c.ts": 'import "./d.js";',
        "d.ts": 'import "./c.js";',
      }),
    ).toEqual(["a.ts -> b.ts -> a.ts", "c.ts -> d.ts -> c.ts"]);
  });

  it("reports only the shortest of overlapping cycles", () => {
    expect(
      cyclesOf({
        "a.ts": 'import "./c.js";',
        "b.ts": 'import "./a.js"; import "./c.js";',
        "c.ts": 'import "./b.js";',
      }),
    ).toEqual(["b.ts -> c.ts -> b.ts"]);
  });

  it("does not flag a diamond", () => {
    expect(
      cyclesOf({
        "a.ts": 'import "./b.js"; import "./c.js";',
        "b.ts": 'import "./d.js";',
        "c.ts": 'import "./d.js";',
        "d.ts": "export const d = 1;",
      }),
    ).toEqual([]);
  });

  it.each([
    'import type { A } from "./a.js";',
    'import type A from "./a.js";',
    'import type * as A from "./a.js";',
    'import { type A, type B } from "./a.js";',
    'export type { A } from "./a.js";',
    'export type * from "./a.js";',
    'export { type A, type B } from "./a.js";',
    'type A = import("./a.js").A;',
    'const load = () => import("./a.js");',
    'function load() { return require("./a.js"); }',
    '// import "./a.js";\nconst text = \'import "./a.js"\';',
  ])("ignores erased and lazy imports: %s", (source) => {
    expect(graphOf({ "a.ts": "", "b.ts": source })).toEqual({ graph: new Map([["a.ts", []], ["b.ts", []]]), unresolved: [] });
  });

  it.each([
    'import "./a.js";',
    'import a from "./a.js";',
    'import * as a from "./a.js";',
    'import { a, type A } from "./a.js";',
    'import a, { type A } from "./a.js";',
    'export { a } from "./a.js";',
    'export { a, type A } from "./a.js";',
    'export * from "./a.js";',
    'export * as a from "./a.js";',
    'import a = require("./a.js");',
    'const { a } = require("./a.js");',
    'if (process.env.X) { require("./a.js"); }',
  ])("counts runtime imports: %s", (source) => {
    expect(graphOf({ "a.ts": "", "b.ts": source }).graph.get("b.ts")).toEqual(["a.ts"]);
  });

  it("resolves suffixed, extensionless and directory specifiers", () => {
    const sources = new Map([
      ["client/view.tsx", ""],
      ["client/index.ts", ""],
      ["server/core.mjs", ""],
      ["server/util/index.ts", ""],
    ]);
    const resolve = (specifier: string) => resolveModule("client/main.ts", specifier, (path) => sources.has(path));
    for (const specifier of ["./view", "./view.js", "./view.jsx", "./view.tsx"]) {
      expect(resolve(specifier), specifier).toBe("client/view.tsx");
    }
    for (const specifier of [".", "./", "./index", "../client"]) expect(resolve(specifier), specifier).toBe("client/index.ts");
    expect(resolve("../server/core.mjs")).toBe("server/core.mjs");
    expect(resolve("../server/util")).toBe("server/util/index.ts");
    expect(resolve("./missing.js")).toBeUndefined();
  });

  it("reports unresolved relative imports but accepts existing assets", () => {
    const source = 'import "node:fs"; import "zod"; import "./gone.js"; import "./logo.png"; import "./gone.png"; import "./script.mjs";';
    const onDisk = new Set(["client/logo.png", "client/script.mjs"]);
    const { unresolved } = buildGraph(new Map([["client/a.ts", source]]), (path) => onDisk.has(path));
    expect(unresolved).toEqual(["./gone.js", "./gone.png", "./script.mjs"].map((specifier) => `client/a.ts -> ${specifier}`));
  });
});
