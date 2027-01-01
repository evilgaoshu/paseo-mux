import { constants as fsConstants } from "node:fs";
import { lstat, open, opendir, readdir } from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";
import type { HarnessCommand } from "../types.js";

const DEFAULT_MAX_READ_BYTES = 16 * 1024;
const DEFAULT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DEFAULT_ARGUMENT_HINT_KEYS: readonly string[] = ["argument-hint", "argumenthint"];

export interface FrontmatterOptions {
  /**
   * How opening and closing `---` fences are matched:
   * - `"strict-line"`: regex `/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/` (exact `---` lines, non-empty).
   * - `"line-trimmed"`: splits lines; accepts `line.trim() === "---"` for both fences (supports empty `---\n---`).
   * - `"prefix-scan"`: normalizes CRLF to LF, requires leading `"---\n"`, closes at first `"\n---"` (skips rest of closing line).
   * Default: `"strict-line"`.
   */
  fenceMode?: "strict-line" | "line-trimmed" | "prefix-scan";
  /** Trim each frontmatter line before matching `key: value`. Default: `false`. */
  trimLines?: boolean;
  /** YAML block scalar handling (`>`, `>-`, `|`, `|-`). Default: `"none"`. */
  blockScalars?: "none" | "stop-on-blank" | "allow-blank";
  /** Require length >= 2 before stripping matching outer quotes. Default: `true`. */
  strictQuotes?: boolean;
  /** Let an empty scalar clear a previous value for the same key. Default: `false`. */
  emptyOverwrites?: boolean;
  /** Lowercase keys accepted for `argumentHint`. Default: `["argument-hint", "argumenthint"]`. */
  argumentHintKeys?: readonly string[];
  /** `"last-line"` vs `"key-priority"` across `argumentHintKeys`. Default: `"last-line"`. */
  argumentHintPrecedence?: "last-line" | "key-priority";
  /** Parse `disable-slash-command` (`"true"` | `"yes"`, case-insensitive). Default: `false`. */
  readDisableSlashCommand?: boolean;
  /** Report `user-invocable: false` (or `no`); such an entry is still returned, marked. Default: `false`. */
  readUserInvocable?: boolean;
}

export interface ParsedMarkdownFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
  /** Boolean when `readDisableSlashCommand` is true and frontmatter matched; `undefined` otherwise. */
  disableSlashCommand?: boolean;
  /** `false` when `readUserInvocable` is true and the frontmatter forbids the user to run it; absent otherwise. */
  userInvocable?: false;
  /** Markdown body text after the closing fence, or the full input if no frontmatter matched. */
  body: string;
  /** 0-based line index of the first body line (`0` when no frontmatter matched). */
  bodyStartLine: number;
}

export interface BodyDescriptionOptions {
  /** `"strip"` removes leading `#+\s*` from heading lines; `"skip"` ignores lines starting with `#`. */
  headings: "strip" | "skip";
  /** Ignore lines equal to `"---"`. Default: `true`. */
  skipHorizontalRule?: boolean;
  /** Ignore lines starting with triple backticks. Default: `false`. */
  skipCodeFence?: boolean;
}

export interface TextTruncationOptions {
  maxChars: number;
  /** Suffix appended on truncation (counts toward `maxChars`). Default: `""`. */
  ellipsis?: string;
  /** Collapse internal whitespace runs to a single space and trim before measuring. Default: `false`. */
  collapseWhitespace?: boolean;
  /** Trim trailing whitespace from the sliced prefix before appending `ellipsis`. Default: `false`. */
  trimBeforeEllipsis?: boolean;
}

export interface MarkdownReadOptions {
  /** Maximum bytes (or UTF-16 chars when `maxFileBytes` is set) read from the start of each file. Default: `16_384`. */
  maxReadBytes?: number;
  /**
   * When set, reject files whose size exceeds `maxFileBytes` completely; otherwise read up to `maxFileBytes` bytes
   * from the file handle, decode UTF-8, and slice to `maxReadBytes` UTF-16 code units.
   */
  maxFileBytes?: number;
}

/** A discovered entry; `userInvocable: false` only with `FrontmatterOptions.readUserInvocable`. */
export type DiscoveredCommand = HarnessCommand & { userInvocable?: false };

