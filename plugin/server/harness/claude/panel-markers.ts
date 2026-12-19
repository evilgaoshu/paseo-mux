import { createPanelMarkerDetector } from "../kit/panel-markers.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";

/** Floating panel box top border with close button (`╭──────...──✕─╮`, e.g. `/diff`). */
const CLAUDE_FLOATING_CLOSE_BOX_TOP_RE = /^\s*╭[─━═]{8,}✕[─━═]*╮\s*$/;

/** Panel footer ending with or containing `esc to close` (e.g. `/cost`, `/diff`, `/config`, `/usage`, `/status`, `/stats`, `/sandbox`, `/skills`, `/workflows`). */
const CLAUDE_ESC_TO_CLOSE_FOOTER_RE =
  /^\s*(?:│\s*)?(?:[^│\n]*·\s*)?esc\s+to\s+close(?:\s*·[^│\n]*)?(?:\s*│)?\s*$/i;

/**
 * Panel navigation/adjustment/selection footer ending with `· esc to cancel`
 * (e.g. `/export`, `/add-dir`, `/autocompact`, `/effort`).
 * Explicitly excludes tool approval (`tab to amend`) and workspace trust (`Enter to confirm`).
 */
const CLAUDE_PANEL_NAV_ESC_TO_CANCEL_RE =
  /^\s*(?:│\s*)?(?:↑\/↓\s+to\s+navigate|←\/→\s+to\s+(?:switch|adjust)|enter\s+to\s+(?:select|add|save|apply))[^│\n]*·\s*esc\s+to\s+cancel(?:\s*│)?\s*$/i;

/** Standalone `esc to cancel` footer line (e.g. `/fast`). */
const CLAUDE_STANDALONE_ESC_TO_CANCEL_RE = /^\s*(?:│\s*)?esc\s+to\s+cancel(?:\s*│)?\s*$/i;

/** Tabbed Settings panel header row (`Settings  Status   Config   Usage   Stats`, e.g. `/cost`, `/config`, `/status`, `/usage`, `/stats`). */
const CLAUDE_SETTINGS_TAB_HEADER_RE = /^\s*Settings\s+Status\s+Config\s+Usage\s+Stats\s*$/;

const CLAUDE_APPROVAL_AMEND_RE = /\btab\s+to\s+amend\b/i;

/** Active Claude Code `AskUserQuestion` header (`Ask · <header>` or `Ask  <Tab1>   <Tab2>   Submit`). */
const CLAUDE_ASK_USER_QUESTION_HEADER_RE = /^\s*Ask(?:\s+·\s+\S|\s{2,}\S.*\s{2,}Submit\s*$)/;

/**
 * Detect interactive Claude Code TUI panels/modals from real screen chrome and footers,
 * including floating panels drawn above an intact composer (such as `/diff`).
 */
export const hasClaudePanelMarker: (screenText: string) => boolean = createPanelMarkerDetector(
  [
    (line) => CLAUDE_FLOATING_CLOSE_BOX_TOP_RE.test(line),
    (line) => CLAUDE_ESC_TO_CLOSE_FOOTER_RE.test(line),
    (line) => !CLAUDE_APPROVAL_AMEND_RE.test(line) && CLAUDE_PANEL_NAV_ESC_TO_CANCEL_RE.test(line),
    (line) => CLAUDE_STANDALONE_ESC_TO_CANCEL_RE.test(line),
    (line) => CLAUDE_SETTINGS_TAB_HEADER_RE.test(line),
  ],
  {
    excludeComposerInterior: true,
    allowFloatingBoxAboveComposer: true,
    // Active AskUserQuestion dialogs share the `↑/↓ to navigate · … · esc to cancel` footer but must never be treated as closable slash panels (`Esc` cancels the turn).
    exclude: [(line) => CLAUDE_ASK_USER_QUESTION_HEADER_RE.test(line)],
    // Active approval / workspace-trust dialogs (including unclear anchors) must never be reported as closable panels (`Esc` would deny them).
    excludeScreen: hasApprovalDialogOnScreen,
  },
);
