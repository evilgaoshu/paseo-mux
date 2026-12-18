import type { ProviderMode } from "@getpaseo/plugin/server/provider";
import type { PermissionModesSpec } from "../types.js";

/**
 * Permission modes exposed by `mux-codex`, aligned with Paseo's built-in Codex mode IDs plus `read-only`.
 * Mode IDs are part of persisted session configs and must remain stable.
 */
const CODEX_MODES: readonly ProviderMode[] = [
  {
    id: "read-only",
    label: "Read-only",
    description: "Read files without editing or running mutating commands.",
    icon: "Shield",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "auto",
    label: "Default Permissions",
    description: "Edit files and run commands with Codex's default approval flow.",
    icon: "Shield",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "auto-review",
    label: "Auto-review",
    description:
      "Same workspace-write permissions as Default, but eligible `on-request` approvals are routed through the auto-reviewer subagent.",
    icon: "ShieldCheck",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "full-access",
    label: "Full Access",
    description: "Edit files, run commands, and access the network without additional prompts.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

export const CODEX_PERMISSION_MODES: PermissionModesSpec = {
  modes: CODEX_MODES,
  defaultMode: "auto",
};

const CODEX_MODE_ARGS = new Map<string, readonly string[]>([
  ["read-only", ["-a", "on-request", "-s", "read-only"]],
  ["auto", ["-a", "on-request", "-s", "workspace-write"]],
  ["auto-review", ["--approve-for-me"]],
  ["full-access", ["-a", "never", "-s", "danger-full-access"]],
]);

/**
 * Map a Paseo permission mode ID to strictly allowlisted `codex` CLI launch arguments.
 * Empty/undefined returns `[]`; any unrecognized non-empty value throws instead of falling back.
 */
export function codexModeLaunchArgs(mode?: string): string[] {
  if (mode === undefined || mode === null) return [];
  const trimmed = typeof mode === "string" ? mode.trim() : "";
  if (!trimmed) return [];
  const mapped = CODEX_MODE_ARGS.get(trimmed);
  if (!mapped) {
    throw new Error(`Unsupported Codex permission mode: ${trimmed}`);
  }
  return [...mapped];
}
