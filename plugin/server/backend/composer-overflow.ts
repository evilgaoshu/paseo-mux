/**
 * The rules of an input box whose text scrolled inside it (`─── ↑ N more ───`). Shared by the prompt guard and the tmux
 * status classifier, which cannot import each other. Kept apart from `HORIZONTAL_RULE_RE`: dialog detection must not
 * take these for a box border.
 */
export const TOP_OVERFLOW_RULE_RE = /^(\s*)[─━═]{2,}\s*↑\s*(\d+)\s+more(?:\s+lines?)?\s*[─━═]{2,}\s*$/;
export const BOTTOM_OVERFLOW_RULE_RE = /^(\s*)[─━═]{2,}\s*↓\s*(\d+)\s+more(?:\s+lines?)?\s*[─━═]{2,}\s*$/;