export interface MarkdownCommandRoot {
  dir: string;
  layout: "recursive-md" | "flat-md" | "skills";
  kind: "command" | "skill";
  maxDepth?: number;
  maxEntries?: number;
  /**
   * How the per-root or shared entry budget is consumed:
   * - `"matched-file"`: counts each `.md` file and each readable `SKILL.md`.
   * - `"skill-dir"`: counts each `.md` file and each candidate skill subdirectory before reading `SKILL.md`.
   * - `"raw-entries"`: counts every raw directory entry before filtering.
   * Default: `"matched-file"`.
   */
  limitAccounting?: "matched-file" | "skill-dir" | "raw-entries";
  fallbackDescription: (ctx: { name: string; fileName: string; entryName: string }) => string;
  /**
   * Precedence policy when merging this root into the result map:
   * - `"keep-existing"`: first-wins.
   * - `"overwrite-all"`: last-wins (including built-ins).
   * - `"overwrite-skills"`: overwrites earlier entries of kind `"skill"` only, never built-ins or commands.
   * Default: `"keep-existing"`.
   */
  merge?: "keep-existing" | "overwrite-all" | "overwrite-skills";
  /** Put before every name from this root, as part of it: dedup and `namePattern` see the whole name. */
  namePrefix?: string;
  /** Name every entry after its file, as the agent does, even when its frontmatter has a `name`. */
  ignoreFrontmatterName?: boolean;
}

export interface DiscoverMarkdownCommandsOptions {
  builtins: readonly HarnessCommand[];
  roots: readonly MarkdownCommandRoot[];
  parallel?: boolean;
  /** Shared entry budget across all roots (forces sequential scanning when set). */
  sharedMaxFiles?: number;
  sortEntries?: boolean;
  skipDotEntries?: boolean;
  /** `true` uses `extname(name).toLowerCase() === ".md"`; `false` uses `name.endsWith(".md")`. Default: `true`. */
  caseInsensitiveExtension?: boolean;
  namePattern?: RegExp;
  invalidFrontmatterName?: "drop" | "fallback";
  dedupCase?: "insensitive" | "sensitive";
  frontmatter?: FrontmatterOptions;
  bodyFallback?: BodyDescriptionOptions;
  descriptionFormat?: TextTruncationOptions & { scope?: "all" | "parsed" | "body-only" };
  argumentHintFormat?: TextTruncationOptions;
  read?: MarkdownReadOptions;
}

