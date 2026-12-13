import type { UsageGuardDisableRefusalReason, UsageGuardDisableResult } from "../shared/rpc.js";
import { errorMessage } from "./helpers.js";

export type UsageGuardFixState =
  | { readonly status: "idle" }
  | { readonly status: "fixing" }
  | {
      readonly status: "fixed";
      readonly configPath: string;
      readonly backupPath: string | null;
      readonly created: boolean;
      readonly alreadyDisabled: boolean;
      readonly title: string;
      readonly message: string;
    }
  | {
      readonly status: "refused";
      readonly configPath: string | null;
      readonly reason: UsageGuardDisableRefusalReason | "error";
      readonly title: string;
      readonly message: string;
    };

export const INITIAL_USAGE_GUARD_FIX_STATE: UsageGuardFixState = { status: "idle" };

export function beginUsageGuardFix(): UsageGuardFixState {
  return { status: "fixing" };
}

export function dismissUsageGuardFix(): UsageGuardFixState {
  return INITIAL_USAGE_GUARD_FIX_STATE;
}

export function resolveUsageGuardFixResult(result: UsageGuardDisableResult): UsageGuardFixState {
  if (result.status === "updated") {
    const detail = result.created
      ? `Created ${result.configPath} with daemon.usage.enabled = false.`
      : result.backupPath
        ? `Updated ${result.configPath} (backup saved to ${result.backupPath}).`
        : `Updated ${result.configPath}.`;
    return {
      status: "fixed",
      configPath: result.configPath,
      backupPath: result.backupPath,
      created: result.created,
      alreadyDisabled: false,
      title: "Usage polling disabled — restart Paseo daemon",
      message: `${detail} Restart the Paseo daemon for this setting to take effect.`,
    };
  }
  if (result.status === "already_disabled") {
    return {
      status: "fixed",
      configPath: result.configPath,
      backupPath: null,
      created: false,
      alreadyDisabled: true,
      title: "Usage polling already disabled",
      message: `Usage polling is already disabled in ${result.configPath}. Restart the Paseo daemon if you haven't restarted it since updating config.json.`,
    };
  }
  return {
    status: "refused",
    configPath: result.configPath,
    reason: result.reason,
    title: "Couldn't update Paseo config automatically",
    message: result.message,
  };
}

export function failUsageGuardFix(error: unknown, configPath?: string | null): UsageGuardFixState {
  const target = configPath?.trim() || "your Paseo config.json";
  return {
    status: "refused",
    configPath: configPath?.trim() || null,
    reason: "error",
    title: "Couldn't update Paseo config",
    message: `${errorMessage(error)}. Edit ${target} manually to set "daemon": { "usage": { "enabled": false } }, then restart the Paseo daemon.`,
  };
}

export function usageGuardActionLabel(state: UsageGuardFixState): string {
  if (state.status === "fixing") return "Disabling…";
  if (state.status === "refused") return "Try again";
  return "Disable usage polling";
}
