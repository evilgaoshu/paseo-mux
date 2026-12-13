import { constants } from "node:fs";
import { lstat, open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import type { AgentStatus } from "./backend/protocol.js";
import type { TranscriptLineFolder, TranscriptRead, TranscriptSummary } from "./harness/types.js";

export type { TranscriptLineFolder, TranscriptRead, TranscriptSummary };

/**
 * Facts the overview shows per agent beyond what the backend reports: a cached summary of the session file, the newest-activity
 * pick, the prompt-cache estimate, and "when did the state change" stamps taken by a poll loop. Nothing here invents a
 * time: a fact it can't find is null.
 */

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
};

const STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MIN_PLAUSIBLE_MS = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;

/**
 * A transcript timestamp, or null. Transcript text is untrusted (a pane chooses which file the plugin reads), so only a
 * strict ISO-8601 time of at most 40 characters between 2000 and tomorrow is accepted, and it is re-emitted in canonical form.
 */
export function cleanIso(value: unknown, nowMs: number = Date.now()): string | null {
  if (typeof value !== "string" || value.length > 40 || !STRICT_ISO.test(value)) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed) || parsed < MIN_PLAUSIBLE_MS || parsed > nowMs + DAY_MS) return null;
  return new Date(parsed).toISOString();
}

/** A model id: at most 200 characters from a conservative set, else null. */
export function cleanModel(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && /^[A-Za-z0-9._:/@+-]+$/.test(value) ? value : null;
}

/** The later of two ISO times; either may be missing. Unparseable text counts as missing. */
export function laterIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const x = ms(a);
  const y = ms(b);
  if (x === null) return y === null ? null : (b ?? null);
  if (y === null) return a ?? null;
  return y > x ? (b ?? null) : (a ?? null);
}

/** Maximum characters for single-line overview summary fields (`pendingDecision.summary` and `lastReply.text`). */
export const OVERVIEW_SUMMARY_MAX_CHARS = 160;

const ANSI_OSC_RE = /\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const ANSI_DCS_RE = /\x1b[PX^_][^\x1b\x9c]*(?:\x1b\\|\x9c)/g;
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC2_RE = /\x1b[@-Z\\-_]/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const BOX_BORDER_LINE_RE = /^[─━═\-┌┐└┘├┤┬┴┼╭╮╰╯│┃|+=\s]+$/;

function sliceSurrogateSafe(text: string, limit: number): string {
  if (limit <= 0) return "";
  let end = Math.min(limit, text.length);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function stripAnsiEscapes(text: string): string {
  return text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_DCS_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC2_RE, "");
}

