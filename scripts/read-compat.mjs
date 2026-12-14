#!/usr/bin/env node
// Reads a dotted key from `UPSTREAM_BASELINES` in `plugin/server/compat.ts` without installing
// npm dependencies or requiring TypeScript compilation, so CI download steps stay locked to the
// same single source of truth on Node 22 and Node 24.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Extract and parse the `UPSTREAM_BASELINES` object literal from `server/compat.ts`.
 * @param {string} source
 * @returns {Record<string, unknown>}
 */
function parseUpstreamBaselines(source) {
  const startMatch = /export\s+const\s+UPSTREAM_BASELINES\s*=\s*\{/.exec(source);
  if (!startMatch) {
    throw new Error("Could not find `export const UPSTREAM_BASELINES = { ... }` in server/compat.ts");
  }
  const openIndex = startMatch.index + startMatch[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let closeIndex = -1;

  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        closeIndex = i;
        break;
      }
    }
  }

  if (closeIndex === -1) {
    throw new Error("Unterminated UPSTREAM_BASELINES object literal in server/compat.ts");
  }

  const rawObject = source.slice(openIndex, closeIndex + 1);
  const withoutComments = rawObject.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith('"') ? token : ""),
  );
  const jsonText = withoutComments
    .replace(
      /"(?:\\.|[^"\\])*"|([,{]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g,
      (match, prefix, key, suffix) => (key ? `${prefix}"${key}"${suffix}` : match),
    )
    .replace(
      /"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
      (match, close) => (close ? close : match),
    );
  const parsed = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("UPSTREAM_BASELINES did not parse to a plain object");
  }
  return parsed;
}

const keyPath = process.argv[2]?.trim();
if (!keyPath) {
  process.stderr.write("Usage: node scripts/read-compat.mjs <dotted.key>\n");
  process.exit(1);
}

const compatPath = fileURLToPath(new URL("../plugin/server/compat.ts", import.meta.url));
const source = readFileSync(compatPath, "utf8");
/** @type {unknown} */
let current = parseUpstreamBaselines(source);

for (const segment of keyPath.split(".")) {
  if (
    !segment ||
    segment === "__proto__" ||
    segment === "prototype" ||
    segment === "constructor" ||
    !current ||
    typeof current !== "object" ||
    !Object.hasOwn(current, segment)
  ) {
    process.stderr.write(`Unknown compat baseline key: ${keyPath}\n`);
    process.exit(1);
  }
  current = /** @type {Record<string, unknown>} */ (current)[segment];
}

if (typeof current !== "string" && typeof current !== "number" && typeof current !== "boolean") {
  process.stderr.write(`Compat baseline key "${keyPath}" does not resolve to a scalar value\n`);
  process.exit(1);
}

process.stdout.write(`${String(current)}\n`);
