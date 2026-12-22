import { createPanelMarkerDetector } from "../kit/panel-markers.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";
import { hasClaudeQuestionDialogOnScreen } from "./ask-user-question-parse.js";

/** Floating panel box top border with close button (`╭──────...──✕─╮`, e.g. `/diff`). */
const CLAUDE_FLOATING_CLOSE_BOX_TOP_RE = /^\s*╭[─━═]{8,}✕[─━═]*╮\s*$/;

/** Panel footer ending with or containing `esc to close` (e.g. `/cost`, `/diff`, `/config`, `/usage`, `/status`, `/stats`, `/sandbox`, `/skills`, `/workflows`). */
const CLAUDE_ESC_TO_CLOSE_FOOTER_RE =
  /^\s*(?:│\s*)?(?:[^│\n]*·\s*)?esc\s+to\s+close(?:\s*·[^│\n]*)?(?:\s*│)?\s*$/i;

/**
 * Panel navigation/adjustment/selection footer ending with `· esc to cancel`, `· esc to go back`,
 * or `· esc to clear` (e.g. `/export`, `/add-dir`, `/autocompact`, `/effort`, `/config` search/submenus).
 * Explicitly excludes tool approval (`tab to amend`), workspace trust (`Enter to confirm`),
 * and composer draft clear hints (`esc again to clear`).
 */
const CLAUDE_PANEL_NAV_ESC_FOOTER_RE =
  /^\s*(?:│\s*)?(?:(?:↑\/↓|↑|↓)\s+to\s+navigate|←\/→\s+to\s+(?:switch|adjust)|enter\s+to\s+(?:select|add|save|apply))[^│\n]*·\s*esc\s+to\s+(?:cancel|go\s+back|clear)(?:\s*│)?\s*$/i;

/** Standalone `esc to cancel` footer line (e.g. `/fast`). */
const CLAUDE_STANDALONE_ESC_TO_CANCEL_RE = /^\s*(?:│\s*)?esc\s+to\s+cancel(?:\s*│)?\s*$/i;

/** Tabbed Settings panel header row (`Settings  Status   Config   Usage   Stats`, e.g. `/cost`, `/config`, `/status`, `/usage`, `/stats`). */
const CLAUDE_SETTINGS_TAB_HEADER_RE = /^\s*Settings\s+Status\s+Config\s+Usage\s+Stats\s*$/;

const CLAUDE_APPROVAL_AMEND_RE = /\btab\s+to\s+amend\b/i;

/**
 * Detect interactive Claude Code TUI panels/modals from real screen chrome and footers,
 * including floating panels drawn above an intact composer (such as `/diff`).
 */
export const hasClaudePanelMarker: (screenText: string) => boolean = createPanelMarkerDetector(
  [
    (line) => CLAUDE_FLOATING_CLOSE_BOX_TOP_RE.test(line),
    (line) => CLAUDE_ESC_TO_CLOSE_FOOTER_RE.test(line),
    (line) => !CLAUDE_APPROVAL_AMEND_RE.test(line) && CLAUDE_PANEL_NAV_ESC_FOOTER_RE.test(line),
    (line) => CLAUDE_STANDALONE_ESC_TO_CANCEL_RE.test(line),
    (line) => CLAUDE_SETTINGS_TAB_HEADER_RE.test(line),
  ],
  {
    excludeComposerInterior: true,
    allowFloatingBoxAboveComposer: true,
    hasUnborderedComposer: false,
    // Active approval, workspace-trust, and AskUserQuestion dialogs must never be reported as closable panels (`Esc` would deny/cancel them).
    excludeScreen: (screen) => hasApprovalDialogOnScreen(screen) || hasClaudeQuestionDialogOnScreen(screen),
  },
);
