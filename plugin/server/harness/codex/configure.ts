import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import { stripAnsi } from "../../backend/shell-quote.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";
import { createTuiConfigureSupport } from "../tui-configure.js";
import type { HarnessAdapter, HarnessModel } from "../types.js";
import { isSafeCodexModelId } from "./models.js";
import { codexPanelNeedsStyledRead, hasCodexPanelMarker } from "./panel-markers.js";
import { resolveCodexSessionFile } from "./paths.js";

const SAFE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const MAX_ROLLOUT_TAIL_BYTES = 2 * 1024 * 1024;
const CODEX_EFFORTS_RE = "(none|minimal|low|medium|high|xhigh|max|ultra)";
const CODEX_FOOTER_EFFORTS_RE = "(none|minimal|low|medium|high|xhigh|max|ultra|default)";
const CODEX_MODEL_CHANGED_SESSION_RE = new RegExp(
  `^\\s*•\\s+Model changed to\\s+(\\S+?)(?:\\s+${CODEX_EFFORTS_RE})?\\s+for this session only\\s*$`,
  "i",
);
const CODEX_INLINE_ERROR_RE =
  /^\s*(?:■\s+(Model\s+'[^']+'\s+is unavailable[^\n]*|Unexpected argument\s+'[^']+'[^\n]*|Reasoning level\s+'[^']+'\s+is unavailable[^\n]*)|•\s+(Model selection is disabled[^\n]*))$/i;
const CODEX_ULTRA_FOOTER_RE = /^\s*U\s+L\s+T\s+R\s+A\s*$/;
const CODEX_STATUS_FOOTER_RE = new RegExp(
  `^\\s*(.+?)\\s+${CODEX_FOOTER_EFFORTS_RE}(?:\\s+(?:fast|standard|flex))?\\s*·\\s*\\S`,
  "i",
);
const CODEX_COMPOSER_PROMPT_RE = /^\s*[›»]/;

interface CodexConfigureBaseline {
  readonly rolloutPath: string | null;
  readonly rolloutStartOffset: number | null;
  readonly preChainLength: number;
  readonly hasRollout: boolean;
  readonly preScreen: string;
  readonly preHistoryLines: readonly string[];
  readonly preConfirmCount: number;
  readonly preErrorCount: number;
}

function normalizeScreenLines(screenText: string): string[] {
  return stripAnsi(screenText).split(/\r?\n/).map((line) => line.trimEnd());
}

/** Extract normalized non-empty history lines strictly above Codex's bottom composer prompt. */
function extractCodexHistoryLines(screenText: string): string[] {
  const lines = normalizeScreenLines(screenText);
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 14); i--) {
    if (CODEX_COMPOSER_PROMPT_RE.test(lines[i]!)) {
      promptIdx = i;
      break;
    }
  }
  const slice = promptIdx >= 0 ? lines.slice(0, promptIdx) : lines;
  return slice.filter((line) => line.trim().length > 0);
}

