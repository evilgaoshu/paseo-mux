import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import * as reactQuery from "@tanstack/react-query";
import { muxUsageGuardDisableRpc, type PaseoUsageGuard, type UsageGuardDisableResult } from "../../shared/rpc.js";
import { OVERVIEW_QUERY_KEY, usageGuardBanner } from "../helpers.js";
import {
  beginUsageGuardFix,
  dismissUsageGuardFix,
  failUsageGuardFix,
  INITIAL_USAGE_GUARD_FIX_STATE,
  resolveUsageGuardFixResult,
  usageGuardActionLabel,
  type UsageGuardFixState,
} from "../usage-guard.js";
import { Banner, Button } from "./primitives.js";
import type { Styles, Theme } from "./styles.js";

export interface UsageGuardFixController {
  readonly state: UsageGuardFixState;
  readonly fix: () => Promise<void>;
  readonly dismiss: () => void;
}

function useOptionalQueryClient(): { invalidateQueries?: (filters: { queryKey: readonly unknown[] }) => unknown } | null {
  const hook = "useQueryClient" in reactQuery ? (reactQuery as Record<string, unknown>).useQueryClient : undefined;
  return typeof hook === "function"
    ? (hook as () => { invalidateQueries?: (filters: { queryKey: readonly unknown[] }) => unknown })()
    : null;
}

/**
 * Calls `mux.usage-guard.disable` ONLY when `fix()` is explicitly invoked by a user click.
 * Never runs automatically on mount or render.
 */
export function useDisableUsagePolling(options?: {
  configPath?: string | null;
  onUpdated?: (result: UsageGuardDisableResult) => void;
}): UsageGuardFixController {
  const disableUsagePolling = useRpc(muxUsageGuardDisableRpc);
  const queryClient = useOptionalQueryClient();
  const [state, setState] = useState<UsageGuardFixState>(INITIAL_USAGE_GUARD_FIX_STATE);
  const configPath = options?.configPath;
  const onUpdated = options?.onUpdated;

  const fix = useCallback(async () => {
    if (state.status === "fixing") return;
    setState(beginUsageGuardFix());
    try {
      const result = await disableUsagePolling({});
      setState(resolveUsageGuardFixResult(result));
      if (result.status === "updated" || result.status === "already_disabled") {
        void queryClient?.invalidateQueries?.({ queryKey: OVERVIEW_QUERY_KEY });
        onUpdated?.(result);
      }
    } catch (error) {
      setState(failUsageGuardFix(error, configPath));
    }
  }, [state.status, disableUsagePolling, queryClient, onUpdated, configPath]);

  const dismiss = useCallback(() => {
    setState(dismissUsageGuardFix());
  }, []);

  return { state, fix, dismiss };
}

export function UsageGuardBannerView({
  guard,
  fixState,
  onFix,
  onDismiss,
  styles,
  theme,
}: {
  guard: PaseoUsageGuard | undefined;
  fixState: UsageGuardFixState;
  onFix(): void;
  onDismiss(): void;
  styles: Styles;
  theme: Theme;
}) {
  if (fixState.status === "fixed") {
    return (
      <Banner
        tone="success"
        title={fixState.title}
        styles={styles}
        theme={theme}
        action={
          <Button
            kind="outline"
            label="Dismiss"
            accessibilityLabel="Dismiss Paseo usage polling notice"
            onPress={onDismiss}
            styles={styles}
          />
        }
      >
        {fixState.message}
      </Banner>
    );
  }

  const notice = usageGuardBanner(guard);
  if (fixState.status === "refused") {
    return (
      <Banner
        tone="danger"
        title={fixState.title}
        styles={styles}
        theme={theme}
        action={
          <Button
            kind="secondary"
            label={usageGuardActionLabel(fixState)}
            accessibilityLabel="Retry disabling Paseo daemon usage polling"
            onPress={onFix}
            styles={styles}
          />
        }
      >
        {fixState.message}
      </Banner>
    );
  }

  if (!notice) return null;
  const fixing = fixState.status === "fixing";
  return (
    <Banner
      tone="warning"
      styles={styles}
      theme={theme}
      action={
        <Button
          kind="primary"
          label={usageGuardActionLabel(fixState)}
          accessibilityLabel={fixing ? "Disabling Paseo daemon usage polling" : "Disable Paseo daemon usage polling"}
          disabled={fixing}
          onPress={onFix}
          styles={styles}
        />
      }
    >
      {notice}
    </Banner>
  );
}

