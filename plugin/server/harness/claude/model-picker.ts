import { stripAnsi } from "../../backend/shell-quote.js";
import { hasNative1mWindow, type ClaudeModelVersion } from "./model-window.js";

/**
 * Parsers for Claude Code's `/model` picker, its "Switch model?" confirmation and the notice printed afterwards.
 *
 * `/model <name>` and Enter in the picker both rewrite `model` in the user's settings.json; only
 * `s to use this session only` leaves it alone. The footer must read exactly like that, so an older CLI, a rebound key
 * or a cut-off terminal is never driven. Checked on 2.1.332 and 2.1.353.
 */
const PICKER_FOOTER_RE = /^ {2}(?:↑\/↓ to navigate · )?s to use this session only · enter to save · esc to cancel$/i;
const CONFIRM_FOOTER_RE = /^ {2}enter to confirm · esc to cancel$/i;
const PANEL_RULE_RE = /^▔{8,}$/;
const ROW_RE = /^ {2}(❯| ) (\d{1,2})\. (\S.*)$/;
const CURRENT_MARK_RE = /\s✔$/;
const OVERFLOW_RE = /^\s*[↑↓] \d+ more\s*$/;
const EFFORT_RE = /^ {2}\S (low|medium|high|xhigh|max) effort(?: \(default\))? ←\/→ to adjust$/i;
/** `Opus 5.5`, `Sonnet 5 (1M context)`; in a row's description more text follows. */
const DISPLAY_RE = /^(Opus|Sonnet|Haiku|Fable) (\d{1,2})(?:\.(\d{1,2}))?( \(1M context\)| with 1M context)?(?= ·|$)/;
const FAMILY_ROW_RE = /^(Opus|Sonnet|Haiku|Fable)( \(1M context\))?$/;
const NOTICE_RE =
  /^Set model to `?(.+?)`? (?:for this session only|and saved as your default for new sessions)(?: with `?([a-z]+)`? effort)?$/;
const REQUEST_ALIAS_RE = /^(opus|sonnet|haiku|fable)(\[1m\])?$/i;
const REQUEST_ID_RE = /^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(\[1m\])?$/i;

interface DisplayedModel extends ClaudeModelVersion {
  readonly extended: boolean;
}

export interface ClaudeModelPickerRow {
  readonly name: string;
  /** The session runs this model now (`✔`). */
  readonly current: boolean;
  /** Model id this row stands for, from what the row shows; `null` for `Default` and rows that name no model. */
  readonly modelId: string | null;
  readonly model: DisplayedModel | null;
}

export interface ClaudeModelPicker {
  readonly rows: readonly ClaudeModelPickerRow[];
  readonly cursor: number;
  /** Effort `s` applies with the highlighted model; `null` when it has none or the row reads differently. */
  readonly effort: string | null;
}

function parseDisplayedModel(text: string): DisplayedModel | null {
  const match = DISPLAY_RE.exec(text);
  if (!match) return null;
  return {
    family: match[1]!.toLowerCase(),
    major: Number(match[2]),
    minor: Number(match[3] ?? 0),
    extended: match[4] !== undefined,
  };
}

function modelIdOf({ family, major, minor, extended }: DisplayedModel): string {
  const id = `claude-${family}-${major}${minor > 0 ? `-${minor}` : ""}`;
  return extended && !hasNative1mWindow({ family, major, minor }) ? `${id}[1m]` : id;
}

/** Model id for the name Claude Code prints (`Opus 5.5 (default)`, `my-proxy/model-x`), or `null` when unknown. */
export function claudeModelIdFromDisplay(display: string): string | null {
  const name = display.trim().replace(/ \(default\)$/, "");
  const model = parseDisplayedModel(name);
  if (model) return modelIdOf(model);
  return name && !/\s/.test(name) && !/^default$/i.test(name) ? name : null;
}

/** Rows of the panel drawn below the last `▔▔▔` rule, without blank lines. */
function panelLines(screen: string): string[] | null {
  const lines = stripAnsi(screen).split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  const rule = lines.findLastIndex((line) => PANEL_RULE_RE.test(line));
  return rule >= 0 ? lines.slice(rule + 1) : null;
}

