import type { ProviderMode } from "@getpaseo/plugin/server/provider";
import type { PermissionModesSpec } from "../types.js";

/**
 * Permission modes exposed by `mux-claude`, mirroring Paseo's built-in Claude mode IDs and metadata.
 * Mode IDs are part of persisted session configs and must remain stable.
 */
const CLAUDE_MODES: readonly ProviderMode[] = [
  {
    id: "plan",
    label: "Plan Mode",
    description: "Analyze the codebase without executing tools or edits",
    icon: "ShieldEllipsis",
    colorTier: "planning",
    permissionTier: "planning",
  },
  {
    id: "default",
    label: "Always Ask",
    description: "Prompts for permission the first time a tool is used",
    icon: "Shield",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "acceptEdits",
    label: "Accept File Edits",
    description: "Automatically approves edit-focused tools without prompting",
    icon: "ShieldPlus",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "auto",
    label: "Auto mode",
    description: "Uses a model classifier to review permission prompts automatically",
    icon: "ShieldCheck",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "bypassPermissions",
    label: "Bypass",
    description: "Skip all permission prompts (use with caution)",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

export const CLAUDE_PERMISSION_MODES: PermissionModesSpec = {
  modes: CLAUDE_MODES,
  defaultMode: "default",
};

const CLAUDE_MODE_ARGS = new Map<string, readonly string[]>([
  ["plan", ["--permission-mode", "plan"]],
  ["default", ["--permission-mode", "default"]],
  ["acceptEdits", ["--permission-mode", "acceptEdits"]],
  ["auto", ["--permission-mode", "auto"]],
  ["bypassPermissions", ["--permission-mode", "bypassPermissions"]],
]);

const CLAUDE_OBSERVED_MODES = new Map<string, string>([
  ["plan", "plan"],
  ["default", "default"],
  ["manual", "default"],
  ["acceptEdits", "acceptEdits"],
  ["auto", "auto"],
  ["bypassPermissions", "bypassPermissions"],
]);

/**
 * Normalize a raw Claude Code transcript `permissionMode` value to a Paseo mode ID.
 * `"manual"` maps to `"default"` (verified alias in Claude Code 2.1.345).
 * Any unrecognized value or non-string returns `null` (unknown, never guessed or defaulted).
 */
export function normalizeClaudePermissionMode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return CLAUDE_OBSERVED_MODES.get(trimmed) ?? null;
}

/**
 * Map a Paseo permission mode ID to strictly allowlisted `claude` CLI launch arguments.
 * Empty/undefined returns `[]`; any unrecognized non-empty value throws instead of falling back.
 */
export function claudeModeLaunchArgs(mode?: string): string[] {
  if (mode === undefined || mode === null) return [];
  const trimmed = typeof mode === "string" ? mode.trim() : "";
  if (!trimmed) return [];
  const mapped = CLAUDE_MODE_ARGS.get(trimmed);
  if (!mapped) {
    throw new Error(`Unsupported Claude Code permission mode: ${trimmed}`);
  }
  return [...mapped];
}
