import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Drift-detection guard for `docs/TROUBLESHOOTING.md` (AGENTS.md: "docs/TROUBLESHOOTING.md quotes user-facing
// messages... Update them together"). Extracts user-facing quotes from blockquotes, message/code/status tables,
// prose inline quotes, and Settings breadcrumbs, then verifies each against AST-extracted strings and template
// patterns from the shipped plugin sources.

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TROUBLESHOOTING_PATH = join(REPO_ROOT, "docs/TROUBLESHOOTING.md");
const MANIFEST_PATH = join(PLUGIN_ROOT, "paseo-plugin.json");

const SOURCE_RE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const DECLARATION_RE = /\.d\.[cm]?ts$/;
const RUNTIME_ROOTS = ["index.server.ts", "index.client.tsx", "server", "client", "shared", "harness-extension"];
const USER_SCRIPTS = [
  "scripts/install-tmux-hooks.mjs",
  "scripts/uninstall-hooks.mjs",
  "scripts/install-pi-companion.mjs",
];
/** Generated mirror of `harness-extension/pi.ts`; exclude so matches come from primary sources. */
const EXCLUDED_SOURCES = new Set(["server/harness/pi/companion-source.ts"]);

/** Sentinel marking an unresolved `${...}` interpolation inside an AST-extracted source template. */
const WILDCARD = "\0";
const MAX_VARIANTS = 16;

interface SourceCorpus {
  /** Exact standalone string literals and JSX text nodes found in shipped sources. */
  readonly exactLiterals: ReadonlySet<string>;
  /** Evaluated string and template patterns (using `WILDCARD` for dynamic `${...}` slots). */
  readonly patterns: readonly string[];
}

interface DocQuote {
  readonly line: number;
  readonly section: string;
  readonly kind: "blockquote" | "table" | "prose";
  readonly text: string;
}

interface ParsedQuote {
  readonly segments: readonly string[];
  readonly leadingPlaceholder: boolean;
  readonly trailingPlaceholder: boolean;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return SOURCE_RE.test(entry.name) && !DECLARATION_RE.test(entry.name) ? [full] : [];
  });
}

function shippedSourceFiles(): string[] {
  const files = RUNTIME_ROOTS.flatMap((root) => {
    const full = join(PLUGIN_ROOT, root);
    return SOURCE_RE.test(root) ? [full] : walk(full);
  });
  return [...files, ...USER_SCRIPTS.map((file) => join(PLUGIN_ROOT, file))].filter((file) => {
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

function collapseWildcards(text: string): string {
  return text.replace(/\0+/g, WILDCARD);
}

function dedupeCapped(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const collapsed = collapseWildcards(item);
    if (seen.has(collapsed)) continue;
    seen.add(collapsed);
    out.push(collapsed);
    if (out.length >= MAX_VARIANTS) break;
  }
  return out;
}

function cartesianConcat(left: readonly string[], right: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const l of left) {
    for (const r of right) {
      const combined = collapseWildcards(l + r);
      if (seen.has(combined)) continue;
      seen.add(combined);
      out.push(combined);
      if (out.length >= MAX_VARIANTS) return out;
    }
  }
  return out;
}

interface HelperFunction {
  readonly params: readonly string[];
  readonly body: ts.ConciseBody;
}

interface EvalScope {
  readonly vars: ReadonlyMap<string, ts.Expression>;
  readonly funcs: ReadonlyMap<string, HelperFunction>;
  readonly overrides?: ReadonlyMap<string, readonly string[]>;
  readonly visiting: ReadonlySet<string>;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function evalNumber(expr: ts.Expression, scope: EvalScope): number | null {
  const node = unwrapExpr(expr);
  if (ts.isNumericLiteral(node)) {
    const n = Number(node.text.replace(/_/g, ""));
    return Number.isFinite(n) ? n : null;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = evalNumber(node.operand, scope);
    return inner === null ? null : -inner;
  }
  if (ts.isIdentifier(node)) {
    if (scope.visiting.has(node.text)) return null;
    const bound = scope.vars.get(node.text);
    if (!bound) return null;
    const next = new Set(scope.visiting);
    next.add(node.text);
    return evalNumber(bound, { ...scope, visiting: next });
  }
  if (ts.isBinaryExpression(node)) {
    const left = evalNumber(node.left, scope);
    const right = evalNumber(node.right, scope);
    if (left === null || right === null) return null;
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.SlashToken:
        return right === 0 ? null : left / right;
      default:
        return null;
    }
  }
  return null;
}

function isStringLike(expr: ts.Expression, scope: EvalScope): boolean {
  const node = unwrapExpr(expr);
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  ) {
    return true;
  }
  if (ts.isConditionalExpression(node)) {
    return isStringLike(node.whenTrue, scope) || isStringLike(node.whenFalse, scope);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringLike(node.left, scope) || isStringLike(node.right, scope);
  }
  if (ts.isIdentifier(node)) {
    if (scope.overrides?.has(node.text)) return true;
    if (scope.visiting.has(node.text)) return false;
    const bound = scope.vars.get(node.text);
    if (!bound) return false;
    const next = new Set(scope.visiting);
    next.add(node.text);
    return isStringLike(bound, { ...scope, visiting: next });
  }
  return false;
}

