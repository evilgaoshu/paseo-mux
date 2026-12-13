import { useCallback, useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, SettingsAction, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { muxDiagnosticsRpc, type Diagnostics, type PaseoUsageGuard } from "../shared/rpc.js";
import { buildHealthCheckReport } from "./health-check.js";
import { diagnosticsText, errorMessage } from "./helpers.js";
import { HealthCheckResults } from "./settings-health-check.js";
import { useInstallCompanion } from "./ui/hooks.js";
import { paletteFor, useStyles } from "./ui/styles.js";
import { useDisableUsagePolling, UsageGuardSettingsAlert } from "./ui/usage-guard-banner.js";

/** On-demand health check and bug-report data: fetched from the daemon only on press, never auto-run or polled. */
export function CopyDiagnostics({ theme, compact }: { theme: PluginSurfaceProps["theme"]; compact: boolean }) {
  const fetchDiagnostics = useRpc(muxDiagnosticsRpc);
  const install = useInstallCompanion();
  const styles = useStyles(theme, compact);
  const [state, setState] = useState<{ status: "idle" | "busy" | "copied" } | { status: "failed"; error: string; text?: string }>({ status: "idle" });
  const [checkState, setCheckState] = useState<{ status: "idle" | "busy" } | { status: "failed"; error: string }>({ status: "idle" });
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const [usageGuard, setUsageGuard] = useState<PaseoUsageGuard | undefined>(undefined);
  const [confirmReplaceAgent, setConfirmReplaceAgent] = useState<string | null>(null);
  const [copiedHookAgent, setCopiedHookAgent] = useState<string | null>(null);
  const [hookCopyError, setHookCopyError] = useState<string | null>(null);
  const palette = paletteFor(theme);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  const fg = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const danger = useMemo(() => ({ color: palette.statusDanger }), [palette.statusDanger]);
  const warning = useMemo(() => ({ color: palette.statusWarning }), [palette.statusWarning]);

  useEffect(() => {
    if (!copiedHookAgent) return;
    const timer = setTimeout(() => setCopiedHookAgent(null), 2000);
    return () => clearTimeout(timer);
  }, [copiedHookAgent]);

  const busy = state.status === "busy" || checkState.status === "busy";

  const runCheck = useCallback(async () => {
    setCheckState({ status: "busy" });
    setHookCopyError(null);
    setCopiedHookAgent(null);
    try {
      const result = await fetchDiagnostics({});
      setDiagnostics(result);
      setUsageGuard(result.paseoUsageGuard);
      setCheckState({ status: "idle" });
    } catch (error) {
      setCheckState({ status: "failed", error: errorMessage(error) });
    }
  }, [fetchDiagnostics]);

  const copy = useCallback(async () => {
    setState({ status: "busy" });
    let text: string;
    try {
      const result = await fetchDiagnostics({});
      setDiagnostics(result);
      setUsageGuard(result.paseoUsageGuard);
      text = diagnosticsText(result);
    } catch (error) {
      setState({ status: "failed", error: errorMessage(error) });
      return;
    }
    try {
      await copyText(text);
      setState({ status: "copied" });
    } catch (error) {
      // No clipboard on this client: show the text so it can be selected by hand.
      setState({ status: "failed", error: `Couldn't copy (${errorMessage(error)}). Select the text below and copy it.`, text });
    }
  }, [fetchDiagnostics]);

  const refreshAfterCompanion = useCallback(() => {
    void Promise.resolve(fetchDiagnostics({})).then(
      (result) => {
        setDiagnostics(result);
        setUsageGuard(result.paseoUsageGuard);
      },
      () => undefined,
    );
  }, [fetchDiagnostics]);

  const onInstallCompanion = useCallback(() => {
    if (install.isPending) return;
    install.mutate("install", { onSuccess: refreshAfterCompanion });
  }, [install, refreshAfterCompanion]);

  const onConfirmReplace = useCallback(() => {
    if (install.isPending) return;
    install.mutate("replace", {
      onSuccess: () => {
        setConfirmReplaceAgent(null);
        refreshAfterCompanion();
      },
    });
  }, [install, refreshAfterCompanion]);

  const onCopyHookCommand = useCallback((agentId: string, command: string) => {
    setHookCopyError(null);
    void copyText(command).then(
      () => setCopiedHookAgent(agentId),
      (error) => {
        setCopiedHookAgent(null);
        setHookCopyError(`Couldn't copy command (${errorMessage(error)}). Select the command and copy it manually.`);
      },
    );
  }, []);

  const report = useMemo(() => (diagnostics ? buildHealthCheckReport(diagnostics) : null), [diagnostics]);
  const usageFix = useDisableUsagePolling({ configPath: usageGuard?.configPath, onUpdated: refreshAfterCompanion });

  return (
    <SettingsSection title="Diagnostics">
      <SettingsCard>
        <SettingsAction label="Health check" hint="Inspect plugin, backend, agent, and Paseo configuration status on demand." actionLabel={checkState.status === "busy" ? "Checking…" : "Run check"} disabled={busy} onPress={runCheck} />
        <SettingsAction label="Bug report info" actionLabel={state.status === "busy" ? "Collecting…" : "Copy diagnostics"} disabled={busy} onPress={copy} />
      </SettingsCard>
      <UsageGuardSettingsAlert guard={usageGuard} fixState={usageFix.state} onFix={() => void usageFix.fix()} onDismiss={usageFix.dismiss} styles={styles} theme={theme} warningStyle={warning} />
      {checkState.status === "failed" ? (
        <Text accessibilityRole="alert" style={danger}>
          {checkState.error}
        </Text>
      ) : null}
      {report ? (
        <HealthCheckResults
          report={report}
          theme={theme}
          compact={compact}
          styles={styles}
          dangerStyle={danger}
          installPending={install.isPending}
          installError={install.error}
          confirmReplaceAgent={confirmReplaceAgent}
          copiedHookAgent={copiedHookAgent}
          hookCopyError={hookCopyError}
          onInstallCompanion={onInstallCompanion}
          onStartReplace={setConfirmReplaceAgent}
          onConfirmReplace={onConfirmReplace}
          onCancelReplace={() => setConfirmReplaceAgent(null)}
          onCopyHookCommand={onCopyHookCommand}
          usageFix={usageFix}
        />
      ) : null}
      <Text style={muted}>
        Plugin version, backend status (herdr-core / Rex (Experimental) / tmux), input companion state, Paseo usage-guard status and, per agent, its pane and input mode (companion, degraded fallback, or read-only). No prompts, transcripts, working folders or environment values; your home directory shows as ~ in paths.
      </Text>
      {state.status === "copied" ? <Text style={fg}>Copied to the clipboard.</Text> : null}
      {state.status === "failed" ? (
        <Text accessibilityRole="alert" style={danger}>
          {state.error}
        </Text>
      ) : null}
      {state.status === "failed" && state.text ? (
        <Text selectable style={fg}>
          {state.text}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
