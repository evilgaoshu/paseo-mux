import { createPanelMarkerDetector } from "../kit/panel-markers.js";
import { parseDialog } from "../tui-approval-dialog.js";

/** Pi selector/panel footer ending with `Escape/Ctrl+C to cancel` or `escape/ctrl+c close` (e.g. `/model`, `/thinking`, `/settings`, `/mcp`, `/trust`). */
const PI_ESCAPE_CTRL_C_FOOTER_RE =
  /^\s*(?:[^\n]*(?:·\s*|\s{2,}))?escape\/ctrl\+c\s+(?:to\s+)?(?:cancel|close)\s*$/i;

/** Pi model/thinking selector footer (`Enter to select · Ctrl+S to set as default ...`, e.g. `/model`, `/thinking`). */
const PI_CTRL_S_DEFAULT_FOOTER_RE = /^\s*Enter\s+to\s+select\s*·\s*Ctrl\+S\s+to\s+set\s+as\s+default\b/i;

/** Pi settings/resume panel search and scope footers (`/settings`, `/resume`). */
const PI_SEARCH_SETTINGS_FOOTER_RE = /^\s*Type\s+to\s+search\s*·\s*enter\/space\s+to\s+change\b/i;
const PI_RESUME_SCOPE_FOOTER_RE = /^\s*tab\s+scope\s*·\s*ctrl\+s\s+sort\b/i;

/** Exclude startup workspace-trust and approval dialogs so they stay distinct from slash panels. */
const PI_TRUST_PROMPT_EXCLUDE_RE = /\btrust\s+project\s+folder\?/i;
const PI_APPROVAL_EXCLUDE_RE = /\bdo\s+you\s+want\s+to\s+allow\b/i;

/**
 * Detect interactive Pi TUI selector panels on fallback screen reads (when the Pi companion socket
 * is unavailable), distinguishing them from editor drafts inside the same `───` borders.
 */
export const hasPiPanelMarker: (screenText: string) => boolean = createPanelMarkerDetector(
  [
    (line) => PI_ESCAPE_CTRL_C_FOOTER_RE.test(line),
    (line) => PI_CTRL_S_DEFAULT_FOOTER_RE.test(line),
    (line) => PI_SEARCH_SETTINGS_FOOTER_RE.test(line),
    (line) => PI_RESUME_SCOPE_FOOTER_RE.test(line),
  ],
  {
    exclude: [
      (line) => PI_TRUST_PROMPT_EXCLUDE_RE.test(line),
      (line) => PI_APPROVAL_EXCLUDE_RE.test(line),
    ],
    excludeScreen: (plain) => parseDialog(plain, "Pi", "pi").key !== null,
  },
);
