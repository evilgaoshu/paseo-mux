// Context window sizes by Claude model id. Pure, because Pi runs the same models.

export const STANDARD_WINDOW = 200_000;
export const EXTENDED_WINDOW = 1_000_000;

const EXTENDED_TAG_RE = /\[1m\]|(?:^|[-_\s/])1m(?:$|[-_\s/])/i;
/** `claude-opus-4-6`, `us.anthropic.claude-opus-4-6-v1:0`, `claude-sonnet-4-5@20250929`; a date is never a minor version. */
const FAMILY_VERSION_RE = /(opus|sonnet|haiku|fable)-(\d{1,2})(?!\d)(?:[-.](\d{1,2})(?!\d))?/;
/** `claude-3-5-sonnet-20241022`. */
const VERSION_FAMILY_RE = /claude-(\d)(?:[-.](\d))?-(opus|sonnet|haiku)/;

/** First version of each family whose context window is 1M without a `[1m]` suffix. */
const NATIVE_1M_SINCE: Readonly<Record<string, readonly [major: number, minor: number]>> = {
  opus: [4, 7],
  sonnet: [5, 0],
  haiku: [5, 5],
  fable: [0, 0],
};

export interface ClaudeModelVersion {
  readonly family: string;
  readonly major: number;
  readonly minor: number;
}

export function parseClaudeModelVersion(model: string): ClaudeModelVersion | null {
  const id = model.toLowerCase();
  const current = FAMILY_VERSION_RE.exec(id);
  if (current) return { family: current[1]!, major: Number(current[2]), minor: Number(current[3] ?? 0) };
  const legacy = VERSION_FAMILY_RE.exec(id);
  if (legacy) return { family: legacy[3]!, major: Number(legacy[1]), minor: Number(legacy[2] ?? 0) };
  return null;
}

export function hasNative1mWindow({ family, major, minor }: ClaudeModelVersion): boolean {
  const since = NATIVE_1M_SINCE[family];
  return since !== undefined && (major > since[0] || (major === since[0] && minor >= since[1]));
}

/**
 * Context window of the model itself, in tokens: 1M for `[1m]`/`1m` variants and models with a native 1M window, 200k for
 * older Claude models. `undefined` when the id names no known Claude version, rather than a made-up limit.
 */
export function claudeContextWindowMax(model: string | undefined): number | undefined {
  if (!model) return undefined;
  if (EXTENDED_TAG_RE.test(model)) return EXTENDED_WINDOW;
  const version = parseClaudeModelVersion(model);
  if (!version) return undefined;
  return hasNative1mWindow(version) ? EXTENDED_WINDOW : STANDARD_WINDOW;
}
