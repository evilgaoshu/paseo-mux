import { createHash } from "node:crypto";
import type { ProviderPermissionAction } from "@getpaseo/plugin/server/provider";
import type { ApprovalOptionDescriptor } from "../shared/decision.js";
import { hasContiguousIndices, isModeChangingOptionLabel, isOptionLabelTruncated } from "./harness/approval-options.js";
import type { ApprovalAllowScope, ApprovalOptionTarget, PendingApproval } from "./harness/types.js";

export const MAX_APPROVAL_DESCRIPTION_CHARS = 2048;
/**
 * Longest CLI option text shown verbatim on a secondary button. Paseo sets no limit, so this keeps buttons readable on
 * mobile; a longer option is never shortened into a button, it stays read-only in the option list instead.
 */
export const MAX_OPTION_ACTION_LABEL_CHARS = 120;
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
 * Fail-closed gate determining which recognised `session` / `persistent` options on an approval card
 * are eligible to be exposed as secondary buttons (before checking full-description budget fit).
 *
 * Returns an empty list whenever ANY safety gate fails:
 * - companion transport, or subagent hook cards (subagent prompts are strictly one-time Allow / Deny)
 * - truncated dialog or card (`entry.truncated`)
 * - non-`"once"` allow scope (workspace-trust stays `[Trust folder, Deny]`; `"none"` stays `[Deny]`)
 * - options failed structural navigability checks (`entry.optionsNavigable !== true`, non-contiguous indices,
 *   missing or ambiguous cursor)
 * - ANY allow option (`once` / `session` / `persistent`) has a truncated/ellipsized/cut-off label
 *
 * Individual options are left read-only (not offered) when they change the agent's mode or stop it prompting
 * (`modeChange`, re-checked from the label), or when their verbatim text does not fit a button.
 */
export function collectActionableNonOnceOptions(
  entry: PendingApproval,
  allowScope: ApprovalAllowScope | undefined,
): ApprovalOptionDescriptor[] {
  if (entry.transport === "companion") return [];
  if (entry.transport === "hook" && entry.subagent === true) return [];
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
    if (isActionableNonOnceOption(opt)) candidates.push(opt);
  }
  return candidates;
}

/**
 * A recognised non-once option that may become a secondary button: `session` / `persistent`, not workspace trust, not
 * a mode change (flag or label), not truncated, and its verbatim text fits {@link MAX_OPTION_ACTION_LABEL_CHARS} on one line.
 */
export function isActionableNonOnceOption(opt: ApprovalOptionDescriptor): boolean {
  if (opt.scope !== "session" && opt.scope !== "persistent") return false;
  if (opt.workspaceTrust === true || opt.modeChange === true || isModeChangingOptionLabel(opt.label)) return false;
  if (opt.truncated || isOptionLabelTruncated(opt.label)) return false;
  return opt.label.length <= MAX_OPTION_ACTION_LABEL_CHARS && !/[\r\n]/.test(opt.label);
}

/** The CLI's own option text, plus its terminal number only when two buttons would otherwise read the same. */
function secondaryActionLabel(opt: ApprovalOptionDescriptor, duplicateLabels: ReadonlySet<string>): string {
  return duplicateLabels.has(opt.label) ? `${opt.label} (#${opt.index})` : opt.label;
}

/**
 * Build the ordered Paseo `actions` list and immutable `actionMap` for a tool approval card:
 * 1. Primary (`variant: "primary"`, `id: "allow"`): `Allow once` / `Trust folder` / `Allow` (omitted when `"none"`)
 * 2. Secondary (`variant: "secondary"`, `id: "allow-opt:<index>:<scope>:<hash8>"`): recognised narrow `session` /
 *    `persistent` options in terminal order, labelled with the CLI's verbatim option text (only when
 *    `allowScope === "once"`, non-companion, non-subagent hook, non-truncated, and passed by caller; mode changes are
 *    never offered)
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
    entry.transport !== "companion" &&
    !(entry.transport === "hook" && entry.subagent === true) &&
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

  const candidates: Array<ApprovalOptionDescriptor & { readonly scope: "session" | "persistent" }> = [];
  for (const opt of actionableNonOnce) {
    if ((opt.scope === "session" || opt.scope === "persistent") && (opt.truncated || isOptionLabelTruncated(opt.label))) {
      return {
        actions: [primary, deny],
        actionMap: EMPTY_APPROVAL_ACTION_MAP,
        actionableNonOnceIndices: EMPTY_INDICES,
        hasActionableSession: false,
        hasActionablePersistent: false,
      };
    }
    if (isActionableNonOnceOption(opt)) candidates.push(opt as ApprovalOptionDescriptor & { readonly scope: "session" | "persistent" });
  }
  const seenLabels = new Set<string>();
  const duplicateLabels = new Set<string>();
  for (const opt of candidates) {
    if (seenLabels.has(opt.label)) duplicateLabels.add(opt.label);
    seenLabels.add(opt.label);
  }

  const actionMap = new Map<string, ApprovalOptionTarget>();
  const actionableIndices = new Set<number>();
  const secondaryActions: ProviderPermissionAction[] = [];
  let sessionCount = 0;
  let persistentCount = 0;
  for (const opt of candidates) {
    // The budget applies to the label as shown, including any disambiguating terminal number.
    const label = secondaryActionLabel(opt, duplicateLabels);
    if (label.length > MAX_OPTION_ACTION_LABEL_CHARS) continue;
    const id = buildOptionActionId(entry.id, opt);
    const target: ApprovalOptionTarget = Object.freeze({
      index: opt.index,
      label: opt.label,
      scope: opt.scope,
    });
    actionMap.set(id, target);
    actionableIndices.add(opt.index);
    secondaryActions.push({ id, label, behavior: "allow", variant: "secondary" });
    if (opt.scope === "session") sessionCount += 1;
    else persistentCount += 1;
  }

  if (secondaryActions.length === 0) {
    return {
      actions: [primary, deny],
      actionMap: EMPTY_APPROVAL_ACTION_MAP,
      actionableNonOnceIndices: EMPTY_INDICES,
      hasActionableSession: false,
      hasActionablePersistent: false,
    };
  }

  return {
    actions: [primary, ...secondaryActions, deny],
    actionMap,
    actionableNonOnceIndices: actionableIndices,
    hasActionableSession: sessionCount > 0,
    hasActionablePersistent: persistentCount > 0,
  };
}
