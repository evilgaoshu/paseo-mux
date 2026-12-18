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

const CODEX_ACTIVE_PROFILE_MAP = new Map<string, CodexSandboxKind>([
  [":read-only", "read-only"],
  [":workspace", "workspace-write"],
  [":danger-full-access", "danger-full-access"],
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

const PROTECTED_WORKSPACE_SUBPATHS = [".git", ".agents", ".codex", ".aws"] as const;
const PROTECTED_WORKSPACE_SUBPATH_SET = new Set<string>(PROTECTED_WORKSPACE_SUBPATHS);

const SHARED_WORKSPACE_TOKENS = ["special:root:read", "special:slash_tmp:write", "special:tmpdir:write"] as const;
const MATERIALIZED_WORKSPACE_TOKENS = new Set<string>([
  ...SHARED_WORKSPACE_TOKENS,
  "mat:cwd:write",
  ...PROTECTED_WORKSPACE_SUBPATHS.map((subpath) => `mat:sub:${subpath}`),
]);
const TEMPLATE_WORKSPACE_TOKENS = new Set<string>([
  ...SHARED_WORKSPACE_TOKENS,
  "tpl:project_roots:write",
  ...PROTECTED_WORKSPACE_SUBPATHS.map((subpath) => `tpl:sub:${subpath}`),
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFalseOrUndefined(value: unknown): boolean {
  return value === undefined || value === false;
}

function isEmptyArrayOrUndefined(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

function hasOwnDefined(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined;
}

function normalizeComparablePath(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const unified = value.replace(/\\/g, "/");
  if (/^\/+$/.test(unified)) return "/";
  const stripped = unified.replace(/\/+$/, "");
  if (/^[A-Za-z]:$/.test(stripped)) return `${stripped}/`;
  return stripped;
}

function joinNormalizedPath(base: string, child: string): string {
  return base.endsWith("/") ? `${base}${child}` : `${base}/${child}`;
}

function normalizeLegacyCodexSandbox(sandboxPolicy: unknown): CodexSandboxKind | null {
  if (typeof sandboxPolicy === "string") {
    return CODEX_SANDBOX_MAP.get(sandboxPolicy.trim()) ?? null;
  }
  if (!isPlainRecord(sandboxPolicy)) return null;
  if (typeof sandboxPolicy.type !== "string") return null;
  const kind = CODEX_SANDBOX_MAP.get(sandboxPolicy.type.trim()) ?? null;
  if (!kind) return null;

  if (kind === "read-only") {
    if (!isFalseOrUndefined(sandboxPolicy.network_access) || !isFalseOrUndefined(sandboxPolicy.networkAccess)) {
      return null;
    }
    return kind;
  }

  if (kind === "workspace-write") {
    if (
      !isFalseOrUndefined(sandboxPolicy.network_access) ||
      !isFalseOrUndefined(sandboxPolicy.networkAccess) ||
      !isEmptyArrayOrUndefined(sandboxPolicy.writable_roots) ||
      !isEmptyArrayOrUndefined(sandboxPolicy.writableRoots) ||
      !isFalseOrUndefined(sandboxPolicy.exclude_tmpdir_env_var) ||
      !isFalseOrUndefined(sandboxPolicy.excludeTmpdirEnvVar) ||
      !isFalseOrUndefined(sandboxPolicy.exclude_slash_tmp) ||
      !isFalseOrUndefined(sandboxPolicy.excludeSlashTmp)
    ) {
      return null;
    }
    return kind;
  }

  return kind;
}

function normalizeActivePermissionProfile(activeProfile: unknown): CodexSandboxKind | null {
  if (!isPlainRecord(activeProfile)) return null;
  if (activeProfile.extends !== undefined) return null;
  if (typeof activeProfile.id !== "string") return null;
  return CODEX_ACTIVE_PROFILE_MAP.get(activeProfile.id.trim()) ?? null;
}

function hasNoExtraSpecialFields(value: Record<string, unknown>, allowSubpath = false): boolean {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue;
    if (key === "kind") continue;
    if (allowSubpath && key === "subpath") continue;
    return false;
  }
  return true;
}

function isCanonicalReadOnlyEntry(entry: unknown): boolean {
  if (!isPlainRecord(entry)) return false;
  if (entry.access !== "read" || entry.missing_path_behavior !== undefined) return false;
  if (!isPlainRecord(entry.path) || entry.path.type !== "special") return false;
  const value = entry.path.value;
  return isPlainRecord(value) && value.kind === "root" && hasNoExtraSpecialFields(value);
}

function classifyWorkspaceEntry(
  entry: unknown,
  normalizedCwd: string | null,
  protectedPaths: ReadonlyMap<string, string> | null,
): string | null {
  if (!isPlainRecord(entry)) return null;
  const { path, access, missing_path_behavior: missingBehavior } = entry;
  if (!isPlainRecord(path)) return null;

  if (path.type === "special") {
    const value = path.value;
    if (!isPlainRecord(value) || typeof value.kind !== "string") return null;

    if (value.kind === "root") {
      return access === "read" && missingBehavior === undefined && hasNoExtraSpecialFields(value)
        ? "special:root:read"
        : null;
    }
    if (value.kind === "slash_tmp") {
      return access === "write" && missingBehavior === undefined && hasNoExtraSpecialFields(value)
        ? "special:slash_tmp:write"
        : null;
    }
    if (value.kind === "tmpdir") {
      return access === "write" && missingBehavior === undefined && hasNoExtraSpecialFields(value)
        ? "special:tmpdir:write"
        : null;
    }
    if (value.kind === "project_roots") {
      if (!hasNoExtraSpecialFields(value, true)) return null;
      if (value.subpath === undefined) {
        return access === "write" && missingBehavior === undefined ? "tpl:project_roots:write" : null;
      }
      if (
        typeof value.subpath === "string" &&
        PROTECTED_WORKSPACE_SUBPATH_SET.has(value.subpath) &&
        access === "read" &&
        missingBehavior === "skip"
      ) {
        return `tpl:sub:${value.subpath}`;
      }
      return null;
    }
    return null;
  }

  if (path.type === "path") {
    if (!normalizedCwd || !protectedPaths) return null;
    const entryPath = normalizeComparablePath(path.path);
    if (!entryPath) return null;
    if (entryPath === normalizedCwd && access === "write" && missingBehavior === undefined) {
      return "mat:cwd:write";
    }
    const subpath = protectedPaths.get(entryPath);
    if (subpath && access === "read" && missingBehavior === "skip") {
      return `mat:sub:${subpath}`;
    }
    return null;
  }

  return null;
}

function matchesExactTokenSet(tokens: ReadonlySet<string>, expected: ReadonlySet<string>): boolean {
  if (tokens.size !== expected.size) return false;
  for (const token of expected) {
    if (!tokens.has(token)) return false;
  }
  return true;
}

function classifyCodexPermissionProfile(profile: unknown, cwd: unknown): CodexSandboxKind | null {
  if (!isPlainRecord(profile) || typeof profile.type !== "string") return null;

  if (profile.type === "disabled") {
    return "danger-full-access";
  }

  if (profile.type !== "managed") {
    return null;
  }

  if (profile.network !== "restricted") return null;

  const fs = profile.file_system;
  if (!isPlainRecord(fs) || fs.type !== "restricted") return null;
  if (fs.glob_scan_max_depth !== undefined) return null;
  if (!Array.isArray(fs.entries)) return null;

  if (fs.entries.length === 1) {
    return isCanonicalReadOnlyEntry(fs.entries[0]) ? "read-only" : null;
  }

  if (fs.entries.length !== MATERIALIZED_WORKSPACE_TOKENS.size) {
    return null;
  }

  const normalizedCwd = normalizeComparablePath(cwd);
  const protectedPaths = normalizedCwd
    ? new Map<string, string>(
        PROTECTED_WORKSPACE_SUBPATHS.map((subpath) => [joinNormalizedPath(normalizedCwd, subpath), subpath]),
      )
    : null;

  const tokens = new Set<string>();
  for (const entry of fs.entries) {
    const token = classifyWorkspaceEntry(entry, normalizedCwd, protectedPaths);
    if (!token || tokens.has(token)) return null;
    tokens.add(token);
  }

  if (
    matchesExactTokenSet(tokens, MATERIALIZED_WORKSPACE_TOKENS) ||
    matchesExactTokenSet(tokens, TEMPLATE_WORKSPACE_TOKENS)
  ) {
    return "workspace-write";
  }

  return null;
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

function mapCodexPolicyTuple(
  approval: CodexApprovalPolicy | null,
  sandbox: CodexSandboxKind | null,
  reviewer: CodexReviewerKind | null,
): string | null {
  if (!approval || !sandbox || !reviewer) return null;
  if (approval === "on-request" && sandbox === "read-only" && reviewer === "manual") return "read-only";
  if (approval === "on-request" && sandbox === "workspace-write" && reviewer === "manual") return "auto";
  if (approval === "on-request" && sandbox === "workspace-write" && reviewer === "auto-review") return "auto-review";
  if (approval === "never" && sandbox === "danger-full-access" && reviewer === "manual") return "full-access";
  return null;
}

/**
 * Resolve the live Codex permission mode from a rollout `turn_context` payload or
 * `event_msg` (`thread_settings_applied`) `thread_settings` object.
 *
 * Returns:
 * - `undefined` when no permission/policy fields are present (leaving prior mode untouched),
 * - one of the 4 canonical mode IDs (`read-only`, `auto`, `auto-review`, `full-access`), or
 * - `null` when permission/policy fields are present but unrecognized, customized, or malformed.
 *
 * For Codex >= 0.170 records containing `permission_profile`, `permission_profile` is authoritative
 * (never falling back to the lossy compat `sandbox_policy` projection). Legacy pre-0.170 records
 * without `permission_profile` resolve from `sandbox_policy` only when neither `active_permission_profile`
 * nor `file_system_sandbox_policy` is present.
 */
export function resolveCodexPermissionFromRecord(payload: Record<string, unknown>): string | null | undefined {
  const hasPermissionProfile = hasOwnDefined(payload, "permission_profile");
  const hasActiveProfile = hasOwnDefined(payload, "active_permission_profile");
  const hasApprovalPolicy = hasOwnDefined(payload, "approval_policy");
  const hasSandboxPolicy = hasOwnDefined(payload, "sandbox_policy");
  const hasFsSandboxPolicy = hasOwnDefined(payload, "file_system_sandbox_policy");
  const hasApprovalsReviewer = hasOwnDefined(payload, "approvals_reviewer");

  if (
    !hasPermissionProfile &&
    !hasActiveProfile &&
    !hasApprovalPolicy &&
    !hasSandboxPolicy &&
    !hasFsSandboxPolicy &&
    !hasApprovalsReviewer
  ) {
    return undefined;
  }

  const approval = normalizeCodexApproval(payload.approval_policy);
  const reviewer = normalizeCodexReviewer(payload.approvals_reviewer);
  if (!approval || !reviewer) return null;

  if (hasPermissionProfile) {
    const sandbox = classifyCodexPermissionProfile(payload.permission_profile, payload.cwd);
    if (!sandbox) return null;
    if (hasActiveProfile) {
      const activeSandbox = normalizeActivePermissionProfile(payload.active_permission_profile);
      if (!activeSandbox || activeSandbox !== sandbox) return null;
    }
    return mapCodexPolicyTuple(approval, sandbox, reviewer);
  }

  // Legacy pre-0.170 path: reject if modern profile metadata or custom file_system_sandbox_policy is attached.
  if (hasActiveProfile || hasFsSandboxPolicy) return null;
  const sandbox = normalizeLegacyCodexSandbox(payload.sandbox_policy);
  return mapCodexPolicyTuple(approval, sandbox, reviewer);
}

/**
 * Map observed legacy Codex rollout `turn_context` policy fields (`approval_policy`, `sandbox_policy`,
 * optional `approvals_reviewer`) to a Paseo permission mode ID.
 * Only the 4 exact policy combinations resolve to a mode; any other combo or unknown/missing field
 * returns `null` (never guessed or defaulted to `"auto"`).
 */
export function resolveCodexPermissionMode(
  approvalPolicy: unknown,
  sandboxPolicy: unknown,
  approvalsReviewer?: unknown,
): string | null {
  return (
    resolveCodexPermissionFromRecord({
      approval_policy: approvalPolicy,
      sandbox_policy: sandboxPolicy,
      ...(approvalsReviewer !== undefined ? { approvals_reviewer: approvalsReviewer } : {}),
    }) ?? null
  );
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