export function UsageGuardBanner({
  guard,
  styles,
  theme,
}: {
  guard: PaseoUsageGuard | undefined;
  styles: Styles;
  theme: Theme;
}) {
  const controller = useDisableUsagePolling({ configPath: guard?.configPath });
  return (
    <UsageGuardBannerView
      guard={guard}
      fixState={controller.state}
      onFix={() => void controller.fix()}
      onDismiss={controller.dismiss}
      styles={styles}
      theme={theme}
    />
  );
}

export function UsageGuardSettingsAlert({
  guard,
  fixState,
  onFix,
  onDismiss,
  styles,
  theme,
  warningStyle,
}: {
  guard: PaseoUsageGuard | undefined;
  fixState: UsageGuardFixState;
  onFix(): void;
  onDismiss(): void;
  styles: Styles;
  theme: Theme;
  warningStyle: { color: string };
}) {
  if (fixState.status === "fixed") {
    return (
      <Banner
        tone="success"
        title={fixState.title}
        styles={styles}
        theme={theme}
        action={
          <Button
            kind="outline"
            label="Dismiss"
            accessibilityLabel="Dismiss Paseo usage polling notice"
            onPress={onDismiss}
            styles={styles}
          />
        }
      >
        {fixState.message}
      </Banner>
    );
  }

  const notice = usageGuardBanner(guard);
  if (!notice && fixState.status !== "refused") return null;

  if (fixState.status === "refused") {
    return (
      <View style={styles.stackTight}>
        {notice ? (
          <Text accessibilityRole="alert" style={warningStyle}>
            {notice}
          </Text>
        ) : null}
        <Banner
          tone="danger"
          title={fixState.title}
          styles={styles}
          theme={theme}
          action={
            <Button
              kind="secondary"
              label={usageGuardActionLabel(fixState)}
              accessibilityLabel="Retry disabling Paseo daemon usage polling"
              onPress={onFix}
              styles={styles}
            />
          }
        >
          {fixState.message}
        </Banner>
      </View>
    );
  }

  const fixing = fixState.status === "fixing";
  return (
    <View style={styles.stackTight}>
      <Text accessibilityRole="alert" style={warningStyle}>
        {notice}
      </Text>
      <View style={styles.actions}>
        <Button
          kind="primary"
          label={usageGuardActionLabel(fixState)}
          accessibilityLabel={fixing ? "Disabling Paseo daemon usage polling" : "Disable Paseo daemon usage polling"}
          disabled={fixing}
          onPress={onFix}
          styles={styles}
        />
      </View>
    </View>
  );
}

export function UsageGuardHealthAction({
  canDisable,
  fixState,
  onFix,
  styles,
  dangerStyle,
}: {
  canDisable: boolean;
  fixState: UsageGuardFixState;
  onFix(): void;
  styles: Styles;
  dangerStyle: { color: string };
}) {
  if (fixState.status === "fixed") {
    return (
      <Text style={styles.muted} selectable>
        {fixState.message}
      </Text>
    );
  }
  if (fixState.status === "refused") {
    return (
      <View style={styles.stackTight}>
        <Text accessibilityRole="alert" style={dangerStyle} selectable>
          {fixState.message}
        </Text>
        {canDisable ? (
          <View style={styles.actions}>
            <Button
              kind="secondary"
              label={usageGuardActionLabel(fixState)}
              accessibilityLabel="Retry disabling Paseo daemon usage polling"
              onPress={onFix}
              styles={styles}
            />
          </View>
        ) : null}
      </View>
    );
  }
  if (!canDisable) return null;
  const fixing = fixState.status === "fixing";
  return (
    <View style={styles.actions}>
      <Button
        kind="secondary"
        label={usageGuardActionLabel(fixState)}
        accessibilityLabel={fixing ? "Disabling Paseo daemon usage polling" : "Disable Paseo daemon usage polling"}
        disabled={fixing}
        onPress={onFix}
        styles={styles}
      />
    </View>
  );
}
