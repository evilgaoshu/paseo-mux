import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Paseo bundles `shared/` for both the client and the server, and its plugin
// builder refuses any Node built-in there ("Node module cannot be imported into
// the plugin shared bundle"), which fails `paseo plugin install` (#87).
// Node-only helpers belong in `server/` (or `scripts/`).

const SHARED_DIR = fileURLToPath(new URL("../shared/", import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
const NODE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return SOURCE.test(entry.name) && !DECLARATION.test(entry.name) ? [full] : [];
  });
}

function isNodeBuiltin(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  return NODE_BUILTINS.has(specifier.split("/")[0]!);
}

function importsOf(file: string): string[] {
  const info = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
  return info.importedFiles.map((ref) => ref.fileName);
}

describe("shared bundle purity (#87)", () => {
  it("recognizes Node built-ins with and without the node: prefix", () => {
    expect(isNodeBuiltin("node:crypto")).toBe(true);
    expect(isNodeBuiltin("fs")).toBe(true);
    expect(isNodeBuiltin("fs/promises")).toBe(true);
    expect(isNodeBuiltin("zod")).toBe(false);
    expect(isNodeBuiltin("./rpc.js")).toBe(false);
  });

  it("no module under shared/ imports a Node built-in or server-only code", () => {
    const files = sourceFiles(SHARED_DIR);
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap((file) =>
      importsOf(file)
        .filter((spec) => isNodeBuiltin(spec) || /(?:^|\/)server\//.test(spec))
        .map((spec) => `${file.slice(SHARED_DIR.length)} -> ${spec}`),
    );
    expect(offenders).toEqual([]);
  });
});
