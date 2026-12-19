import type { ProviderMode } from "@getpaseo/plugin/server/provider";
import type { PermissionModesSpec } from "../types.js";

/**
 * Permission modes exposed by `mux-agy`, aligned with `agy --mode` (`plan`, `accept-edits`, `auto`)
 * plus `--dangerously-skip-permissions` (`full-access`) and Paseo's built-in Antigravity provider tiers.
 * Mode IDs are part of persisted session configs and must remain stable.
 */
const AGY_MODES: readonly ProviderMode[] = [
  {
    id: "plan",
    label: "Plan Mode",
    description: "Research and plan with approval required before edits or commands.",
    icon: "ShieldEllipsis",
    colorTier: "planning",
    permissionTier: "safe",
  },
  {
    id: "accept-edits",
    label: "Accept File Edits",
    description: "Auto-approve file edits while still asking before commands.",
    icon: "ShieldPlus",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "auto",
    label: "Auto mode",
    description: "Auto-approve file edits and safe commands.",
    icon: "ShieldAlert",
    permissionTier: "dangerous",
    isUnattended: false,
  },
  {
    id: "full-access",
    label: "Full Access",
    description: "Auto-approve all tool permission requests without prompting (use with caution).",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

export const AGY_PERMISSION_MODES: PermissionModesSpec = {
  modes: AGY_MODES,
  defaultMode: "auto",
};

const AGY_MODE_ARGS = new Map<string, readonly string[]>([
  ["plan", ["--mode", "plan"]],
  ["accept-edits", ["--mode", "accept-edits"]],
  ["auto", ["--mode", "auto"]],
  ["full-access", ["--dangerously-skip-permissions"]],
]);

/**
 * Map a Paseo permission mode ID to strictly allowlisted `agy` CLI launch arguments.
 * Empty/undefined returns `[]`; any unrecognized non-empty value throws instead of falling back.
 */
export function agyModeLaunchArgs(mode?: string): string[] {
  if (mode === undefined || mode === null) return [];
  const trimmed = typeof mode === "string" ? mode.trim() : "";
  if (!trimmed) return [];
  const mapped = AGY_MODE_ARGS.get(trimmed);
  if (!mapped) {
    throw new Error(`Unsupported Antigravity permission mode: ${trimmed}`);
  }
  return [...mapped];
}
