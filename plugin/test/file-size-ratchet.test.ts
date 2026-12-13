import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// File-size ratchet. Source files stay under `limit` lines. Files that were already over it are recorded in
// `file-size-ratchet.json` with their size; they may only shrink, and the record has to follow them down, so a split
// module cannot grow back. Lines are counted like `wc -l` (newline characters).
//
// When this fails:
// - a new or unrecorded file is over the limit: split it (do not add it to the record);
// - a recorded file grew: move the new code into another module;
// - a recorded file shrank: lower its number in the record (or remove the entry once it is under the limit).

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RECORD_PATH = "test/file-size-ratchet.json";
const ROOTS = ["index.server.ts", "index.client.tsx", "server", "client", "shared", "harness-extension"];
const SOURCE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
/** Generated files: their size is not ours to choose. */
const EXCLUDED = new Set(["server/harness/pi/companion-source.ts"]);

interface Record {
  limit: number;
  files: { [path: string]: number };
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return SOURCE.test(entry.name) && !DECLARATION.test(entry.name) ? [full] : [];
  });
}

function countLines(text: string): number {
  let lines = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

function measure(): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const root of ROOTS) {
    const full = join(ROOT, root);
    for (const file of SOURCE.test(root) ? [full] : walk(full)) {
      const rel = relative(ROOT, file).split("\\").join("/");
      if (!EXCLUDED.has(rel)) sizes.set(rel, countLines(readFileSync(file, "utf8")));
    }
  }
  return sizes;
}

/** Problems with the current sizes against the record, as messages that say what to do. */
function ratchetProblems(sizes: ReadonlyMap<string, number>, record: Record): string[] {
  const problems: string[] = [];
  for (const [file, lines] of sizes) {
    const recorded = record.files[file];
    if (recorded === undefined) {
      if (lines >= record.limit) {
        problems.push(`${file}: ${lines} lines, limit ${record.limit}. Split it; do not add it to ${RECORD_PATH}.`);
      }
    } else if (lines > recorded) {
      problems.push(`${file}: ${lines} lines, recorded ${recorded}. It may only shrink: move the new code into another module.`);
    } else if (lines < record.limit) {
      problems.push(`${file}: ${lines} lines, now under ${record.limit}. Remove its entry from ${RECORD_PATH}.`);
    } else if (lines < recorded) {
      problems.push(`${file}: ${lines} lines, recorded ${recorded}. Lower its entry in ${RECORD_PATH} to ${lines}.`);
    }
  }
  for (const file of Object.keys(record.files)) {
    if (!sizes.has(file)) problems.push(`${file}: recorded in ${RECORD_PATH} but no longer exists. Remove its entry.`);
  }
  return problems;
}

describe("file-size ratchet", () => {
  it("reports growth, unrecorded large files and stale records", () => {
    const record: Record = { limit: 10, files: { "big.ts": 20, "shrunk.ts": 20, "small-now.ts": 20, "gone.ts": 15 } };
    const sizes = new Map([
      ["ok.ts", 9],
      ["new-big.ts", 10],
      ["big.ts", 21],
      ["shrunk.ts", 18],
      ["small-now.ts", 9],
    ]);
    expect(ratchetProblems(sizes, record)).toEqual([
      `new-big.ts: 10 lines, limit 10. Split it; do not add it to ${RECORD_PATH}.`,
      "big.ts: 21 lines, recorded 20. It may only shrink: move the new code into another module.",
      `shrunk.ts: 18 lines, recorded 20. Lower its entry in ${RECORD_PATH} to 18.`,
      `small-now.ts: 9 lines, now under 10. Remove its entry from ${RECORD_PATH}.`,
      `gone.ts: recorded in ${RECORD_PATH} but no longer exists. Remove its entry.`,
    ]);
    expect(ratchetProblems(new Map([["big.ts", 20]]), { limit: 10, files: { "big.ts": 20 } })).toEqual([]);
  });

  it("counts lines like wc -l", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(1);
  });

  it("source files stay within the limit and recorded files only shrink", () => {
    const record = JSON.parse(readFileSync(join(ROOT, RECORD_PATH), "utf8")) as Record;
    const sizes = measure();
    expect(sizes.size).toBeGreaterThan(100);
    expect(ratchetProblems(sizes, record)).toEqual([]);
  });
});