function normalizeSummaryWhitespace(text: string): string {
  return stripAnsiEscapes(text)
    .replace(/[\r\n\t]/g, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitise untrusted text for a single-line overview summary: strips ANSI escapes and C0/C1 control characters,
 * collapses whitespace, returns `null` when empty, and caps to `maxChars` with a trailing ellipsis.
 */
export function cleanSummaryText(value: unknown, maxChars = OVERVIEW_SUMMARY_MAX_CHARS): string | null {
  if (typeof value !== "string") return null;
  const cleaned = normalizeSummaryWhitespace(value);
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return sliceSurrogateSafe(cleaned, maxChars) || null;
  return `${sliceSurrogateSafe(cleaned, maxChars - 1).trimEnd()}…`;
}

/**
 * Extract the first meaningful non-empty, non-box-border line from untrusted multiline text,
 * sanitised and capped to `maxChars`.
 */
export function firstMeaningfulLine(value: unknown, maxChars = OVERVIEW_SUMMARY_MAX_CHARS): string | null {
  if (typeof value !== "string") return null;
  for (const rawLine of stripAnsiEscapes(value).split(/\r?\n/)) {
    const normalized = normalizeSummaryWhitespace(rawLine);
    if (!normalized || BOX_BORDER_LINE_RE.test(normalized)) continue;
    return cleanSummaryText(normalized, maxChars);
  }
  return null;
}

export const EMPTY_SUMMARY: TranscriptSummary = {
  sessionStartedAt: null,
  lastAssistantAt: null,
  lastUserAt: null,
  model: null,
  lastAssistantExcerpt: null,
  lastAssistantExcerptAt: null,
};

/** The last API request: the newest of the last assistant message and the last user or tool-result message. */
export function lastRequestAt(summary: TranscriptSummary): string | null {
  return laterIso(summary.lastAssistantAt, summary.lastUserAt);
}

function extractAssistantContentExcerpt(content: unknown): string | null {
  if (typeof content === "string") return cleanSummaryText(content);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    const part = block as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string") {
      const cleaned = normalizeSummaryWhitespace(part.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.length > 0 ? cleanSummaryText(parts.join(" ")) : null;
}

/**
 * Fold JSONL lines into a summary. Pure; a line that isn't JSON (a half-written one) is skipped. Message times come from
 * the entry's own `timestamp`, never from the file's mtime, which also moves on title and model_change writes.
 */
export function foldTranscriptLines(previous: TranscriptSummary, lines: Iterable<string>): TranscriptSummary {
  const next = { ...previous };
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const at = cleanIso(entry.timestamp);
    if (entry.type === "session") {
      if (at && !next.sessionStartedAt) next.sessionStartedAt = at;
    } else if (entry.type === "model_change") {
      const recorded = typeof entry.provider === "string" && typeof entry.modelId === "string"
        ? cleanModel(`${entry.provider}/${entry.modelId}`) : null;
      if (recorded) next.model = recorded;
    } else if (entry.type === "message") {
      const message = typeof entry.message === "object" && entry.message !== null ? (entry.message as Record<string, unknown>) : {};
      if (message.role === "assistant") {
        next.lastAssistantAt = laterIso(next.lastAssistantAt, at);
        const recorded = typeof message.provider === "string" && typeof message.model === "string" ? cleanModel(`${message.provider}/${message.model}`) : null;
        if (recorded) next.model = recorded;
        if (message.stopReason !== "error") {
          const excerpt = extractAssistantContentExcerpt(message.content);
          if (excerpt) {
            next.lastAssistantExcerpt = excerpt;
            next.lastAssistantExcerptAt = at;
          }
        }
      } else if (message.role === "user" || message.role === "toolResult") {
        next.lastUserAt = laterIso(next.lastUserAt, at);
      }
    }
  }
  return next;
}

interface CacheEntry {
  size: number;
  mtimeMs: number;
  /** The inode the summary was read from: a replaced file starts over. */
  ino: number;
  /** Bytes already folded in: everything up to and including the last newline read. */
  offset: number;
  /** The line folder used to compute `summary`; a different folder re-reads cleanly. */
  fold: TranscriptLineFolder;
  summary: TranscriptSummary;
}

/** Past this size the first read takes the file's head (header and first model) and its tail, not the whole file. */
export const FULL_READ_LIMIT = 4 * 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** No single read allocates more than this: growth beyond it is folded from the tail window only. */
export const MAX_READ_BYTES = FULL_READ_LIMIT;
/** After a failed read, leave the file alone this long (an unchanged file stays left alone until it changes). */
const FAIL_BACKOFF_MS = 30_000;
const MAX_CONCURRENT_READS = 2;
/** Distinct session paths that may be reading or queued at once; beyond it a new path simply has no facts this poll. */
const MAX_PENDING_READS = 32;

/** Reads `[start, end)` through an already-open handle: the caller fstat'ed that handle, so there is no second open by name. */
async function readRange(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const length = Math.max(0, Math.min(end - start, MAX_READ_BYTES));
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead);
}

/**
 * The complete lines of `data` and how many bytes they (with their newlines) cover; a trailing partial line is left out.
 * Positions are counted in the bytes that were read, never in the decoded text: invalid UTF-8 decodes to U+FFFD, which
 * re-encodes longer, so measuring the string would move the stored read position.
 */
function completeLines(data: Buffer): { lines: string[]; bytes: number } {
  const cut = data.lastIndexOf(0x0a);
  if (cut < 0) return { lines: [], bytes: 0 };
  return { lines: data.subarray(0, cut).toString("utf8").split("\n"), bytes: cut + 1 };
}

/**
 * Cheap, no-I/O test of a pane-reported path: absolute, short, `.jsonl`, and lexically inside one of `roots` once `..` is
 * folded away. Returns the normalised path, or null. Runs before any filesystem call, so a path that points at a slow or
 * hung mount is never touched.
 */
export function lexicallyInside(path: unknown, roots: readonly string[]): string | null {
  if (typeof path !== "string" || path.length > 4096 || !isAbsolute(path) || !path.endsWith(".jsonl") || path.includes("\0")) return null;
  const normal = resolve(path);
  for (const root of roots) {
    const base = resolve(root);
    if (normal.startsWith(base.endsWith(sep) ? base : base + sep)) return normal;
  }
  return null;
}

/**
 * The real path of `path` when it is a `.jsonl` file inside one of `roots` (also resolved), else null. A symlink anywhere in
 * the path is resolved first, so one that points out of a root is refused.
 *
 * Residual: this is a check by name, and a later `open` is by name too. A process that can write inside the session directory
 * can swap a parent directory for a symlink in between. {@link TranscriptSummaryCache} re-resolves the path after the open and
 * requires the same real path, still inside the root, with the opened handle's dev/ino, so a winner has to swap the directory
 * in before the open and out again before that re-check: a narrow double race, not an impossible one. On Linux the handle's
 * `/proc/self/fd` link is compared too, which closes it. macOS offers no path-of-descriptor lookup to Node (`F_GETPATH` is not
 * exposed), so there the race stays winnable with luck. What a winner gets is a regular file's existence, mtime, and any value
 * of the strict timestamp/model shape; the attacker already runs as the same user and the facts go to that user's own devices.
 */
export async function confinedSessionPath(path: string, roots: readonly string[]): Promise<string | null> {
  const normal = lexicallyInside(path, roots);
  if (!normal) return null;
  try {
    const real = await realpath(normal);
    return (await insideRealRoots(real, roots)) ? real : null;
  } catch {
    // Missing or unreadable: no facts.
  }
  return null;
}

/**
 * Like {@link confinedSessionPath}, and additionally requires the final path itself to be a regular file
 * (not a symlink, FIFO, or directory), matching `O_NOFOLLOW` + `stat.isFile()` transcript reads.
 */
export async function confinedRegularSessionPath(path: string, roots: readonly string[]): Promise<string | null> {
  const normal = lexicallyInside(path, roots);
  if (!normal) return null;
  try {
    const st = await lstat(normal);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  return confinedSessionPath(normal, roots);
}

/**
 * For a path that is already lexically inside one of `roots` but does not exist yet, verify that no existing
 * ancestor directory inside that root is a symlink escaping the root.
 */
export async function ancestorConfinedToRoots(path: string, roots: readonly string[]): Promise<boolean> {
  const normal = lexicallyInside(path, roots);
  if (!normal) return false;
  for (const root of roots) {
    const base = resolve(root);
    const prefix = base.endsWith(sep) ? base : base + sep;
    if (!normal.startsWith(prefix)) continue;
    const realRoot = await realpath(base).catch(() => null);
    if (!realRoot) return true;
    const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    let cur = dirname(normal);
    while (cur.startsWith(prefix)) {
      const realCur = await realpath(cur).catch(() => null);
      if (realCur !== null) {
        return realCur === realRoot || realCur.startsWith(realPrefix);
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return true;
  }
  return false;
}

/** Whether an already-resolved path lies inside one of `roots` once those are resolved too. */
async function insideRealRoots(real: string, roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot && real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return true;
  }
  return false;
}

/** Runs at most `limit` tasks at once. */
class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}
  get queued(): number { return this.waiting.length; }
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try { return await task(); } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

/**
 * Per-session-file summaries, cached by path plus mtime and size so a 4-second overview poll doesn't re-parse transcripts.
 * The path comes from a pane (untrusted), so it is confined to the harness's session directory, opened once without
 * following symlinks, and checked on that handle to be a regular file. A file that only grew is read from where the last
 * read stopped, never more than {@link MAX_READ_BYTES} at a time (a bigger jump folds the tail window only). Concurrent
 * callers share one read per file, at most two files are read at once, and a failed read is not retried until the file
 * changes or a backoff passes.
 */
export class TranscriptSummaryCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly failed = new Map<string, { size: number; mtimeMs: number; until: number }>();
  private readonly inflight = new Map<string, Promise<TranscriptRead | null>>();
  private readonly limiter = new Limiter(MAX_CONCURRENT_READS);
  /** One deadline-raced promise per pending read, shared by every caller of {@link readWithin}. */
  private readonly bounded = new Map<string, Promise<TranscriptRead | null>>();
  /** The last facts read for each input path, served when a later read is slow. */
  private readonly known = new Map<string, TranscriptRead>();
  /** Counts file reads and the bytes they asked for, for tests. */
  reads = 0;
  bytesRequested = 0;

  constructor(private readonly maxEntries = 256, private readonly clock: () => number = Date.now) {}

  /** `roots`: the directories a session file may live in. A path outside them (or not a regular file) has no facts. */
  async read(path: string, roots: readonly string[], fold: TranscriptLineFolder = foldTranscriptLines): Promise<TranscriptRead | null> {
    // Lexical check first, with no I/O. Everything that touches the filesystem (realpath included) runs inside the
    // limiter and is shared per input path, so a hung mount can pin at most the limiter's slots, never the thread pool.
    const normal = lexicallyInside(path, roots);
    if (!normal) return null;
    const running = this.inflight.get(normal);
    if (running) return running;
    if (this.inflight.size >= MAX_PENDING_READS) return null;
    const task = this.limiter.run(async () => {
      const real = await confinedSessionPath(normal, roots);
      return real ? this.readOnce(real, roots, fold) : null;
    }).finally(() => this.inflight.delete(normal));
    this.inflight.set(normal, task);
    return task;
  }

  /**
   * As {@link read}, but answers within `ms`: a read still running then answers with the last facts read for this path (or
   * null). The deadline is armed once per pending read, not once per caller, so a stuck read adds nothing for each poll
   * that asks about it; a path with a read in flight never starts a second one.
   */
  readWithin(path: string, roots: readonly string[], ms: number, fold: TranscriptLineFolder = foldTranscriptLines): Promise<TranscriptRead | null> {
    const normal = lexicallyInside(path, roots);
    if (!normal) return Promise.resolve(null);
    const existing = this.bounded.get(normal);
    if (existing) return existing;
    // Over the pending cap the read is skipped, not answered: keep what was last known.
    if (!this.inflight.has(normal) && this.inflight.size >= MAX_PENDING_READS) return Promise.resolve(this.known.get(normal) ?? null);
    const task = this.read(normal, roots, fold);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const raced = new Promise<TranscriptRead | null>((resolve) => {
      timer = setTimeout(() => resolve(this.known.get(normal) ?? null), ms);
      task.then(
        (result) => {
          if (result) {
            this.known.delete(normal);
            this.known.set(normal, result);
            while (this.known.size > this.maxEntries) this.known.delete(this.known.keys().next().value as string);
          }
          // A settled null is a definite answer (deleted, refused): drop the old facts. Only a timeout or error keeps them.
          if (!result) this.known.delete(normal);
          resolve(result);
        },
        () => resolve(this.known.get(normal) ?? null),
      );
    });
    this.bounded.set(normal, raced);
    const done = () => { clearTimeout(timer); this.bounded.delete(normal); };
    task.then(done, done);
    return raced;
  }

  private async readOnce(path: string, roots: readonly string[], fold: TranscriptLineFolder): Promise<TranscriptRead | null> {
    let handle: FileHandle;
    let checked;
    try {
      checked = await lstat(path);
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      this.entries.delete(path);
      return null;
    }
    try {
      const info = await handle.stat();
      // The handle must be the very file that was checked (a parent swapped after the check opens another inode), a regular
      // file, and not a second name for a file elsewhere (a hardlink out of the session directory).
      if (!info.isFile() || info.nlink !== 1 || info.dev !== checked.dev || info.ino !== checked.ino) {
        this.entries.delete(path);
        return null;
      }
      if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null)) !== path) {
        this.entries.delete(path);
        return null;
      }
      // Resolve again now that the file is open: the same real path, still inside the root, and the name still points at the
      // inode we hold. A directory swapped in before the open must be swapped back before this point to get past it.
      if ((await realpath(path).catch(() => null)) !== path || !(await insideRealRoots(path, roots))) {
        this.entries.delete(path);
        return null;
      }
      const after = await lstat(path).catch(() => null);
      if (!after || after.dev !== info.dev || after.ino !== info.ino) {
        this.entries.delete(path);
        return null;
      }
      const cached = this.entries.get(path);
      const sameFolder = cached !== undefined && cached.fold === fold;
      const sameOrGrown = cached !== undefined && sameFolder && cached.ino === info.ino && info.size >= cached.size;
      const fresh = (): TranscriptRead | null =>
        sameOrGrown ? { summary: cached.summary, mtime: new Date(info.mtimeMs).toISOString() } : null;
      if (sameOrGrown && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return fresh();
      const failure = this.failed.get(path);
      if (failure && ((failure.size === info.size && failure.mtimeMs === info.mtimeMs) || this.clock() < failure.until)) {
        if (!sameOrGrown) this.entries.delete(path);
        return fresh();
      }
      try {
        // Appended to the same file: read only the new bytes. Anything else (a replaced inode, a shrink, or the same size with a
        // new mtime, which is an in-place rewrite) is read afresh; a same-size touch of a file past the full-read limit keeps
        // the summary, since a fresh read there would cost the head and tail windows for what is almost surely a header edit.
        const sameFile = cached !== undefined && sameFolder && cached.ino === info.ino;
        const entry = cached && sameFile && info.size === cached.size && info.size > FULL_READ_LIMIT ? { ...cached }
          : cached && sameFile && info.size > cached.size ? await this.extend(handle, cached, info.size, fold)
          : await this.initial(handle, info.size, fold);
        entry.size = info.size;
        entry.ino = info.ino;
        entry.mtimeMs = info.mtimeMs;
        this.failed.delete(path);
        this.entries.delete(path);
        this.entries.set(path, entry);
        while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
        return { summary: entry.summary, mtime: new Date(info.mtimeMs).toISOString() };
      } catch {
        if (!sameOrGrown) this.entries.delete(path);
        this.failed.set(path, { size: info.size, mtimeMs: info.mtimeMs, until: this.clock() + FAIL_BACKOFF_MS });
        while (this.failed.size > this.maxEntries) this.failed.delete(this.failed.keys().next().value as string);
        return fresh();
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async window(handle: FileHandle, start: number, end: number): Promise<Buffer> {
    this.reads++;
    this.bytesRequested += Math.min(end - start, MAX_READ_BYTES);
    return readRange(handle, start, end);
  }

  private async extend(handle: FileHandle, cached: CacheEntry, size: number, fold: TranscriptLineFolder): Promise<CacheEntry> {
    if (size - cached.offset > MAX_READ_BYTES) {
      // Grew by more than one read: keep what the head said and fold only the newest window.
      const tail = await this.tailWindow(handle, size);
      return { ...cached, offset: tail.offset, fold, summary: fold(cached.summary, tail.lines) };
    }
    const { lines, bytes } = completeLines(await this.window(handle, cached.offset, size));
    return { ...cached, offset: cached.offset + bytes, fold, summary: fold(cached.summary, lines) };
  }

  /** The newest {@link TAIL_BYTES} of the file, from its first whole line; offset = just past the last whole line (the end when there is none). */
  private async tailWindow(handle: FileHandle, size: number): Promise<{ lines: string[]; offset: number }> {
    const data = await this.window(handle, size - TAIL_BYTES, size);
    const firstNewline = data.indexOf(0x0a);
    if (firstNewline < 0) return { lines: [], offset: size };
    const afterFirst = data.subarray(firstNewline + 1);
    const tail = completeLines(afterFirst);
    return { lines: tail.lines, offset: size - (afterFirst.length - tail.bytes) };
  }

  private async initial(handle: FileHandle, size: number, fold: TranscriptLineFolder): Promise<CacheEntry> {
    if (size <= FULL_READ_LIMIT) {
      const { lines, bytes } = completeLines(await this.window(handle, 0, size));
      return { size, mtimeMs: 0, ino: 0, offset: bytes, fold, summary: fold(EMPTY_SUMMARY, lines) };
    }
    const head = completeLines(await this.window(handle, 0, HEAD_BYTES));
    const tail = await this.tailWindow(handle, size);
    return { size, mtimeMs: 0, ino: 0, offset: tail.offset, fold, summary: fold(fold(EMPTY_SUMMARY, head.lines), tail.lines) };
  }
}

export type ActivitySource = "transcript" | "session-file" | "chat";

/** The newest of the evidence we have, with which kind it was. Nothing known = null. */
export function pickLastActivity(evidence: { transcriptAt: string | null; fileMtime: string | null; chatAt: string | null }): { at: string; source: ActivitySource } | null {
  const candidates: { at: string | null; source: ActivitySource }[] = [
    { at: evidence.transcriptAt, source: "transcript" },
    { at: evidence.fileMtime, source: "session-file" },
    { at: evidence.chatAt, source: "chat" },
  ];
  let best: { at: string; source: ActivitySource } | null = null;
  for (const candidate of candidates) {
    const value = ms(candidate.at);
    if (candidate.at === null || value === null) continue;
    if (best === null || value > (ms(best.at) ?? 0)) best = { at: candidate.at, source: candidate.source };
  }
  return best;
}

/** Anthropic's default prompt-cache lifetime. A 1-hour lifetime is claimed only with proof (`ttlKnown`). */
export const ANTHROPIC_CACHE_TTL_SEC = 300;
export const ANTHROPIC_CACHE_LONG_TTL_SEC = 3600;

export interface CacheInfo {
  provider: "anthropic";
  anchorAt: string | null;
  ttlSec: number;
  ttlKnown: boolean;
}

/**
 * The prompt-cache estimate for a model, or null. Only the `anthropic/` provider prefix counts: a model id that merely
 * contains "claude" can sit behind a proxy with other caching, so it gets no estimate.
 */
export function cacheInfo(model: string | null, summary: TranscriptSummary, oneHourProven = false): CacheInfo | null {
  if (!model?.startsWith("anthropic/")) return null;
  return {
    provider: "anthropic",
    anchorAt: lastRequestAt(summary),
    ttlSec: oneHourProven ? ANTHROPIC_CACHE_LONG_TTL_SEC : ANTHROPIC_CACHE_TTL_SEC,
    ttlKnown: oneHourProven,
  };
}

export interface StateStamp {
  /** ISO time the change was seen (or, when inexact, the time we started watching). */
  at: string;
  /** False: first sight of this agent, so the change happened at or before `at`. */
  exact: boolean;
  status: AgentStatus;
  seq: number;
}

/**
 * Remembers when each agent's status or `state_change_seq` last changed, as seen by a server-side poll loop (the overview
 * RPC only runs while a client is watching, so it can't be the one that stamps). Stamps live in memory and are lost on a
 * restart: the first sight of an agent is stamped `exact: false`. A drop in the sequence counts as a change, because the backend
 * resets it when it restarts. Accurate only to the poll interval.
 */
export class StateStamper {
  private readonly stamps = new Map<string, StateStamp>();
  /** Agents not observed since sampling paused: a change seen next happened somewhere in the gap, so it is inexact. */
  private readonly gapped = new Set<string>();

  observe(key: string, status: AgentStatus, seq: number, nowMs: number): StateStamp {
    const known = this.stamps.get(key);
    const continuous = !this.gapped.delete(key);
    if (known && known.status === status && known.seq === seq) return known;
    const stamp: StateStamp = { at: new Date(nowMs).toISOString(), exact: known !== undefined && continuous, status, seq };
    this.stamps.set(key, stamp);
    return stamp;
  }

  /**
   * Sampling paused (e.g. the poll lease expired): held stamps stay valid while an agent's status and sequence are
   * unchanged, but the next change seen for it is only known to have happened at or before that sight.
   */
  markGap(): void {
    for (const key of this.stamps.keys()) this.gapped.add(key);
  }

  get(key: string): StateStamp | null {
    return this.stamps.get(key) ?? null;
  }

  /** Forget agents that are gone, so a pane that comes back later starts as first sight. */
  retain(liveKeys: ReadonlySet<string>): void {
    for (const key of [...this.stamps.keys()]) {
      if (liveKeys.has(key)) continue;
      this.stamps.delete(key);
      this.gapped.delete(key);
    }
  }
}