/** Compute newly appended history lines after a viewport append or scroll-off (empty if unchanged or unanchored). */
function computeAppendedHistoryLines(preLines: readonly string[], postLines: readonly string[]): string[] {
  if (preLines.length === 0) return postLines.slice();
  if (preLines.length === postLines.length && preLines.every((line, i) => line === postLines[i])) return [];
  const minOverlap = Math.min(preLines.length, 2);
  for (let k = 0; k <= preLines.length - minOverlap; k++) {
    const overlap = preLines.length - k;
    if (postLines.length < overlap) continue;
    let matches = true;
    for (let j = 0; j < overlap; j++) {
      if (preLines[k + j] !== postLines[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return postLines.slice(overlap);
  }
  return [];
}

function normalizeEffort(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return !trimmed || trimmed === "none" || trimmed === "off" ? null : trimmed;
}

async function readSafeFileSize(filePath: string): Promise<number | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readRolloutTailSettings(
  filePath: string,
  startOffset: number,
): Promise<{ model: string; thinkingLevel: string | null } | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= startOffset) return null;
    const buffer = Buffer.alloc(Math.min(info.size - startOffset, MAX_ROLLOUT_TAIL_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, startOffset);
    if (bytesRead <= 0) return null;
    let latest: { model: string; thinkingLevel: string | null } | null = null;
    for (const rawLine of buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const entry = parsed as { type?: unknown; payload?: unknown };
      if (entry.type !== "event_msg" || !entry.payload || typeof entry.payload !== "object") continue;
      const payload = entry.payload as { type?: unknown; thread_settings?: unknown };
      if (payload.type !== "thread_settings_applied" || !payload.thread_settings || typeof payload.thread_settings !== "object") continue;
      const settings = payload.thread_settings as { model?: unknown; reasoning_effort?: unknown; effort?: unknown };
      const model = typeof settings.model === "string" ? settings.model.trim() : "";
      if (model) latest = { model, thinkingLevel: normalizeEffort(settings.reasoning_effort ?? settings.effort) };
    }
    return latest;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function collectCodexModelConfirmations(screenText: string, targetModel: string): Array<{ model: string; thinkingLevel: string | null }> {
  const lines = stripAnsi(screenText).split(/\r?\n/);
  const matches: Array<{ model: string; thinkingLevel: string | null }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let m = CODEX_MODEL_CHANGED_SESSION_RE.exec(line);
    if (!m && /^\s*•\s+Model changed to\s+/i.test(line) && i + 1 < lines.length) {
      m = CODEX_MODEL_CHANGED_SESSION_RE.exec(`${line.trimEnd()} ${lines[i + 1]!.trimStart()}`);
    }
    if (m && m[1] === targetModel) matches.push({ model: m[1], thinkingLevel: normalizeEffort(m[2]) });
  }
  return matches;
}

function collectCodexInlineErrors(screenText: string): string[] {
  const errors: string[] = [];
  for (const line of stripAnsi(screenText).split(/\r?\n/)) {
    const m = CODEX_INLINE_ERROR_RE.exec(line);
    const detail = m?.[1] ?? m?.[2];
    if (detail) errors.push(detail.trim());
  }
  return errors;
}

/** Pure read-only parser for Codex's idle footer (`<Display Name> <effort|default> [speed] · <cwd>`); returns `null` on `U L T R A` or unknown screens. */
export function parseCodexScreenConfig(
  screenText: string,
  models?: readonly HarnessModel[] | null,
): { model?: string; thinkingLevel?: string | null } | null {
  if (!models?.length || hasCodexPanelMarker(screenText) || hasApprovalDialogOnScreen(screenText)) return null;
  const tail = stripAnsi(screenText).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-6);
  if (tail.some((line) => CODEX_ULTRA_FOOTER_RE.test(line))) return null;
  for (let i = tail.length - 1; i >= 0; i--) {
    const match = CODEX_STATUS_FOOTER_RE.exec(tail[i]!);
    if (!match) continue;
    const candidate = match[1]!.trim().toLowerCase();
    const matched = models.filter((m) => m.id.toLowerCase() === candidate || m.label.toLowerCase() === candidate);
    if (matched.length !== 1) return null;
    const rawEffort = match[2]!.trim().toLowerCase();
    if (rawEffort === "default") {
      const model = matched[0]!;
      const defaultEffort = model.defaultThinkingLevel
        ? normalizeEffort(model.defaultThinkingLevel)
        : model.thinkingLevels.length === 0
          ? null
          : undefined;
      return defaultEffort !== undefined
        ? { model: model.id, thinkingLevel: defaultEffort }
        : { model: model.id };
    }
    return { model: matched[0]!.id, thinkingLevel: normalizeEffort(rawEffort) };
  }
  return null;
}

/** Codex's guarded runtime `/model <slug>` configure support (model-only; effort stays terminal-only). */
export function createCodexConfigureSupport(
  submitPrompt: HarnessAdapter["submitPrompt"],
): Pick<HarnessAdapter, "configureCapabilities" | "configure" | "parseScreenConfig"> {
  return {
    ...createTuiConfigureSupport<CodexConfigureBaseline>({
      harness: "codex",
      label: "Codex",
      capabilities: { model: true, thinking: false },
      submitPrompt,
      detectPanelMarker: hasCodexPanelMarker,
      panelNeedsStyledRead: codexPanelNeedsStyledRead,

      validateAndBuild(changes, ctx) {
        if (changes.thinkingLevel !== undefined) {
          return { ok: false, code: "unsupported", message: "The thinking level of a running terminal session can only be changed in the terminal" };
        }
        const rawModel = typeof changes.model === "string" ? changes.model : "";
        if (!rawModel || rawModel !== rawModel.trim() || /\s/.test(rawModel) || rawModel === NATIVE_DEFAULT_MODEL) {
          return { ok: false, code: "invalid_model", message: "Choose a valid Codex model identifier; nothing was changed" };
        }
        if (!isSafeCodexModelId(rawModel)) {
          return { ok: false, code: "invalid_model", message: `Invalid Codex model identifier "${rawModel}"; nothing was changed` };
        }
        const allowed = new Set<string>();
        for (const id of [...ctx.models.map((m) => m.id), ...ctx.catalogModelIds]) {
          if (id !== NATIVE_DEFAULT_MODEL && isSafeCodexModelId(id)) allowed.add(id);
        }
        if (allowed.size === 0) {
          return { ok: false, code: "unknown_model", message: "Codex model catalog is unavailable; change the model in the terminal" };
        }
        if (!allowed.has(rawModel)) {
          return { ok: false, code: "unknown_model", message: `Model "${rawModel}" is not in the current Codex catalog; nothing was changed` };
        }
        return { ok: true, command: `/model ${rawModel}` };
      },

      async captureBaseline(target, changes, ctx, preScreen, signal) {
        const targetModel = changes.model ?? "";
        const rolloutPath = target.ref ? await resolveCodexSessionFile(target.ref, { ...ctx.host, cwd: ctx.cwd, signal }) : null;
        const rolloutStartOffset = rolloutPath ? await readSafeFileSize(rolloutPath) : null;
        const preChainLength = ctx.snapshot?.chainIds.length ?? 0;
        const normalizedPre = normalizeScreenLines(preScreen).join("\n");
        return {
          rolloutPath,
          rolloutStartOffset,
          preChainLength,
          hasRollout: (rolloutPath !== null && rolloutStartOffset !== null) || preChainLength > 0,
          preScreen: normalizedPre,
          preHistoryLines: extractCodexHistoryLines(preScreen),
          preConfirmCount: collectCodexModelConfirmations(preScreen, targetModel).length,
          preErrorCount: collectCodexInlineErrors(preScreen).length,
        };
      },

      async checkEvidence(baseline, live, changes) {
        const targetModel = changes.model ?? "";
        const postScreen = live.screen !== null ? normalizeScreenLines(live.screen).join("\n") : null;
        const screenChanged = postScreen !== null && postScreen !== baseline.preScreen;
        const appendedText =
          screenChanged && live.screen !== null
            ? computeAppendedHistoryLines(baseline.preHistoryLines, extractCodexHistoryLines(live.screen)).join("\n")
            : "";
        if (screenChanged && live.screen !== null) {
          const deltaErrors = appendedText ? collectCodexInlineErrors(appendedText) : [];
          if (deltaErrors.length > 0) {
            return { status: "failed", message: `Codex rejected the model switch: ${deltaErrors.at(-1)!}` };
          }
          const errors = collectCodexInlineErrors(live.screen);
          if (errors.length > baseline.preErrorCount) {
            return { status: "failed", message: `Codex rejected the model switch: ${errors.at(-1)!}` };
          }
        }
        if (baseline.rolloutPath !== null && baseline.rolloutStartOffset !== null) {
          const applied = await readRolloutTailSettings(baseline.rolloutPath, baseline.rolloutStartOffset);
          if (applied && applied.model === targetModel) {
            return { status: "confirmed", model: applied.model, thinkingLevel: applied.thinkingLevel };
          }
        }
        if (live.snapshot && live.snapshot.chainIds.length > baseline.preChainLength) {
          const addedIds = live.snapshot.chainIds.slice(baseline.preChainLength);
          if (addedIds.some((id) => id.includes(":event_msg:thread_settings_applied:")) && live.snapshot.model === targetModel) {
            return { status: "confirmed", model: live.snapshot.model, thinkingLevel: live.snapshot.thinkingLevel ?? null };
          }
        }
        if (!baseline.hasRollout && screenChanged && live.screen !== null && live.boxIdle) {
          const deltaConfirms = appendedText ? collectCodexModelConfirmations(appendedText, targetModel) : [];
          if (deltaConfirms.length > 0) {
            const latest = deltaConfirms.at(-1)!;
            return { status: "confirmed", model: latest.model, thinkingLevel: latest.thinkingLevel };
          }
          const confirms = collectCodexModelConfirmations(live.screen, targetModel);
          if (confirms.length > baseline.preConfirmCount) {
            const latest = confirms.at(-1)!;
            return { status: "confirmed", model: latest.model, thinkingLevel: latest.thinkingLevel };
          }
        }
        return { status: "pending" };
      },
    }),
    parseScreenConfig: parseCodexScreenConfig,
  };
}
