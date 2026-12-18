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

type CodexApprovalPolicy = "on-request" | "never";
type CodexSandboxKind = "read-only" | "workspace-write" | "danger-full-access";
type CodexReviewerKind = "manual" | "auto-review";

const CODEX_SANDBOX_MAP = new Map<string, CodexSandboxKind>([
  ["read-only", "read-only"],
  ["readOnly", "read-only"],
  ["workspace-write", "workspace-write"],
  ["workspaceWrite", "workspace-write"],
  ["danger-full-access", "danger-full-access"],
  ["dangerFullAccess", "danger-full-access"],
]);

const CODEX_APPROVAL_MAP = new Map<string, CodexApprovalPolicy>([
  ["on-request", "on-request"],
  ["never", "never"],
]);

const CODEX_REVIEWER_MAP = new Map<string, CodexReviewerKind>([
  ["user", "manual"],
  ["auto_review", "auto-review"],
  ["guardian_subagent", "auto-review"],
]);

function normalizeCodexSandbox(sandboxPolicy: unknown): CodexSandboxKind | null {
  let raw: string | null = null;
  if (typeof sandboxPolicy === "string") {
    raw = sandboxPolicy.trim();
  } else if (sandboxPolicy && typeof sandboxPolicy === "object" && !Array.isArray(sandboxPolicy)) {
    const typeVal = (sandboxPolicy as Record<string, unknown>).type;
    if (typeof typeVal === "string") raw = typeVal.trim();
  }
  if (!raw) return null;
  return CODEX_SANDBOX_MAP.get(raw) ?? null;
}

function normalizeCodexApproval(approvalPolicy: unknown): CodexApprovalPolicy | null {
  if (typeof approvalPolicy !== "string") return null;
  return CODEX_APPROVAL_MAP.get(approvalPolicy.trim()) ?? null;
}

function normalizeCodexReviewer(approvalsReviewer: unknown): CodexReviewerKind | null {
  if (approvalsReviewer === undefined) return "manual";
  if (typeof approvalsReviewer !== "string") return null;
  return CODEX_REVIEWER_MAP.get(approvalsReviewer.trim()) ?? null;
}

/**
 * Map observed Codex rollout `turn_context` policy fields (`approval_policy`, `sandbox_policy`,
 * optional `approvals_reviewer`) to a Paseo permission mode ID.
 * Only the 4 exact policy combinations resolve to a mode; any other combo or unknown/missing field
 * returns `null` (never guessed or defaulted to `"auto"`).
 */
export function resolveCodexPermissionMode(
  approvalPolicy: unknown,
  sandboxPolicy: unknown,
  approvalsReviewer?: unknown,
): string | null {
  const approval = normalizeCodexApproval(approvalPolicy);
  const sandbox = normalizeCodexSandbox(sandboxPolicy);
  const reviewer = normalizeCodexReviewer(approvalsReviewer);
  if (!approval || !sandbox || !reviewer) return null;

  if (approval === "on-request" && sandbox === "read-only" && reviewer === "manual") return "read-only";
  if (approval === "on-request" && sandbox === "workspace-write" && reviewer === "manual") return "auto";
  if (approval === "on-request" && sandbox === "workspace-write" && reviewer === "auto-review") return "auto-review";
  if (approval === "never" && sandbox === "danger-full-access" && reviewer === "manual") return "full-access";
  return null;
}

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