function parseRow(text: string): ClaudeModelPickerRow {
  const gap = text.search(/ {2,}/);
  const label = gap < 0 ? text : text.slice(0, gap);
  const description = gap < 0 ? "" : text.slice(gap).trim();
  const name = label.replace(CURRENT_MARK_RE, "");
  const family = FAMILY_ROW_RE.exec(name);
  const described = family ? parseDisplayedModel(description) : null;
  const model = family
    ? described?.family === family[1]!.toLowerCase()
      ? { ...described, extended: described.extended || family[2] !== undefined }
      : null
    : parseDisplayedModel(name);
  return {
    name,
    current: CURRENT_MARK_RE.test(label),
    modelId: model ? modelIdOf(model) : /\s/.test(name) || family ? null : name,
    model,
  };
}

/** The open `/model` picker, only when the whole list, one cursor and the session-only key are visible. */
export function parseClaudeModelPicker(screen: string): ClaudeModelPicker | null {
  const lines = panelLines(screen);
  if (lines?.[0]?.trim() !== "Select model" || !PICKER_FOOTER_RE.test(lines.at(-1)!)) return null;
  if (lines.some((line) => OVERFLOW_RE.test(line))) return null;
  const rows: ClaudeModelPickerRow[] = [];
  let cursor = -1;
  for (const line of lines) {
    const match = ROW_RE.exec(line);
    if (!match) continue;
    if (Number(match[2]) !== rows.length + 1) return null;
    if (match[1] === "❯") {
      if (cursor >= 0) return null;
      cursor = rows.length;
    }
    rows.push(parseRow(match[3]!));
  }
  if (cursor < 0 || rows.length < 2 || rows.filter((row) => row.current).length > 1) return null;
  const effort = lines.map((line) => EFFORT_RE.exec(line)?.[1]).find(Boolean)?.toLowerCase() ?? null;
  return { rows, cursor, effort };
}

/** Index of the row that runs `requested`, or -1. `Default (recommended)` never matches: it is not a specific model. */
export function findClaudePickerRow(picker: ClaudeModelPicker, requested: string): number {
  const exact = picker.rows.findIndex((row) => row.name === requested);
  if (exact >= 0) return exact;
  const alias = REQUEST_ALIAS_RE.exec(requested);
  const id = alias ? null : REQUEST_ID_RE.exec(requested);
  const family = (alias?.[1] ?? id?.[1])?.toLowerCase();
  if (!family) return -1;
  const extended = (alias?.[2] ?? id?.[4]) !== undefined;
  return picker.rows.findIndex(({ name, model }) => {
    if (!model || model.family !== family) return false;
    if (model.extended !== extended && !hasNative1mWindow(model)) return false;
    return alias ? FAMILY_ROW_RE.test(name) : model.major === Number(id![2]) && model.minor === Number(id![3] ?? 0);
  });
}

/** Claude Code asks "Switch model?" while the conversation is still cached for the current model. */
export function isClaudeModelSwitchConfirmation(screen: string): boolean {
  const lines = panelLines(screen);
  return lines?.[0]?.trim() === "Switch model?" && CONFIRM_FOOTER_RE.test(lines.at(-1)!);
}

/** The first line of `/model` output, when it reports a switch. */
export function parseClaudeModelNotice(text: string): { modelId: string | null; effort: string | null } | null {
  const match = NOTICE_RE.exec(stripAnsi(text).trim().split(/\r?\n/, 1)[0]!.trim());
  return match ? { modelId: claudeModelIdFromDisplay(match[1]!), effort: match[2] ?? null } : null;
}

/** Model named by the last `/model` notice on an idle screen, when nothing was printed after it. */
export function lastClaudeModelNoticeOnScreen(screen: string): string | null {
  const lines = stripAnsi(screen).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const at = lines.findLastIndex((line) => line.startsWith("⎿"));
  if (at < 1 || lines[at - 1] !== "❯ /model") return null;
  if (lines.slice(at + 1).some((line) => /^●\s(?!\w+ · \/effort$)/.test(line))) return null;
  return parseClaudeModelNotice(lines[at]!.slice(1))?.modelId ?? null;
}