function evalStringExpr(expr: ts.Expression, scope: EvalScope): string[] {
  const node = unwrapExpr(expr);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }
  if (ts.isTemplateExpression(node)) {
    let variants: string[] = [node.head.text];
    for (const span of node.templateSpans) {
      const num = evalNumber(span.expression, scope);
      const part = num !== null ? [String(num)] : evalStringExpr(span.expression, scope);
      variants = cartesianConcat(variants, part);
      if (span.literal.text) {
        variants = cartesianConcat(variants, [span.literal.text]);
      }
    }
    return dedupeCapped(variants);
  }
  if (ts.isConditionalExpression(node)) {
    return dedupeCapped([...evalStringExpr(node.whenTrue, scope), ...evalStringExpr(node.whenFalse, scope)]);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    if (isStringLike(node.left, scope) || isStringLike(node.right, scope)) {
      return cartesianConcat(evalStringExpr(node.left, scope), evalStringExpr(node.right, scope));
    }
    const num = evalNumber(node, scope);
    return num !== null ? [String(num)] : [WILDCARD];
  }
  if (ts.isIdentifier(node)) {
    const override = scope.overrides?.get(node.text);
    if (override) return [...override];
    if (scope.visiting.has(node.text)) return [WILDCARD];
    const bound = scope.vars.get(node.text);
    if (!bound) return [WILDCARD];
    const next = new Set(scope.visiting);
    next.add(node.text);
    const num = evalNumber(bound, { ...scope, visiting: next });
    if (num !== null) return [String(num)];
    if (isStringLike(bound, { ...scope, visiting: next })) {
      return evalStringExpr(bound, { ...scope, visiting: next });
    }
    return [WILDCARD];
  }
  const num = evalNumber(node, scope);
  if (num !== null) return [String(num)];
  return [WILDCARD];
}

