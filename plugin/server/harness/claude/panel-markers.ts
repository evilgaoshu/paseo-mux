import { stripAnsi } from "../../backend/shell-quote.js";
import { createPanelMarkerDetector, visiblePanelLines } from "../kit/panel-markers.js";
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

/** Footer of the `/resume` session preview (`Enter` there resumes the session), also when wrapped after `esc to`. */
const CLAUDE_RESUME_PREVIEW_FOOTER_RE = /^\s*enter\s+to\s+resume\s+·\s+esc\s+to\b/i;
/** Heading of the `/resume` picker, with its position counter when the list does not fit. */
const CLAUDE_RESUME_HEADER_RE = /^\s*Resume session(?:\s+\(\d+ of \d+\))?\s*$/i;
/** Search row of that picker, plain or inside its own box. */
const CLAUDE_PICKER_SEARCH_ROW_RE = /^\s*(?:│\s*)?⌕\s/;
/** A composer border. The picker replaces the composer, so none is drawn below its search row. */
const CLAUDE_COMPOSER_RULE_RE = /^\s*[─━]{8,}/;

/**
 * The `/resume` picker itself. A narrow pane wraps or cuts its footer, so it is recognised by the heading with the
 * search row right under it. The same rows quoted in the transcript or typed into the composer have a composer below.
 */
function hasResumePickerRows(screenText: string): boolean {
  const lines = visiblePanelLines(screenText, 0);
  const header = lines.findLastIndex((line) => CLAUDE_RESUME_HEADER_RE.test(line));
  if (header === -1) return false;
  const below = lines.slice(header + 1);
  return (
    below.slice(0, 2).some((line) => CLAUDE_PICKER_SEARCH_ROW_RE.test(line)) &&
    !below.some((line) => CLAUDE_COMPOSER_RULE_RE.test(line))
  );
}

/** Active approval, workspace-trust and AskUserQuestion dialogs are never closable panels (`Esc` would deny them). */
function hasBlockingDialog(screenText: string): boolean {
  return hasApprovalDialogOnScreen(screenText) || hasClaudeQuestionDialogOnScreen(screenText);
}

const hasClaudePanelChrome = createPanelMarkerDetector(
  [
    (line) => CLAUDE_FLOATING_CLOSE_BOX_TOP_RE.test(line),
    (line) => CLAUDE_ESC_TO_CLOSE_FOOTER_RE.test(line),
    (line) => !CLAUDE_APPROVAL_AMEND_RE.test(line) && CLAUDE_PANEL_NAV_ESC_FOOTER_RE.test(line),
    (line) => CLAUDE_STANDALONE_ESC_TO_CANCEL_RE.test(line),
    (line) => CLAUDE_SETTINGS_TAB_HEADER_RE.test(line),
    (line) => CLAUDE_RESUME_PREVIEW_FOOTER_RE.test(line),
  ],
  {
    excludeComposerInterior: true,
    allowFloatingBoxAboveComposer: true,
    hasUnborderedComposer: false,
    excludeScreen: hasBlockingDialog,
  },
);

/**
 * Detect interactive Claude Code TUI panels/modals from real screen chrome and footers,
 * including floating panels drawn above an intact composer (such as `/diff`).
 */
export function hasClaudePanelMarker(screenText: string): boolean {
  if (hasClaudePanelChrome(screenText)) return true;
  if (!hasResumePickerRows(screenText)) return false;
  return !hasBlockingDialog(stripAnsi(screenText));
}
