/** Default maximum characters for head+tail formatted hook text when no tighter budget is passed. */
export const DEFAULT_MAX_HOOK_TEXT_CHARS = 1200;

function isDangerousFormatCode(code: number): boolean {
  return (
    code === 0x061c || // ARABIC LETTER MARK
    (code >= 0x200b && code <= 0x200f) || // ZWSP, ZWNJ, ZWJ, LRM, RLM
    (code >= 0x2028 && code <= 0x202e) || // LS, PS, LRE, RLE, PDF, LRO, RLO
    code === 0x2060 || // WORD JOINER
    (code >= 0x2066 && code <= 0x2069) || // LRI, RLI, FSI, PDI
    code === 0xfeff // BOM / ZWNBSP
  );
}

/**
 * Render a raw hook-sourced text or command safely for card display.
 *
 * Text from hook records bypasses terminal rendering, so every C0 control (except `\n` and `\t`,
 * normalizing `\r\n` -> `\n` while visibly escaping bare `\r`), DEL (`0x7f`), 8-bit C1 control
 * (`U+0080..U+009F`, neutralizing CSI/OSC/ESC sequences), Unicode bidirectional control / zero-width
 * spoofing codepoints (`U+061C`, `U+200B..U+200F`, `U+2028..U+202E`, `U+2060`, `U+2066..U+2069`,
 * `U+FEFF`), and lone UTF-16 surrogates are converted to explicit visible escapes.
 */
export function sanitizeHookText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      out += normalized[i]!;
      continue;
    }
    if (code === 0x0d) {
      out += "\\r";
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
      continue;
    }
    if ((code >= 0x80 && code <= 0x9f) || isDangerousFormatCode(code)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < normalized.length ? normalized.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += normalized[i]! + normalized[i + 1]!;
        i += 1;
      } else {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      continue;
    }
    out += normalized[i]!;
  }
  return out;
}

function safeHeadEnd(text: string, limit: number): number {
  let end = Math.min(text.length, Math.max(0, limit));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return end;
}

function safeTailStart(text: string, limit: number): number {
  let start = Math.max(0, text.length - Math.max(0, limit));
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  }
  return start;
}

function formatOmissionMarker(omitted: string): string {
  let omittedLines = 0;
  for (let i = 0; i < omitted.length; i++) {
    if (omitted.charCodeAt(i) === 0x0a) omittedLines += 1;
  }
  return omittedLines > 0
    ? `\n… [${omitted.length} chars, ${omittedLines} lines omitted] …\n`
    : `\n… [${omitted.length} chars omitted] …\n`;
}

/**
 * Format a sanitized command or payload to fit within `maxChars` by showing BOTH head (beginning)
 * and tail (ending) alongside an explicit count of omitted characters (and lines when multiline).
 * `headShare` is the head's part of the kept text.
 */
export function formatHeadTailCommand(
  sanitized: string,
  maxChars: number = DEFAULT_MAX_HOOK_TEXT_CHARS,
  { headShare = 0.5, formatMarker = formatOmissionMarker } = {},
): { text: string; truncated: boolean } {
  if (sanitized.length <= maxChars) return { text: sanitized, truncated: false };
  if (maxChars <= 3) return { text: sanitized.slice(0, safeHeadEnd(sanitized, maxChars)), truncated: true };

  const multiline = sanitized.includes("\n");
  let markerReserve = formatMarker(sanitized).length;
  for (let attempt = 0; attempt < 4; attempt++) {
    const avail = maxChars - markerReserve;
    if (avail < 4) break;
    const headBudget = Math.ceil(avail * headShare);
    const tailBudget = avail - headBudget;

    let headEnd = safeHeadEnd(sanitized, headBudget);
    let tailStart = safeTailStart(sanitized, tailBudget);
    if (multiline) {
      const minHead = Math.floor(headBudget * 0.6);
      const nlHead = sanitized.lastIndexOf("\n", headEnd);
      if (nlHead >= minHead) headEnd = nlHead;

      const maxTailStart = sanitized.length - Math.floor(tailBudget * 0.6);
      const nlTail = sanitized.indexOf("\n", tailStart);
      if (nlTail >= 0 && nlTail + 1 <= maxTailStart) tailStart = nlTail + 1;
    }

    if (tailStart <= headEnd) {
      headEnd = safeHeadEnd(sanitized, headBudget);
      tailStart = safeTailStart(sanitized, tailBudget);
      if (tailStart <= headEnd) return { text: sanitized, truncated: false };
    }

    const omitted = sanitized.slice(headEnd, tailStart);
    const marker = formatMarker(omitted);
    const candidate = `${sanitized.slice(0, headEnd)}${marker}${sanitized.slice(tailStart)}`;
    if (candidate.length <= maxChars) {
      return { text: candidate, truncated: true };
    }
    markerReserve = Math.max(markerReserve + (candidate.length - maxChars), marker.length);
  }

  const compactMarker = "\n…\n";
  const keep = Math.max(0, maxChars - compactMarker.length);
  const headEnd = safeHeadEnd(sanitized, Math.ceil(keep * headShare));
  const tailStart = safeTailStart(sanitized, keep - headEnd);
  return {
    text: `${sanitized.slice(0, headEnd)}${compactMarker}${sanitized.slice(tailStart)}`,
    truncated: true,
  };
}

/**
 * Shorten command output to `maxChars`, marker included, keeping both ends: the tail, where summaries and
 * errors are, gets two thirds. The marker carries no count, because output can be shortened twice (adapter,
 * then compact timeline) and the second count would be wrong.
 */
export function truncateShellOutput(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return formatHeadTailCommand(value, maxChars, { headShare: 1 / 3, formatMarker: () => "\n… [output omitted] …\n" }).text;
}