function extractPatternsFromSource(fileName: string, content: string): {
  exactLiterals: string[];
  patterns: string[];
} {
  const sf = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const exactLiterals: string[] = [];
  const patterns: string[] = [];

  const collectScopeDecls = (statements: readonly ts.Statement[], parent: EvalScope): EvalScope => {
    const vars = new Map(parent.vars);
    const funcs = new Map(parent.funcs);
    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const init = unwrapExpr(decl.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              const params = init.parameters
                .map((p) => (ts.isIdentifier(p.name) ? p.name.text : null))
                .filter((p): p is string => p !== null);
              if (params.length === init.parameters.length) {
                funcs.set(decl.name.text, { params, body: init.body });
              }
            } else {
              vars.set(decl.name.text, decl.initializer);
            }
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        const params = stmt.parameters
          .map((p) => (ts.isIdentifier(p.name) ? p.name.text : null))
          .filter((p): p is string => p !== null);
        if (params.length === stmt.parameters.length) {
          funcs.set(stmt.name.text, { params, body: stmt.body });
        }
      }
    }
    return { vars, funcs, overrides: parent.overrides, visiting: parent.visiting };
  };

  const evalHelperBody = (body: ts.ConciseBody, scope: EvalScope): void => {
    const visitBody = (node: ts.Node, currentScope: EvalScope): void => {
      if (ts.isBlock(node)) {
        const nextScope = collectScopeDecls(node.statements, currentScope);
        for (const stmt of node.statements) visitBody(stmt, nextScope);
        return;
      }
      if (
        ts.isTemplateExpression(node) ||
        (ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
          isStringLike(node, currentScope))
      ) {
        for (const v of evalStringExpr(node, currentScope)) {
          patterns.push(normalizeWs(v));
        }
      }
      ts.forEachChild(node, (child) => visitBody(child, currentScope));
    };
    visitBody(body, scope);
  };

  const visit = (node: ts.Node, scope: EvalScope): void => {
    if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
      const nextScope = collectScopeDecls(node.statements, scope);
      for (const stmt of node.statements) visit(stmt, nextScope);
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const normalized = normalizeWs(node.text);
      exactLiterals.push(normalized);
      patterns.push(normalized);
      return;
    }
    if (ts.isJsxText(node)) {
      const text = normalizeWs(node.text).trim();
      if (text) {
        exactLiterals.push(text);
        patterns.push(text);
      }
      return;
    }
    if (ts.isTemplateExpression(node)) {
      for (const v of evalStringExpr(node, scope)) {
        patterns.push(normalizeWs(v));
      }
      // Still traverse sub-expressions to collect nested string literals (e.g., ternary branches).
      for (const span of node.templateSpans) visit(span.expression, scope);
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      isStringLike(node, scope)
    ) {
      for (const v of evalStringExpr(node, scope)) {
        patterns.push(normalizeWs(v));
      }
      visit(node.left, scope);
      visit(node.right, scope);
      return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const helper = scope.funcs.get(node.expression.text);
      if (helper && helper.params.length > 0 && node.arguments.length > 0 && !scope.visiting.has(node.expression.text)) {
        const overrides = new Map<string, readonly string[]>();
        let hasConcreteArg = false;
        for (let i = 0; i < helper.params.length; i++) {
          const arg = node.arguments[i];
          if (arg && isStringLike(arg, scope)) {
            overrides.set(helper.params[i], evalStringExpr(arg, scope));
            hasConcreteArg = true;
          } else {
            overrides.set(helper.params[i], [WILDCARD]);
          }
        }
        if (hasConcreteArg) {
          const nextVisiting = new Set(scope.visiting);
          nextVisiting.add(node.expression.text);
          evalHelperBody(helper.body, {
            vars: scope.vars,
            funcs: scope.funcs,
            overrides,
            visiting: nextVisiting,
          });
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };

  visit(sf, { vars: new Map(), funcs: new Map(), visiting: new Set() });
  return { exactLiterals, patterns };
}

function buildSourceCorpus(files: ReadonlyArray<{ name: string; content: string }>): SourceCorpus {
  const exactLiterals = new Set<string>();
  const patternSet = new Set<string>();
  for (const file of files) {
    const extracted = extractPatternsFromSource(file.name, file.content);
    for (const lit of extracted.exactLiterals) exactLiterals.add(lit);
    for (const pat of extracted.patterns) patternSet.add(pat);
  }
  return { exactLiterals, patterns: [...patternSet] };
}

/**
 * Tokenizes a doc quote into static text segments separated by placeholders (`…`, `@…`, `<name>`).
 * Returns `null` if the quote contains no non-empty static text.
 */
function parseDocQuote(raw: string): ParsedQuote | null {
  const normalized = normalizeWs(raw).trim();
  if (!normalized) return null;
  const placeholderRe = /@…|…|<[A-Za-z][A-Za-z0-9_-]*>/g;
  const segments: string[] = [];
  let leadingPlaceholder = false;
  let trailingPlaceholder = false;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(normalized)) !== null) {
    const before = normalized.slice(lastIndex, match.index);
    if (lastIndex === 0 && before.length === 0) {
      leadingPlaceholder = true;
    } else if (before.length > 0) {
      segments.push(before);
    }
    lastIndex = match.index + match[0].length;
  }
  const tail = normalized.slice(lastIndex);
  if (tail.length > 0) {
    segments.push(tail);
  } else if (lastIndex === normalized.length && lastIndex > 0) {
    trailingPlaceholder = true;
  }
  if (segments.length === 0) return null;
  return { segments, leadingPlaceholder, trailingPlaceholder };
}