function unquoteYaml(raw: string, strictQuotes: boolean): string {
  const trimmed = raw.trim();
  const minLen = strictQuotes ? 2 : 1;
  if (
    trimmed.length >= minLen &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** Parse dependency-free YAML frontmatter from a markdown command or skill file. */
export function parseMarkdownFrontmatter(
  content: string,
  options: FrontmatterOptions = {},
): ParsedMarkdownFrontmatter {
  const fenceMode = options.fenceMode ?? "strict-line";
  const trimLines = options.trimLines ?? false;
  const blockScalars = options.blockScalars ?? "none";
  const strictQuotes = options.strictQuotes ?? true;
  const emptyOverwrites = options.emptyOverwrites ?? false;
  const argumentHintKeys = options.argumentHintKeys ?? DEFAULT_ARGUMENT_HINT_KEYS;
  const argumentHintPrecedence = options.argumentHintPrecedence ?? "last-line";
  const readDisableSlashCommand = options.readDisableSlashCommand ?? false;

  let fmLines: string[] | null = null;
  let body = content;
  let bodyStartLine = 0;

  if (fenceMode === "line-trimmed") {
    const lines = content.split(/\r?\n/);
    if (lines[0]?.trim() === "---") {
      let endIndex = -1;
      for (let i = 1; i < lines.length; i++) {
        if (lines[i]!.trim() === "---") {
          endIndex = i;
          break;
        }
      }
      if (endIndex !== -1) {
        fmLines = lines.slice(1, endIndex);
        bodyStartLine = endIndex + 1;
        body = lines.slice(bodyStartLine).join("\n");
      }
    }
  } else if (fenceMode === "prefix-scan") {
    const normalized = content.replace(/\r\n/g, "\n");
    body = normalized;
    if (normalized.startsWith("---\n")) {
      const endIdx = normalized.indexOf("\n---", 4);
      if (endIdx !== -1) {
        const fm = normalized.slice(4, endIdx);
        fmLines = fm.split("\n");
        const afterFence = normalized.indexOf("\n", endIdx + 4);
        body = afterFence === -1 ? "" : normalized.slice(afterFence + 1);
        bodyStartLine = fmLines.length + 2;
      }
    }
  } else {
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
    if (fmMatch) {
      fmLines = fmMatch[1]!.split(/\r?\n/);
      body = content.slice(fmMatch[0].length);
      bodyStartLine = fmLines.length + 2;
    }
  }

  if (!fmLines) {
    return { body, bodyStartLine: 0 };
  }

  const fields = new Map<string, string>();
  let lastArgumentHint: string | undefined;

  for (let i = 0; i < fmLines.length; ) {
    const candidate = trimLines ? fmLines[i]!.trim() : fmLines[i]!;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(candidate);
    if (!match) {
      i++;
      continue;
    }
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trim();

    let val: string;
    if (
      blockScalars !== "none" &&
      (rest === ">" || rest === ">-" || rest === "|" || rest === "|-")
    ) {
      const block: string[] = [];
      i++;
      while (i < fmLines.length) {
        const nextLine = fmLines[i]!;
        if (blockScalars === "allow-blank" && nextLine.trim() === "") {
          block.push("");
          i++;
          continue;
        }
        if (!/^[ \t]+/.test(nextLine)) break;
        block.push(nextLine.trim());
        i++;
      }
      val = block.join(" ").trim();
    } else {
      val = unquoteYaml(rest, strictQuotes);
      i++;
    }

    if (!val && !emptyOverwrites) continue;
    fields.set(key, val);
    if (argumentHintPrecedence === "last-line" && argumentHintKeys.includes(key)) {
      lastArgumentHint = val || undefined;
    }
  }

  const name = fields.get("name") || undefined;
  const description = fields.get("description") || undefined;
  let argumentHint: string | undefined;
  if (argumentHintPrecedence === "key-priority") {
    for (const key of argumentHintKeys) {
      const found = fields.get(key);
      if (found) {
        argumentHint = found;
        break;
      }
    }
  } else {
    argumentHint = lastArgumentHint;
  }

  let disableSlashCommand: boolean | undefined;
  if (readDisableSlashCommand) {
    const disableRaw = fields.get("disable-slash-command")?.toLowerCase();
    disableSlashCommand = disableRaw === "true" || disableRaw === "yes";
  }

  const userInvocable = options.readUserInvocable
    && ["false", "no"].includes(fields.get("user-invocable")?.toLowerCase() ?? "") ? false : undefined;

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(readDisableSlashCommand ? { disableSlashCommand } : {}),
    ...(userInvocable === false ? { userInvocable } : {}),
    body,
    bodyStartLine,
  };
}

/** Extract the first descriptive line from a markdown body according to the adapter's rules. */
export function extractBodyDescription(
  body: string,
  options: BodyDescriptionOptions,
): string | undefined {
  const skipHr = options.skipHorizontalRule ?? true;
  const skipCodeFence = options.skipCodeFence ?? false;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (skipHr && trimmed === "---") continue;
    if (skipCodeFence && trimmed.startsWith("```")) continue;
    if (options.headings === "skip") {
      if (trimmed.startsWith("#")) continue;
      return trimmed;
    }
    const cleaned = trimmed.replace(/^#+\s*/, "").trim();
    if (cleaned) return cleaned;
  }
  return undefined;
}

/** Normalize and truncate command description or argument hint text. */
export function formatCommandText(text: string, options: TextTruncationOptions): string {
  const normalized = options.collapseWhitespace ? text.replace(/\s+/g, " ").trim() : text;
  if (normalized.length <= options.maxChars) return normalized;
  const ellipsis = options.ellipsis ?? "";
  const cutLen = Math.max(0, options.maxChars - ellipsis.length);
  const prefix = options.trimBeforeEllipsis
    ? normalized.slice(0, cutLen).trimEnd()
    : normalized.slice(0, cutLen);
  return `${prefix}${ellipsis}`;
}

/** Trim, strip leading slashes, and validate a command name against `pattern`. */
export function normalizeCommandName(
  raw: string | undefined,
  pattern: RegExp = DEFAULT_NAME_PATTERN,
): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^\/+/, "");
  return pattern.test(cleaned) ? cleaned : null;
}

/**
 * Bounded, symlink-safe and non-regular-file-safe head reader.
 * Checks `lstat` before opening (so FIFOs/sockets never block `open`), opens with `O_NOFOLLOW`,
 * and re-verifies `fstat.isFile()` on the opened handle before reading.
 */
