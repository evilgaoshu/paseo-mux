import { sightCodexDialog } from "../../backend/codex-floating-dialog.js";
import { createPanelMarkerDetector } from "../kit/panel-markers.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";

/** Composer horizontal rule terminated by a right-hand split sidebar divider (`───────────│`, e.g. `/diff`, `/btw`, `/side`). */
const CODEX_SPLIT_SIDEBAR_RULE_RE = /^\s*[─━═]{20,}│/;

/** Panel footer containing `esc close` (e.g. `/diff`, `/status`, `/hooks`), strictly excluding `@` mention popups (`enter/tab insert`). */
const CODEX_ESC_CLOSE_FOOTER_RE = /(?:^|│|\s·)\s*esc\s+close(?:\s*·|\s*$)/i;
const CODEX_MENTION_POPUP_HINT_RE = /\benter\/tab\s+insert\b/i;

/**
 * Panel action + `· esc back|cancel|exit|close` (or multi-space separated `enter resume   esc exit ...`)
 * footer (e.g. `/model` model & reasoning-level pickers, `/new` worktree picker, `/btw`, `/agents`,
 * `/usage`, `/experimental`, `/resume`, `/rename`, `/statusline`, `/title`, `/worktree`).
 * Excludes approval (`Press enter to confirm or esc to cancel`) and trust prompt (`enter continue · esc back`).
 */
const CODEX_PANEL_ACTION_ESC_FOOTER_RE =
  /(?:^|│)\s*(?:enter\s+(?:select|default|open|retry|submit|resume|details)|space\s+toggle|\?\s*help)[^\n]*(?:·\s*|\s{2,})esc\s+(?:back|cancel|exit|close)(?:\s*·|\s{2,}|\s*$)/i;

/** Tabbed Session status panel footer (`←/→ tabs · ...`, e.g. `/status`). */
const CODEX_TABBED_STATUS_FOOTER_RE = /^\s*←\/→\s+tabs\s*·/i;

const hasCodexPanelChrome = createPanelMarkerDetector(
  [
    (line) => CODEX_SPLIT_SIDEBAR_RULE_RE.test(line),
    (line) => !CODEX_MENTION_POPUP_HINT_RE.test(line) && CODEX_ESC_CLOSE_FOOTER_RE.test(line),
    (line) => CODEX_PANEL_ACTION_ESC_FOOTER_RE.test(line),
    (line) => CODEX_TABBED_STATUS_FOOTER_RE.test(line),
  ],
  {
    excludeComposerInterior: true,
    excludeScreen: hasApprovalDialogOnScreen,
  },
);

/**
 * Detect interactive Codex TUI panels, pickers, and split sidebars from real screen chrome and footers,
 * including right-hand sidebars drawn beside an intact composer (such as `/diff` and `/btw`) and confirmation
 * dialogs drawn above it (such as `Replace goal?`).
 */
export function hasCodexPanelMarker(screenText: string): boolean {
  return hasCodexPanelChrome(screenText) || sightCodexDialog(screenText) === "dialog";
}

/**
 * True when only a styled read can tell whether `screenText` shows a floating dialog: {@link hasCodexPanelMarker} says
 * nothing about a dialog on a plain screen, so a caller that may write asks this first.
 */
export function codexPanelNeedsStyledRead(screenText: string): boolean {
  return sightCodexDialog(screenText) === "unstyled";
}