/**
 * Checks whether a single static doc segment `segment` matches inside a source template `sourceChunks`
 * (split on `WILDCARD`) starting at `(chunkIdx, offset)`. Any concrete text in `segment` consumed by
 * a source `WILDCARD` slot must itself exist verbatim in `exactLiterals`, preventing typos inside
 * interpolated slots (like `Reconnect failed: chat is already conected`) from falsely passing.
 */
function findSegmentMatches(
  segment: string,
  sourceChunks: readonly string[],
  exactLiterals: ReadonlySet<string>,
  minChunk: number,
  minOffset: number,
): Array<{ chunk: number; offset: number }> {
  const results: Array<{ chunk: number; offset: number }> = [];

  // 1. Direct match inside a single static source chunk (zero wildcards crossed).
  for (let c = minChunk; c < sourceChunks.length; c++) {
    const startFrom = c === minChunk ? minOffset : 0;
    const chunk = sourceChunks[c];
    let pos = chunk.indexOf(segment, startFrom);
    while (pos !== -1) {
      results.push({ chunk: c, offset: pos + segment.length });
      pos = chunk.indexOf(segment, pos + 1);
    }
  }

  // 2. Match crossing one or more `WILDCARD` boundaries where every captured dynamic fill is a verified literal.
  if (sourceChunks.length > 1) {
    const matchFrom = (
      segPos: number,
      chunkIdx: number,
      offset: number,
    ): void => {
      if (chunkIdx >= sourceChunks.length) return;
      const chunk = sourceChunks[chunkIdx];
      // Must consume the remainder of `chunk` starting at `offset` (unless this is the final chunk, where a prefix suffices).
      const remainingChunk = chunk.slice(offset);
      const remainingSeg = segment.slice(segPos);
      if (remainingSeg.length === 0) {
        results.push({ chunk: chunkIdx, offset });
        return;
      }
      if (chunkIdx === sourceChunks.length - 1) {
        if (remainingChunk.startsWith(remainingSeg)) {
          results.push({ chunk: chunkIdx, offset: offset + remainingSeg.length });
        }
        return;
      }
      if (!remainingSeg.startsWith(remainingChunk)) return;
      const afterChunkPos = segPos + remainingChunk.length;
      const nextChunk = sourceChunks[chunkIdx + 1];
      if (nextChunk.length === 0) {
        // Trailing wildcard at end of source pattern (e.g. `Reconnect failed: ${reason}`):
        // the rest of `segment` fills `${reason}` and must be a known exact literal.
        const fill = segment.slice(afterChunkPos);
        if (fill.length > 0 && exactLiterals.has(fill)) {
          results.push({ chunk: chunkIdx + 1, offset: 0 });
        }
        return;
      }
      // Find positions of `nextChunk` (or, for the final chunk, any non-empty prefix of `nextChunk`) in `segment`.
      if (chunkIdx + 1 === sourceChunks.length - 1) {
        // The last static chunk may match a suffix of `segment` (when `segment` ends inside the last chunk).
        for (let end = afterChunkPos + 1; end <= segment.length; end++) {
          const fill = segment.slice(afterChunkPos, end);
          if (!exactLiterals.has(fill)) continue;
          const tail = segment.slice(end);
          if (tail.length === 0 || nextChunk.startsWith(tail)) {
            results.push({ chunk: chunkIdx + 1, offset: tail.length });
          }
        }
      } else {
        let nextPos = segment.indexOf(nextChunk, afterChunkPos + 1);
        while (nextPos !== -1) {
          const fill = segment.slice(afterChunkPos, nextPos);
          if (exactLiterals.has(fill)) {
            matchFrom(nextPos, chunkIdx + 1, 0);
          }
          nextPos = segment.indexOf(nextChunk, nextPos + 1);
        }
      }
    };

    for (let c = minChunk; c < sourceChunks.length - 1; c++) {
      const chunk = sourceChunks[c];
      const startFrom = c === minChunk ? minOffset : 0;
      if (chunk.length === 0) {
        // Leading wildcard (e.g. `${adapter.label} (Mux)`): only allow if the next static chunk
        // has meaningful length and the consumed prefix is a verified exact literal.
        const nextChunk = sourceChunks[c + 1];
        if (c === 0 && nextChunk && nextChunk.length >= 3) {
          let nextPos = segment.indexOf(nextChunk, 1);
          while (nextPos !== -1) {
            const fill = segment.slice(0, nextPos);
            if (exactLiterals.has(fill)) {
              matchFrom(nextPos, c + 1, 0);
            }
            nextPos = segment.indexOf(nextChunk, nextPos + 1);
          }
        }
        continue;
      }
      // Align `segment` only at start of chunk or at a word/punctuation boundary, with at least 3 chars of static match.
      for (let off = startFrom; off < chunk.length; off++) {
        if (off > 0 && !/[\s("'`:;—-]/.test(chunk[off - 1])) continue;
        const suffix = chunk.slice(off);
        if (suffix.trim().length < 3) continue;
        if (segment.startsWith(suffix)) {
          matchFrom(0, c, off);
        }
      }
    }
  }

  return results;
}

function matchesSourcePattern(
  parsed: ParsedQuote,
  sourcePattern: string,
  exactLiterals: ReadonlySet<string>,
): boolean {
  const chunks = sourcePattern.split(WILDCARD);
  const search = (segIndex: number, minChunk: number, minOffset: number): boolean => {
    if (segIndex >= parsed.segments.length) return true;
    const hits = findSegmentMatches(parsed.segments[segIndex], chunks, exactLiterals, minChunk, minOffset);
    for (const hit of hits) {
      if (search(segIndex + 1, hit.chunk, hit.offset)) return true;
    }
    return false;
  };
  return search(0, 0, 0);
}

function quoteMatchesCorpus(quote: string, corpus: SourceCorpus): boolean {
  const parsed = parseDocQuote(quote);
  if (!parsed) return false;
  for (const pattern of corpus.patterns) {
    if (matchesSourcePattern(parsed, pattern, corpus.exactLiterals)) return true;
  }
  return false;
}

/**
 * Expands a single table cell's column-1 text into concrete message variants to verify.
 * - If the cell wraps its messages in backticks (e.g. `Reconnect failed`, `Allow or Deny`, `Close pane` tables),
 *   extracts every backtick span (skipping placeholder-only spans like `<machine>`).
 * - Otherwise unescapes markdown (`\<Agent\>` -> `<Agent>`), unwraps placeholder backticks (`` `<machine>` `` -> `<machine>`),
 *   drops trailing editorial tags like `(notice)`, and splits ` / ` alternations into individual checkable variants.
 */
function expandTableCellQuotes(rawCell: string): string[] {
  const trimmed = rawCell.trim();
  if (!trimmed) return [];

  // Check if the cell uses backtick-delimited message spans (not just placeholder tokens like `<machine>`).
  const backtickSpans = [...trimmed.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const nonPlaceholderSpans = backtickSpans.filter((s) => !/^<[A-Za-z][A-Za-z0-9_-]*>$/.test(s));
  if (nonPlaceholderSpans.length > 0) {
    return nonPlaceholderSpans;
  }

  const cleaned = trimmed
    .replace(/\\([<>])/g, "$1")
    .replace(/`(<[A-Za-z][A-Za-z0-9_-]*>)`/g, "$1")
    .replace(/\s*\(notice\)\s*$/i, "")
    .trim();

  if (!cleaned.includes(" / ")) {
    return [cleaned];
  }

  const parts = cleaned.split(" / ").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return parts;

  // Distinguish full independent alternatives (2nd+ part starts with uppercase or `…`)
  // from shared-prefix inline alternations (2nd+ part starts with lowercase, e.g.
  // "Working directory must be an absolute path / does not exist").
  const isStandalone = (part: string): boolean => /^[A-Z…]/.test(part);
  if (parts.slice(1).every(isStandalone)) {
    return parts;
  }

  // Inline shared-prefix (and optional shared-suffix after `…`) alternation:
  // keep first part as a variant, and pair each lowercase continuation with its shared prefix/suffix.
  const first = parts[0];
  const last = parts[parts.length - 1];
  const ellipsisIdx = last.indexOf("…");
  const sharedSuffix = ellipsisIdx !== -1 ? last.slice(ellipsisIdx) : "";
  const variants: string[] = [sharedSuffix ? `${first}${sharedSuffix}` : first];

  // Record shared-prefix candidates cleanly by marking with a special sentinel `PREFIX_JOIN` handled below,
  // or directly return each continuation prefixed by every word-boundary prefix of `first`.
  const firstWords = first.split(" ");
  for (let i = 1; i < parts.length; i++) {
    const part = i === parts.length - 1 ? parts[i] : sharedSuffix ? `${parts[i]}${sharedSuffix}` : parts[i];
    if (isStandalone(part)) {
      variants.push(part);
    } else {
      // Encode as `<shared-prefix-group>` marker via a tab-separated candidate list so at least one
      // word-boundary prefix of `first` combined with `part` must match.
      const candidates: string[] = [];
      for (let w = 1; w < firstWords.length; w++) {
        candidates.push(`${firstWords.slice(0, w).join(" ")} ${part}`);
      }
      variants.push(candidates.join("\t"));
    }
  }
  return variants;
}

/**
 * Classifies whether a backtick span inside prose is a user-facing quoted message rather than a CLI command,
 * flag, env var, file path, or backend ID prefix.
 */
function isProseQuotedMessage(span: string): boolean {
  if (!span.includes(" ")) return false;
  if (/^(?:node|paseo|codex|claude|herdr-core|tmux|rex)\s/i.test(span)) return false;
  if (/^-[a-zA-Z0-9-]/.test(span)) return false;
  if (/^[a-z]+:<[^>]+>/.test(span)) return false;
  return true;
}

function extractTroubleshootingQuotes(markdown: string): DocQuote[] {
  const lines = markdown.split("\n");
  const quotes: DocQuote[] = [];
  let section = "";
  let inFence = false;
  let activeMessageTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    if (line.startsWith("```")) {
      inFence = !inFence;
      activeMessageTable = false;
      continue;
    }
    if (inFence) continue;

    if (line.startsWith("## ")) {
      section = line.slice(3).trim();
      activeMessageTable = false;
      continue;
    }

    if (line.startsWith("> ")) {
      activeMessageTable = false;
      const text = line.slice(2).trim();
      if (text) {
        quotes.push({ line: lineNo, section, kind: "blockquote", text });
      }
      continue;
    }

    if (line.startsWith("|")) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2) {
        if (/^[-:\s]+$/.test(cells[0])) continue;
        if (/^(?:Message|Code \/ Notice|Status)$/i.test(cells[0])) {
          activeMessageTable = true;
          continue;
        }
        if (/^Backend$/i.test(cells[0])) {
          activeMessageTable = false;
          continue;
        }
        if (activeMessageTable) {
          for (const variant of expandTableCellQuotes(cells[0])) {
            quotes.push({ line: lineNo, section, kind: "table", text: variant });
          }
        }
      }
      continue;
    }

    activeMessageTable = false;

    // Extract multi-word backtick-quoted messages from prose paragraphs.
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const span = match[1];
      if (!isProseQuotedMessage(span)) continue;
      // Split composite multi-backend error examples like `herdr-core: …; Rex: …; tmux: …`.
      if (span.includes("; ") && /^(?:herdr-core|Rex|tmux):/.test(span)) {
        for (const piece of span.split("; ")) {
          quotes.push({ line: lineNo, section, kind: "prose", text: piece.trim() });
        }
      } else {
        quotes.push({ line: lineNo, section, kind: "prose", text: span });
      }
    }

    // Extract bold error prefix quotes in prose (e.g. `**Couldn't open a chat: …**`).
    for (const match of line.matchAll(/\*\*([^*]+: …)\*\*/g)) {
      quotes.push({ line: lineNo, section, kind: "prose", text: match[1] });
    }
  }

  return quotes;
}

