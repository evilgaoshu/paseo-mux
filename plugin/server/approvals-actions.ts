import { createHash } from "node:crypto";
import type { ProviderPermissionAction } from "@getpaseo/plugin/server/provider";
import type { ApprovalOptionDescriptor } from "../shared/decision.js";
import { hasContiguousIndices, isOptionLabelTruncated } from "./harness/approval-options.js";
import type { ApprovalAllowScope, ApprovalOptionTarget, PendingApproval } from "./harness/types.js";

export const MAX_APPROVAL_DESCRIPTION_CHARS = 2048;
export const PERSISTENT_OPTION_WARNING =
  "Persistent options save permission beyond this session. Check the exact option below before choosing one.";
export const SESSION_OPTION_NOTE =
  "Session options apply for the rest of this session. Check the exact option below before choosing one.";

export const EMPTY_APPROVAL_ACTION_MAP: ReadonlyMap<string, ApprovalOptionTarget> = new Map();
const EMPTY_INDICES: ReadonlySet<number> = new Set();

export interface ApprovalActionPlan {
  readonly actions: ProviderPermissionAction[];
  /** Immutable 1:1 map from secondary option action ID (`allow-opt:...`) to its exact bound target option. */
  readonly actionMap: ReadonlyMap<string, ApprovalOptionTarget>;
  /** 1-based terminal option indices exposed as explicit secondary buttons (`session` / `persistent`). */
  readonly actionableNonOnceIndices: ReadonlySet<number>;
  readonly hasActionableSession: boolean;
  readonly hasActionablePersistent: boolean;
}

/**
 * Deterministic 1:1 action ID binding a card's secondary button to a specific `(entry.id, index, scope, label)`.
 * Format: `allow-opt:<index>:<scope>:<hash8>`.
 */
export function buildOptionActionId(
  entryId: string,
  option: Pick<ApprovalOptionTarget, "index" | "label"> & { readonly scope: "session" | "persistent" },
): string {
  const hash8 = createHash("sha256")
    .update(`${entryId}\0${option.index}\0${option.scope}\0${option.label}`)
    .digest("hex")
    .slice(0, 8);
  return `allow-opt:${option.index}:${option.scope}:${hash8}`;
}

/**
 * Fail-closed gate determining which recognised `session` / `persistent` options on a screen approval card
 * are eligible to be exposed as secondary buttons (before checking full-description budget fit).
 *
 * Returns an empty list whenever ANY safety gate fails:
 * - hook or companion transport (hook cards are strictly one-time Allow / Deny)
 * - truncated dialog or card (`entry.truncated`)
 * - non-`"once"` allow scope (workspace-trust stays `[Trust folder, Deny]`; `"none"` stays `[Deny]`)
 * - options failed structural navigability checks (`entry.optionsNavigable !== true`, non-contiguous indices,
 *   missing or ambiguous cursor)
 * - ANY allow option (`once` / `session` / `persistent`) has a truncated/ellipsized/cut-off label
 */
export function collectActionableNonOnceOptions(
  entry: PendingApproval,
  allowScope: ApprovalAllowScope | undefined,
): ApprovalOptionDescriptor[] {
  if (entry.transport === "hook" || entry.transport === "companion") return [];
  if (entry.truncated) return [];
  if (allowScope !== "once") return [];
  const options = entry.options;
  if (!options || options.length === 0) return [];
  if (entry.optionsNavigable !== true) return [];
  if (!hasContiguousIndices(options)) return [];

  let highlightedCount = 0;
  for (const opt of options) {
    if (opt.highlighted) highlightedCount += 1;
  }
  if (highlightedCount !== 1) return [];

  const candidates: ApprovalOptionDescriptor[] = [];
  for (const opt of options) {
    if (opt.scope === "once" || opt.scope === "session" || opt.scope === "persistent") {
      if (opt.truncated || isOptionLabelTruncated(opt.label)) return [];
    }
    if ((opt.scope === "session" || opt.scope === "persistent") && opt.workspaceTrust !== true) {
      candidates.push(opt);
    }
  }
  return candidates;
}

