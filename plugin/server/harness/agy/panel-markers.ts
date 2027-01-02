import { createPanelMarkerDetector } from "../kit/panel-markers.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";
import { hasAgyQuestionDialogOnScreen } from "./question-parse.js";

/**
 * `Keyboard:` action footer used by below-composer pickers/sliders (e.g. `/effort`, `/model`) and by `/artifact`
 * (`esc done`), which leaves the input box above it empty while `y` approves and `n` rejects the artifact.
 */
const AGY_KEYBOARD_ESC_FOOTER_RE =
  /^\s*Keyboard:\s+.*\besc\s+(?:Go\s+Back|Close|Done|Exit|Dismiss|Cancel|Clear\s+Search)\b/i;

/**
 * Delimited panel footer `esc <Action>` WITHOUT `to` (e.g. `· esc Close`, `  esc Go Back`, `  esc done`, `· esc Exit`, `· esc Dismiss`, `· esc Cancel`).
 * Normal working/bash/popup composer footers use `esc to cancel` (with `to`) and never match.
 */
const AGY_ESC_PANEL_ACTION_FOOTER_RE =
  /(?:·\s*|\s{2,})esc\s+(?:Go\s+Back|Close|Done|Exit|Dismiss|Cancel|Clear\s+Search(?:\/Exit)?)(?:\s*$|\s*[·/])/i;

/** Effort slider control widget (`◂  ●━━━●━━━◉───○  ▸`, e.g. `/effort`, `/model`). */
const AGY_EFFORT_SLIDER_RE = /◂\s*[●◉○━─]{6,}\s*▸/;

/** Scrollable panel navigation footer (`↑/↓ Scroll · pgup/pgdown Page ...`, e.g. `/usage`, `/context`). */
const AGY_SCROLLABLE_VIEWER_FOOTER_RE = /^\s*↑\/↓\s+Scroll\s*·\s*pgup\/pgdown\s+Page\b/i;

/**
 * Detect interactive Antigravity (`agy`) TUI panels drawn below or replacing the composer
 * (such as `/effort`, `/model`, `/usage`), without false-positiving on normal `esc to cancel` footers.
 */
export const hasAgyPanelMarker: (screenText: string) => boolean = createPanelMarkerDetector(
  [
    (line) => AGY_KEYBOARD_ESC_FOOTER_RE.test(line),
    (line) => AGY_ESC_PANEL_ACTION_FOOTER_RE.test(line),
    (line) => AGY_EFFORT_SLIDER_RE.test(line),
    (line) => AGY_SCROLLABLE_VIEWER_FOOTER_RE.test(line),
  ],
  {
    excludeComposerInterior: true,
    // Active approval, workspace-trust, and interactive question dialogs must never be reported as closable panels (`Esc` would deny/skip them).
    excludeScreen: (screen) => hasApprovalDialogOnScreen(screen) || hasAgyQuestionDialogOnScreen(screen),
  },
);