function githubAnchor(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

describe("docs/TROUBLESHOOTING.md copy alignment", () => {
  const sourceFiles = shippedSourceFiles().map((file) => ({
    name: relative(PLUGIN_ROOT, file).split("\\").join("/"),
    content: readFileSync(file, "utf8"),
  }));
  const corpus = buildSourceCorpus(sourceFiles);
  const markdown = readFileSync(TROUBLESHOOTING_PATH, "utf8");

  it("self-test: matcher verifies static text, rejects typos inside template slots, and catches historic drifts", () => {
    const miniCorpus = buildSourceCorpus([
      {
        name: "sample.ts",
        content: `
          const EXIT_TIMEOUT_MS = 5_000;
          function formatReason(k: string) {
            if (k === "a") return "chat is already connected";
            return "backend unavailable";
          }
          function show(reason: string, machine: string, label: string) {
            const a = \`Reconnect failed: \${reason}\`;
            const b = \`No online Paseo host matched \${machine}. Map it to a connected host.\`;
            const c = \`\${label} didn't exit within \${EXIT_TIMEOUT_MS / 1000} s; nothing was started.\`;
            return [a, b, c];
          }
        `,
      },
    ]);

    expect(quoteMatchesCorpus("Reconnect failed: chat is already connected", miniCorpus)).toBe(true);
    expect(quoteMatchesCorpus("Reconnect failed: chat is already conected", miniCorpus)).toBe(false);
    expect(quoteMatchesCorpus("No online Paseo host matched <machine>. …", miniCorpus)).toBe(true);
    expect(quoteMatchesCorpus("No online Paseo host named <machine> matched. …", miniCorpus)).toBe(false);
    expect(quoteMatchesCorpus("… didn't exit within 5 s; nothing was started", miniCorpus)).toBe(true);
    expect(quoteMatchesCorpus("… didn't exit within 10 s; nothing was started", miniCorpus)).toBe(false);

    // Every real drift fixed in docs/TROUBLESHOOTING.md must fail against the live source corpus.
    expect(quoteMatchesCorpus("Pi isn't set up yet: no Pi profile at …", corpus)).toBe(false);
    expect(quoteMatchesCorpus("No online Paseo host named <machine> matched. …", corpus)).toBe(false);
    expect(quoteMatchesCorpus("Multiple Paseo hosts match <machine>, so Mux won't guess …", corpus)).toBe(false);
    expect(quoteMatchesCorpus("Paseo host <label> is online, but paseo-mux is not installed on it yet. …", corpus)).toBe(false);
    expect(
      quoteMatchesCorpus(
        "Install the Pi input companion (Install companion on the Mux screen or Install in Settings → Plugins → Mux → Pi input companion)",
        corpus,
      ),
    ).toBe(false);
  });

  it("every quoted message, notice, status, and error code in docs/TROUBLESHOOTING.md exists in plugin sources", () => {
    const quotes = extractTroubleshootingQuotes(markdown);
    expect(quotes.length, "parser should extract all troubleshooting messages").toBeGreaterThanOrEqual(80);

    const drifted: string[] = [];
    for (const quote of quotes) {
      const alternatives = quote.text.includes("\t") ? quote.text.split("\t") : [quote.text];
      const matched = alternatives.some((candidate) => quoteMatchesCorpus(candidate, corpus));
      if (!matched) {
        const display = quote.text.includes("\t") ? alternatives[0] : quote.text;
        drifted.push(`docs/TROUBLESHOOTING.md:${quote.line} [${quote.section}] (${quote.kind}): ${JSON.stringify(display)}`);
      }
    }

    expect(
      drifted,
      `Found drifted copy in docs/TROUBLESHOOTING.md that no longer matches plugin source:\n${drifted.join("\n")}`,
    ).toEqual([]);
  });

  it("Settings breadcrumbs in docs/TROUBLESHOOTING.md use the plugin display name and live Settings section labels", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as { name: string };
    const breadcrumbs = [...markdown.matchAll(/\*\*(Settings → Plugins → [^*]+)\*\*/g)].map((m) => m[1]);
    expect(breadcrumbs.length).toBeGreaterThan(0);

    for (const crumb of breadcrumbs) {
      const parts = crumb.split(" → ").map((p) => p.trim());
      expect(parts[2], `Breadcrumb "${crumb}" should name plugin "${manifest.name}"`).toBe(manifest.name);
      for (const leaf of parts.slice(3)) {
        expect(
          corpus.exactLiterals.has(leaf),
          `Settings label "${leaf}" in breadcrumb "${crumb}" not found in plugin sources`,
        ).toBe(true);
      }
    }
  });

  it("documented UI pills, badges, and action button labels exist in both docs/TROUBLESHOOTING.md and plugin sources", () => {
    const uiLabels = [
      "Backend mode",
      "Not installed",
      "Not running",
      "Failed",
      "No backend reachable",
      "Reconnect",
      "Sync status",
      "Close panel",
      "Queued (…)",
      "Settings → Send behavior",
      "Allow once",
      "Trust folder",
      "Deny",
      "Couldn't check",
      "+ New",
      "degraded (fallback)",
      "Reload",
      "Restart to enable companion",
      "Restart to enable input",
      "Pi (Mux)",
      "Enable input",
      "Install",
      "Update",
      "Update companion",
      "Install hooks",
      "Remove hooks",
      "Replace",
      "Replace file",
      "Close pane",
      "Close anyway",
      "Import it instead",
      "Open in terminal",
      "Map host",
      "Map to Paseo host",
      "Change Paseo host",
      "Remove alias",
      "Copy diagnostics",
    ];
    for (const label of uiLabels) {
      expect(
        markdown.includes(`**${label}**`) || markdown.includes(`**\`${label}\`**`),
        `Expected docs/TROUBLESHOOTING.md to reference UI label "${label}"`,
      ).toBe(true);
      expect(
        quoteMatchesCorpus(label, corpus),
        `UI label "${label}" referenced in docs/TROUBLESHOOTING.md was not found in plugin sources`,
      ).toBe(true);
    }

    // "Install companion" is only an accessibilityLabel (never a visible button label).
    expect(markdown).not.toContain("**Install companion**");
    expect(markdown).not.toContain("Install companion on the Mux screen");
  });

  it("all internal #anchor links in docs/TROUBLESHOOTING.md resolve to an existing heading", () => {
    const anchors = new Set(
      markdown
        .split("\n")
        .filter((line) => /^#{2,6}\s+/.test(line))
        .map((line) => githubAnchor(line.replace(/^#{2,6}\s+/, ""))),
    );
    const broken: string[] = [];
    for (const match of markdown.matchAll(/\]\(#([^)]+)\)/g)) {
      if (!anchors.has(match[1])) broken.push(`#${match[1]}`);
    }
    expect(broken).toEqual([]);
  });
});