function secondaryActionLabel(
  opt: ApprovalOptionDescriptor & { readonly scope: "session" | "persistent" },
  counts: { readonly session: number; readonly persistent: number },
): string {
  if (opt.scope === "session") {
    return counts.session > 1 ? `Allow for session (#${opt.index})` : "Allow for session";
  }
  return counts.persistent > 1 ? `Always allow (#${opt.index} · persistent)` : "Always allow (persistent)";
}

/**
 * Build the ordered Paseo `actions` list and immutable `actionMap` for a tool approval card:
 * 1. Primary (`variant: "primary"`, `id: "allow"`): `Allow once` / `Trust folder` / `Allow` (omitted when `"none"`)
 * 2. Secondary (`variant: "secondary"`, `id: "allow-opt:<index>:<scope>:<hash8>"`): recognised `session` / `persistent`
 *    options in terminal order (only when `allowScope === "once"`, non-hook, non-truncated, and passed by caller)
 * 3. Danger (`variant: "danger"`, `id: "deny"`): `Deny`
 */
export function buildToolActionsAndMap(
  entry: PendingApproval,
  allowScope: ApprovalAllowScope | undefined,
  actionableNonOnce: readonly ApprovalOptionDescriptor[],
): ApprovalActionPlan {
  const deny: ProviderPermissionAction = { id: "deny", label: "Deny", behavior: "deny", variant: "danger" };
  if (allowScope === "none") {
    return {
      actions: [deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }
  if (allowScope === "trust") {
    return {
      actions: [{ id: "allow", label: "Trust folder", behavior: "allow", variant: "primary" }, deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }
  if (allowScope !== "once") {
    return {
      actions: [{ id: "allow", label: "Allow", behavior: "allow", variant: "primary" }, deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }

  const primary: ProviderPermissionAction = { id: "allow", label: "Allow once", behavior: "allow", variant: "primary" };
  const allowSecondary =
    actionableNonOnce.length > 0 &&
    entry.transport !== "hook" &&
    entry.transport !== "companion" &&
    !entry.truncated;
  if (!allowSecondary) {
    return {
      actions: [primary, deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }

  const validated: Array<ApprovalOptionDescriptor & { readonly scope: "session" | "persistent" }> = [];
  let sessionCount = 0;
  let persistentCount = 0;
  for (const opt of actionableNonOnce) {
    if ((opt.scope !== "session" && opt.scope !== "persistent") || opt.workspaceTrust === true) continue;
    if (opt.truncated || isOptionLabelTruncated(opt.label)) {
      return {
        actions: [primary, deny],
        actionMap: EMPTY_APPROVAL_ACTION_MAP,
        actionableNonOnceIndices: EMPTY_INDICES,
        hasActionableSession: false,
        hasActionablePersistent: false,
      };
    }
    validated.push(opt as ApprovalOptionDescriptor & { readonly scope: "session" | "persistent" });
    if (opt.scope === "session") sessionCount += 1;
    else persistentCount += 1;
  }

  if (validated.length === 0) {
    return {
      actions: [primary, deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }

  const actionMap = new Map<string, ApprovalOptionTarget>();
  const actionableIndices = new Set<number>();
  const secondaryActions: ProviderPermissionAction[] = [];
  const counts = { session: sessionCount, persistent: persistentCount };

  for (const opt of validated) {
    const id = buildOptionActionId(entry.id, opt);
    const target: ApprovalOptionTarget = Object.freeze({
      index: opt.index,
      label: opt.label,
      scope: opt.scope,
    });
    actionMap.set(id, target);
    actionableIndices.add(opt.index);
    secondaryActions.push({
      id,
      label: secondaryActionLabel(opt, counts),
      behavior: "allow",
      variant: "secondary",
    });
  }

  return {
    actions: [primary, ...secondaryActions, deny],
    actionMap,
    actionableNonOnceIndices: actionableIndices,
    hasActionableSession: sessionCount > 0,
    hasActionablePersistent: persistentCount > 0,
  };
}