export async function readMarkdownHead(
  filePath: string,
  options: MarkdownReadOptions = {},
): Promise<string | null> {
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxFileBytes = options.maxFileBytes;
  let handle;
  try {
    const st = await lstat(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (maxFileBytes !== undefined && st.size > maxFileBytes) return null;

    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, flags);
    const fstat = await handle.stat();
    if (!fstat.isFile()) return null;
    if (maxFileBytes !== undefined && fstat.size > maxFileBytes) return null;

    const targetBytes =
      maxFileBytes !== undefined
        ? Math.min(fstat.size, maxFileBytes)
        : Math.min(fstat.size, maxReadBytes);
    if (targetBytes <= 0) return "";

    const buf = Buffer.alloc(targetBytes);
    let offset = 0;
    while (offset < targetBytes) {
      const { bytesRead } = await handle.read(buf, offset, targetBytes - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const decoded = buf.subarray(0, offset).toString("utf8");
    if (maxFileBytes !== undefined && decoded.length > maxReadBytes) {
      return decoded.slice(0, maxReadBytes);
    }
    return decoded;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function matchesMarkdownExt(name: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? extname(name).toLowerCase() === ".md" : name.endsWith(".md");
}

function buildCommandEntry(
  content: string,
  fallbackName: string,
  fileName: string,
  entryName: string,
  root: MarkdownCommandRoot,
  options: DiscoverMarkdownCommandsOptions,
): DiscoveredCommand | null {
  const fm = parseMarkdownFrontmatter(content, options.frontmatter);
  if (options.frontmatter?.readDisableSlashCommand && fm.disableSlashCommand) {
    return null;
  }

  const pattern = options.namePattern ?? DEFAULT_NAME_PATTERN;
  const invalidPolicy = options.invalidFrontmatterName ?? "drop";
  const ownName = root.ignoreFrontmatterName ? undefined : fm.name;
  const name =
    invalidPolicy === "fallback"
      ? (normalizeCommandName(ownName, pattern) ?? normalizeCommandName(fallbackName, pattern))
      : normalizeCommandName(ownName ?? fallbackName, pattern);
  const listedName = name && root.namePrefix ? normalizeCommandName(root.namePrefix + name, pattern) : name;
  if (!name || !listedName) return null;

  const rawFmDesc = fm.description;
  const rawBodyDesc =
    !rawFmDesc && options.bodyFallback
      ? extractBodyDescription(fm.body, options.bodyFallback)
      : undefined;

  let description: string;
  const descFmt = options.descriptionFormat;
  if (!descFmt) {
    description = rawFmDesc || rawBodyDesc || root.fallbackDescription({ name, fileName, entryName });
  } else {
    const scope = descFmt.scope ?? "all";
    if (scope === "body-only") {
      const parsed = rawFmDesc || (rawBodyDesc ? formatCommandText(rawBodyDesc, descFmt) : undefined);
      description = parsed || root.fallbackDescription({ name, fileName, entryName });
    } else if (scope === "parsed") {
      const parsed = rawFmDesc || rawBodyDesc;
      const formatted = parsed ? formatCommandText(parsed, descFmt) : undefined;
      description = formatted || root.fallbackDescription({ name, fileName, entryName });
    } else {
      const raw = rawFmDesc || rawBodyDesc || root.fallbackDescription({ name, fileName, entryName });
      description = formatCommandText(raw, descFmt);
    }
  }

  const argumentHint = fm.argumentHint
    ? options.argumentHintFormat
      ? formatCommandText(fm.argumentHint, options.argumentHintFormat)
      : fm.argumentHint
    : undefined;

  return {
    name: listedName,
    description,
    ...(argumentHint ? { argumentHint } : {}),
    kind: root.kind,
    effect: "turn",
    ...(fm.userInvocable === false ? { userInvocable: false } : {}),
  };
}

interface DirItem {
  name: string;
  isDir: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

async function listSortedItems(dir: string, skipDotEntries: boolean): Promise<DirItem[] | null> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return null;
  }
  const items: DirItem[] = [];
  for (const name of names) {
    if (skipDotEntries && (!name || name.startsWith("."))) continue;
    let st;
    try {
      st = await lstat(join(dir, name));
    } catch {
      continue;
    }
    items.push({
      name,
      isDir: st.isDirectory(),
      isFile: st.isFile(),
      isSymlink: st.isSymbolicLink(),
    });
  }
  return items;
}

async function scanRoot(
  root: MarkdownCommandRoot,
  budget: { remaining: number },
  options: DiscoverMarkdownCommandsOptions,
): Promise<DiscoveredCommand[]> {
  const out: DiscoveredCommand[] = [];
  const sortEntries = options.sortEntries ?? false;
  const skipDotEntries = options.skipDotEntries ?? false;
  const caseInsensitiveExt = options.caseInsensitiveExtension ?? true;
  const accounting = root.limitAccounting ?? "matched-file";
  const maxDepth = root.layout === "recursive-md" ? (root.maxDepth ?? 0) : 0;

  const processItem = async (
    currentDir: string,
    depth: number,
    item: DirItem,
    walk: (dir: string, nextDepth: number) => Promise<void>,
  ): Promise<boolean> => {
    if (budget.remaining <= 0) return false;
    if (accounting === "raw-entries") {
      budget.remaining--;
    }
    if (skipDotEntries && (!item.name || item.name.startsWith("."))) return true;
    if (item.isSymlink) return true;

    const fullPath = join(currentDir, item.name);

    if (root.layout === "skills") {
      if (!item.isDir) return true;
      if (!(await isRealDirectory(fullPath))) return true;
      if (accounting === "skill-dir") {
        budget.remaining--;
      }
      const skillFile = join(fullPath, "SKILL.md");
      const content = await readMarkdownHead(skillFile, options.read);
      if (content === null) return true;
      if (accounting === "matched-file") {
        budget.remaining--;
      }
      const cmd = buildCommandEntry(content, basename(fullPath), "SKILL.md", item.name, root, options);
      if (cmd) out.push(cmd);
      return true;
    }

    if (root.layout === "recursive-md" && item.isDir) {
      await walk(fullPath, depth + 1);
      return true;
    }

    if (!item.isFile || !matchesMarkdownExt(item.name, caseInsensitiveExt)) return true;
    if (accounting !== "raw-entries") {
      budget.remaining--;
    }
    const content = await readMarkdownHead(fullPath, options.read);
    if (content === null) return true;

    const fallbackName =
      root.layout === "flat-md"
        ? item.name.replace(/\.md$/i, "")
        : relative(root.dir, fullPath)
            .replace(/\.md$/i, "")
            .replace(/\\/g, "/")
            .split("/")
            .filter(Boolean)
            .join(":");

    const cmd = buildCommandEntry(content, fallbackName, basename(fullPath), item.name, root, options);
    if (cmd) out.push(cmd);
    return true;
  };

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || budget.remaining <= 0) return;
    if (!(await isRealDirectory(currentDir))) return;

    if (sortEntries) {
      const items = await listSortedItems(currentDir, skipDotEntries);
      if (!items) return;
      for (const item of items) {
        const keepGoing = await processItem(currentDir, depth, item, walk);
        if (!keepGoing) break;
      }
      return;
    }

    let dir;
    try {
      dir = await opendir(currentDir);
    } catch {
      return;
    }
    try {
      for await (const entry of dir) {
        const keepGoing = await processItem(
          currentDir,
          depth,
          {
            name: entry.name,
            isDir: entry.isDirectory(),
            isFile: entry.isFile(),
            isSymlink: entry.isSymbolicLink(),
          },
          walk,
        );
        if (!keepGoing) break;
      }
    } catch {
      // Non-fatal directory iteration failure.
    }
  };

  await walk(root.dir, 0);
  return out;
}

/** Discover built-in and local markdown slash commands/skills across configured roots. */
export async function discoverMarkdownCommands(
  options: DiscoverMarkdownCommandsOptions,
): Promise<DiscoveredCommand[]> {
  const useParallel = options.parallel === true && options.sharedMaxFiles === undefined;
  let rootResults: DiscoveredCommand[][];

  if (useParallel) {
    rootResults = await Promise.all(
      options.roots.map((root) =>
        scanRoot(root, { remaining: root.maxEntries ?? Number.POSITIVE_INFINITY }, options),
      ),
    );
  } else {
    const sharedBudget =
      options.sharedMaxFiles !== undefined ? { remaining: options.sharedMaxFiles } : null;
    rootResults = [];
    for (const root of options.roots) {
      const budget = sharedBudget ?? { remaining: root.maxEntries ?? Number.POSITIVE_INFINITY };
      rootResults.push(await scanRoot(root, budget, options));
    }
  }

  const dedupCase = options.dedupCase ?? "insensitive";
  const keyOf = (name: string) => (dedupCase === "sensitive" ? name : name.toLowerCase());

  const byKey = new Map<string, DiscoveredCommand>();
  for (const cmd of options.builtins) {
    const key = keyOf(cmd.name);
    if (!byKey.has(key)) byKey.set(key, cmd);
  }

  for (let i = 0; i < options.roots.length; i++) {
    const merge = options.roots[i]!.merge ?? "keep-existing";
    for (const cmd of rootResults[i]!) {
      const key = keyOf(cmd.name);
      if (merge === "keep-existing" && byKey.has(key)) continue;
      if (merge === "overwrite-skills" && byKey.has(key) && byKey.get(key)!.kind !== "skill") continue;
      byKey.set(key, cmd);
    }
  }

  return [...byKey.values()];
}
