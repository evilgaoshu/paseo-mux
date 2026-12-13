import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import * as pluginClient from "@getpaseo/plugin/client";
import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { copyText, Loading, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { EXPERIMENTAL_TAG } from "../shared/experimental.js";
import { muxDiagnosticsRpc, muxCompanionRpc, muxRexStatusRpc, type Diagnostics, type PaseoUsageGuard, type RexStatus } from "../shared/rpc.js";
import { muxSettings, type BackendMode, type HarnessSettingKey, type LaunchBackend } from "../shared/settings.js";
import { syncRemoteHostAliases } from "./cross-host-viewer.js";
import { buildHealthCheckReport, type HealthCheckBackendRow, type HealthCheckReport } from "./health-check.js";
import {
  diagnosticsText,
  errorMessage,
  filterAliasTargetHosts,
  formatRemoteHostOptionLabel,
  normalizeRemoteHostAliases,
  OVERVIEW_QUERY_KEY,
  validateRemoteHostAlias,
  type RemoteHostSummary,
} from "./helpers.js";
import { PI_COMPANION_QUERY_KEY, useInstallCompanion } from "./ui/hooks.js";
import { BackendIcon, Badge, Banner, Button } from "./ui/primitives.js";
import { paletteFor, SPACE, toneColor, useStyles, type Styles, type Theme } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";
import { useDisableUsagePolling, UsageGuardHealthAction, UsageGuardSettingsAlert, type UsageGuardFixController } from "./ui/usage-guard-banner.js";

type Ready = Extract<SettingsState<typeof muxSettings.schema>, { status: "ready" }>;

const EMPTY_HOSTS: readonly RemoteHostSummary[] = [];

function useSafeSettingsHosts(): { readonly supported: boolean; readonly hosts: readonly RemoteHostSummary[] } {
  try {
    const hostsFn = (pluginClient as Record<string, unknown>).useHosts;
    if (typeof hostsFn === "function") {
      return {
        supported: true,
        hosts: (hostsFn as () => readonly RemoteHostSummary[])(),
      };
    }
  } catch {
    // Older Paseo client or unit-test mock without `useHosts`.
  }
  return { supported: false, hosts: EMPTY_HOSTS };
}

function healthBackendIconColor(row: HealthCheckBackendRow, theme: Theme): string {
  if (row.tone === "danger" || row.isError) return toneColor(theme, "danger");
  if (row.tone === "warning") return toneColor(theme, "warning");
  if (row.tone === "muted") return theme.colors.foregroundMuted;
  return theme.colors.foreground;
}

function HealthCheckResults({
  report,
  theme,
  compact,
  styles,
  dangerStyle,
  installPending,
  installError,
  confirmReplaceAgent,
  copiedHookAgent,
  hookCopyError,
  onInstallCompanion,
  onStartReplace,
  onConfirmReplace,
  onCancelReplace,
  onCopyHookCommand,
  usageFix,
}: {
  report: HealthCheckReport;
  theme: Theme;
  compact: boolean;
  styles: Styles;
  dangerStyle: { color: string };
  installPending: boolean;
  installError: unknown;
  confirmReplaceAgent: string | null;
  copiedHookAgent: string | null;
  hookCopyError: string | null;
  onInstallCompanion(): void;
  onStartReplace(agentId: string): void;
  onConfirmReplace(): void;
  onCancelReplace(): void;
  onCopyHookCommand(agentId: string, command: string): void;
  usageFix: UsageGuardFixController;
}) {
  const rowPadding = { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm + 2, gap: SPACE.xs };
  const backendDetailIndent = compact ? 0 : 24 + SPACE.sm;

  return (
    <View style={{ gap: SPACE.md }}>
      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">ENVIRONMENT</Text>
        <View style={styles.card}>
          {report.environment.map((row, index) => (
            <View key={row.id} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
              <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                <Text style={[styles.strong, styles.grow]}>{row.label}</Text>
                <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
              </View>
              {row.warnings.map((warningText) => (
                <Text key={warningText} style={styles.warning} selectable>
                  {warningText}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </View>

      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">TERMINAL BACKENDS</Text>
        {report.backends.allUnreachable ? (
          <Banner tone="danger" title="No backend reachable" styles={styles} theme={theme}>
            {report.backends.unreachableError ?? "No backend reachable"}
          </Banner>
        ) : null}
        {report.backends.modeLabel ? (
          <Text style={styles.small} selectable>
            Backend mode: {report.backends.modeLabel}
          </Text>
        ) : null}
        {report.backends.rows.length > 0 ? (
          <View style={styles.card}>
            {report.backends.rows.map((row, index) => (
              <View key={row.backend} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
                <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                  <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
                    <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
                      <BackendIcon backend={row.backend} color={healthBackendIconColor(row, theme)} size={14} />
                    </View>
                    <Text style={styles.strong} numberOfLines={1}>{row.label}</Text>
                    {row.experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} /> : null}
                    {row.version ? <Text style={styles.muted} numberOfLines={1}>{row.version}</Text> : null}
                  </View>
                  <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
                </View>
                {row.detail ? (
                  <Text
                    style={[
                      row.tone === "danger" || row.isError
                        ? styles.danger
                        : row.tone === "warning"
                          ? styles.warning
                          : styles.muted,
                      { paddingLeft: backendDetailIndent },
                    ]}
                    selectable
                  >
                    {row.detail}
                  </Text>
                ) : null}
                {row.warnings.map((warningText) => (
                  <Text
                    key={warningText}
                    style={[styles.warning, { paddingLeft: backendDetailIndent }]}
                    selectable
                  >
                    {warningText}
                  </Text>
                ))}
                {row.hint ? (
                  <Text style={[styles.small, { paddingLeft: backendDetailIndent }]} selectable>
                    {row.hint}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {report.agents.length > 0 ? (
        <View style={styles.stackTight}>
          <Text style={styles.label} accessibilityRole="header">AGENTS</Text>
          <View style={styles.card}>
            {report.agents.map((agent, index) => {
              const companion = agent.companion;
              const hook = agent.sessionHook;
              const confirmingReplace = confirmReplaceAgent === agent.id && companion?.action === "replace";
              return (
                <View key={agent.id} style={[rowPadding, { gap: SPACE.sm }, index > 0 && styles.paneRowDivider]}>
                  <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                    <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
                      <Text style={styles.strong}>{agent.label}</Text>
                      {agent.experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} /> : null}
                    </View>
                    <Badge label={agent.statusLabel} tone={agent.tone} dot size="xs" styles={styles} />
                  </View>
                  {agent.enabled && agent.cliVersionText ? (
                    <Text style={styles.muted} selectable>
                      CLI: {agent.cliVersionText}
                    </Text>
                  ) : null}
                  {agent.compatWarnings.map((warningText) => (
                    <Text key={warningText} style={styles.warning} selectable>
                      {warningText}
                    </Text>
                  ))}
                  {companion ? (
                    <View style={styles.stackTight}>
                      <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                        <Text style={styles.small}>Input companion</Text>
                        <Badge label={companion.label} tone={companion.tone} dot size="xs" styles={styles} />
                      </View>
                      {companion.path ? (
                        <Text style={styles.small} selectable>
                          {companion.path}
                        </Text>
                      ) : null}
                      {companion.hint ? (
                        <Text style={styles.small} selectable>
                          {companion.hint}
                        </Text>
                      ) : null}
                      {companion.action === "install" ? (
                        <View style={styles.actions}>
                          <Button
                            kind="secondary"
                            label={installPending ? "Installing…" : (companion.actionLabel ?? "Install")}
                            disabled={installPending}
                            onPress={onInstallCompanion}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {companion.action === "replace" && !confirmingReplace ? (
                        <View style={styles.actions}>
                          <Button
                            kind="destructive"
                            label={installPending ? "Replacing…" : "Replace"}
                            disabled={installPending}
                            onPress={() => onStartReplace(agent.id)}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {confirmingReplace ? (
                        <Banner
                          tone="danger"
                          title="Replace existing file?"
                          styles={styles}
                          theme={theme}
                          action={(
                            <>
                              <Button
                                kind="destructive"
                                label={installPending ? "Replacing…" : "Replace"}
                                disabled={installPending}
                                onPress={onConfirmReplace}
                                styles={styles}
                              />
                              <Button
                                kind="outline"
                                label="Cancel"
                                disabled={installPending}
                                onPress={onCancelReplace}
                                styles={styles}
                              />
                            </>
                          )}
                        >
                          {`This overwrites the existing file${companion.path ? ` (${companion.path})` : ""} with this plugin's ${agent.label} input companion. Any custom contents in that file will be lost.`}
                        </Banner>
                      ) : null}
                    </View>
                  ) : null}
                  {hook ? (
                    <View style={styles.stackTight}>
                      <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                        <Text style={styles.small}>Session hook</Text>
                        <Badge label={hook.label} tone={hook.tone} dot size="xs" styles={styles} />
                      </View>
                      {hook.explanation ? (
                        <Text style={styles.small} selectable>
                          {hook.explanation}
                        </Text>
                      ) : null}
                      {hook.hint ? (
                        <Text style={styles.small} selectable>
                          {hook.hint}
                        </Text>
                      ) : null}
                      {hook.showCommand && hook.command ? (
                        <View
                          style={[
                            styles.codeBox,
                            compact
                              ? { flexDirection: "column", alignItems: "stretch" }
                              : { flexWrap: "wrap", justifyContent: "space-between" },
                          ]}
                        >
                          <Text style={[styles.mono, styles.grow]} selectable>
                            {hook.command}
                          </Text>
                          <Button
                            kind="secondary"
                            label={copiedHookAgent === agent.id ? "Copied" : "Copy command"}
                            accessibilityLabel={`Copy session hook command for ${agent.label}`}
                            onPress={() => onCopyHookCommand(agent.id, hook.command!)}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {hook.restartNote ? (
                        <Text style={styles.small} selectable>
                          {hook.restartNote}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
          {hookCopyError ? (
            <Text accessibilityRole="alert" style={dangerStyle}>
              {hookCopyError}
            </Text>
          ) : null}
          {installError ? (
            <Text accessibilityRole="alert" style={dangerStyle}>
              {errorMessage(installError)}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">CONFIGURATION</Text>
        <View style={styles.card}>
          {report.configuration.map((item, index) => (
            <View key={item.id} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
              <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                <Text style={[styles.strong, styles.grow]}>{item.label}</Text>
                <Badge label={item.statusLabel} tone={item.tone} dot size="xs" styles={styles} />
              </View>
              {item.detail ? (
                <Text style={item.tone === "warning" ? styles.warning : styles.muted} selectable>
                  {item.detail}
                </Text>
              ) : null}
              {item.id === "paseo-usage-polling" ? (
                <UsageGuardHealthAction canDisable={item.action === "disable"} fixState={usageFix.state} onFix={() => void usageFix.fix()} styles={styles} dangerStyle={dangerStyle} />
              ) : null}
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}

/** On-demand health check and bug-report data: fetched from the daemon only on press, never auto-run or polled. */
function CopyDiagnostics({ theme, compact }: { theme: PluginSurfaceProps["theme"]; compact: boolean }) {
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

/**
 * The Pi input companion's state, with the one action that fixes it. Installing is always this explicit press (or the
 * same button on the Mux screen); the plugin never installs it by itself.
 */
function PiCompanion({ theme, compact }: { theme: PluginSurfaceProps["theme"]; compact: boolean }) {
  const fetchStatus = useRpc(muxCompanionRpc);
  const status = useQuery({ queryKey: PI_COMPANION_QUERY_KEY, queryFn: () => fetchStatus({ action: "status" }) });
  const install = useInstallCompanion();

  const styles = useStyles(theme, compact);
  const palette = paletteFor(theme);
  const danger = useMemo(() => ({ color: palette.statusDanger }), [palette.statusDanger]);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const isForeign = status.data?.state === "foreign";
  const confirmingReplace = isForeign && confirmReplace;
  useEffect(() => {
    if (!isForeign) setConfirmReplace(false);
  }, [isForeign]);
  const where = status.data?.path ? ` (${status.data.path})` : "";
  const reload = "Afterwards, run /reload in Pi agents or restart them.";
  const busy = install.isPending ? "Installing…" : null;
  let row;
  switch (status.data?.state) {
    case undefined:
      row = <SettingsRow label={status.error ? "Couldn't check" : "Checking…"} hint={status.error ? errorMessage(status.error) : undefined} />;
      break;
    case "current":
      row = <SettingsRow label="Installed and current" hint={status.data.path} />;
      break;
    case "missing":
      row = <SettingsAction label="Not installed" hint={`Without it, Pi panes fall back to degraded backend input (best-effort screen draft check only; no dialog protection, native abort, or live model switching). Install copies this plugin's companion into Pi's extensions folder${where}. ${reload}`} actionLabel={busy ?? "Install"} disabled={install.isPending} onPress={() => install.mutate("install")} />;
      break;
    case "outdated":
      row = <SettingsAction label="Outdated" hint={`Update replaces the file${where} with this plugin's version. ${reload}`} actionLabel={busy ?? "Update"} disabled={install.isPending} onPress={() => install.mutate("install")} />;
      break;
    case "foreign":
      row = (
        <SettingsRow
          label="Another file is in its place"
          hint={`A file that isn't this plugin's companion is there${where}. Inspect it first: Replace overwrites it.`}
        >
          {!confirmingReplace ? (
            <Button
              kind="destructive"
              label={install.isPending ? "Replacing…" : "Replace"}
              disabled={install.isPending}
              onPress={() => setConfirmReplace(true)}
              styles={styles}
            />
          ) : null}
        </SettingsRow>
      );
      break;
    case "unknown":
      row = <SettingsRow label="Couldn't check" hint="See Troubleshooting for help." />;
      break;
  }
  return (
    <SettingsSection title="Pi input companion">
      <SettingsCard>{row}</SettingsCard>
      {confirmingReplace ? (
        <Banner
          tone="danger"
          title="Replace existing file?"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={install.isPending ? "Replacing…" : "Replace"}
                disabled={install.isPending}
                onPress={() => {
                  if (install.isPending) return;
                  install.mutate("replace", { onSuccess: () => setConfirmReplace(false) });
                }}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={install.isPending}
                onPress={() => setConfirmReplace(false)}
                styles={styles}
              />
            </>
          )}
        >
          {`This overwrites the existing file${where} with this plugin's Pi input companion. Any custom contents in that file will be lost.`}
        </Banner>
      ) : null}
      {install.error ? <Text accessibilityRole="alert" style={danger}>{errorMessage(install.error)}</Text> : null}
    </SettingsSection>
  );
}

const BACKEND_MODE_OPTIONS: readonly { label: string; value: BackendMode }[] = [
  { label: "Auto (herdr-core + Rex (Experimental) + tmux)", value: "auto" },
  { label: "herdr-core only", value: "herdr-core" },
  { label: "Rex (Experimental) only", value: "rex" },
  { label: "tmux only", value: "tmux" },
];

const DEFAULT_LAUNCH_BACKEND_OPTIONS: readonly { label: string; value: LaunchBackend }[] = [
  { label: "Auto (herdr-core → Rex (Experimental) → tmux)", value: "auto" },
  { label: "herdr-core", value: "herdr-core" },
  { label: "Rex (Experimental)", value: "rex" },
  { label: "tmux", value: "tmux" },
];

const HARNESS_TOGGLES: readonly { key: HarnessSettingKey; label: string; hint: string }[] = [
  { key: "enableClaude", label: "Claude Code", hint: "Off: no new Claude Code discovery, import or launch. Open chats keep working." },
  { key: "enableCodex", label: "Codex", hint: "Off: no new Codex discovery, import or launch. Open chats keep working." },
  { key: "enableAgy", label: "Antigravity (agy)", hint: "Off: no new Antigravity discovery, import or launch. Open chats keep working." },
  { key: "enablePi", label: "Pi", hint: "Off: no new Pi discovery, import or launch. Open chats keep working." },
];

export interface PathsDraft {
  /** Server revision this draft was initialised or last synced against. */
  revision: string;
  /** Server path values at `revision` (baseline used to detect local edits). */
  baseHerdrCoreSocket: string;
  baseRexBin: string;
  /** Current text in the path inputs. */
  herdrCoreSocket: string;
  rexBin: string;
  /** Incremented whenever server values replace the draft so uncontrolled SettingsInput remounts. */
  syncKey: number;
  /**
   * When an immediate toggle/select save in this form started while the draft matched `revision`,
   * stores that revision so the resulting bump rebases `draft.revision` (if server paths didn't change).
   */
  rebaseFromRevision: string | null;
}

/**
 * Reconciles the local paths draft against the latest server settings revision:
 * - Clean drafts auto-sync to newer server values and revision (bumping `syncKey` when path values changed).
 * - Dirty drafts created right before this form's own non-path save rebase onto the new revision when server paths
 *   did not change.
 * - Dirty drafts facing an external revision change keep their original `revision`, flagging a stale conflict instead
 *   of silently overwriting newer server config.
 */
export function reconcilePathsDraft(
  draft: PathsDraft,
  settings: { revision: string; values: { herdrCoreSocketPath: string; rexBin: string } },
): PathsDraft {
  if (draft.revision === settings.revision) return draft;
  const serverPathsMatchBase =
    settings.values.herdrCoreSocketPath === draft.baseHerdrCoreSocket &&
    settings.values.rexBin === draft.baseRexBin;
  const isDraftEdited =
    draft.herdrCoreSocket !== draft.baseHerdrCoreSocket ||
    draft.rexBin !== draft.baseRexBin;
  if (!isDraftEdited) {
    return {
      revision: settings.revision,
      baseHerdrCoreSocket: settings.values.herdrCoreSocketPath,
      baseRexBin: settings.values.rexBin,
      herdrCoreSocket: settings.values.herdrCoreSocketPath,
      rexBin: settings.values.rexBin,
      syncKey: draft.syncKey + (serverPathsMatchBase ? 0 : 1),
      rebaseFromRevision: null,
    };
  }
  if (draft.rebaseFromRevision === draft.revision && serverPathsMatchBase) {
    return {
      ...draft,
      revision: settings.revision,
      rebaseFromRevision: null,
    };
  }
  return draft.rebaseFromRevision === null ? draft : { ...draft, rebaseFromRevision: null };
}

function MuxSettingsForm({
  settings,
  currentServerId,
  theme,
  compact,
}: {
  settings: Ready;
  currentServerId: string | null;
  theme: PluginSurfaceProps["theme"];
  compact: boolean;
}) {
  const queryClient = useQueryClient();
  const { supported: hostsSupported, hosts } = useSafeSettingsHosts();
  const [draft, setDraft] = useState<PathsDraft>(() => ({
    revision: settings.revision,
    baseHerdrCoreSocket: settings.values.herdrCoreSocketPath,
    baseRexBin: settings.values.rexBin,
    herdrCoreSocket: settings.values.herdrCoreSocketPath,
    rexBin: settings.values.rexBin,
    syncKey: 0,
    rebaseFromRevision: null,
  }));
  const [aliasMachine, setAliasMachine] = useState("");
  const [aliasServerId, setAliasServerId] = useState("");
  const [aliasFormKey, setAliasFormKey] = useState(0);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const activeDraft = reconcilePathsDraft(draft, settings);
  useEffect(() => {
    if (activeDraft !== draft) setDraft(activeDraft);
  }, [activeDraft, draft]);

  const [rexStatus, setRexStatus] = useState<RexStatus | null>(null);
  const fetchRexStatus = useRpc(muxRexStatusRpc);
  const refreshRexStatus = useCallback((isCancelled?: () => boolean) => {
    void Promise.resolve(fetchRexStatus({})).then(
      (res) => {
        if (!isCancelled?.() && res && typeof res === "object" && "resolvedPath" in res) {
          setRexStatus(res as RexStatus);
        }
      },
      () => undefined,
    );
  }, [fetchRexStatus]);
  useEffect(() => {
    let cancelled = false;
    refreshRexStatus(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [refreshRexStatus]);

  const styles = useStyles(theme, compact);
  const palette = paletteFor(theme);
  const danger = useMemo(() => ({ color: palette.statusDanger }), [palette.statusDanger]);

  const afterSave = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
  }, [queryClient]);

  const saveImmediate = useCallback(
    async (patch: Partial<Ready["values"]>): Promise<boolean> => {
      const priorRevision = settings.revision;
      const shouldRebaseDraft = activeDraft.revision === priorRevision;
      if (await settings.save({ ...settings.values, ...patch }, priorRevision)) {
        if (shouldRebaseDraft) {
          setDraft((d) => (d.revision === priorRevision ? { ...d, rebaseFromRevision: priorRevision } : d));
        }
        afterSave();
        return true;
      }
      return false;
    },
    [settings, activeDraft.revision, afterSave],
  );

  const availableAliasHosts = useMemo(
    () => filterAliasTargetHosts(hosts, currentServerId),
    [hosts, currentServerId],
  );
  const normalizedAliases = useMemo(
    () => normalizeRemoteHostAliases(settings.values.remoteHostAliases),
    [settings.values.remoteHostAliases],
  );
  const aliasEntries = useMemo(() => Object.entries(normalizedAliases), [normalizedAliases]);
  const hostSelectOptions = useMemo(
    () => [
      { label: "Select a Paseo host…", value: "" },
      ...availableAliasHosts.map((host) => ({
        label: formatRemoteHostOptionLabel(host, availableAliasHosts),
        value: host.serverId,
      })),
    ],
    [availableAliasHosts],
  );
  const effectiveAliasServerId = availableAliasHosts.some((host) => host.serverId === aliasServerId)
    ? aliasServerId
    : "";
  const trimmedAliasMachine = aliasMachine.trim();
  const aliasExists = Boolean(trimmedAliasMachine && Object.hasOwn(normalizedAliases, trimmedAliasMachine));

  const saveRemoteHostAlias = useCallback(async () => {
    const checked = validateRemoteHostAlias(
      aliasMachine,
      effectiveAliasServerId,
      availableAliasHosts,
      currentServerId,
    );
    if (!checked.ok) {
      setAliasError(checked.error);
      return;
    }
    setAliasError(null);
    const nextAliases = normalizeRemoteHostAliases({
      ...normalizedAliases,
      [checked.machine]: checked.serverId,
    });
    if (await saveImmediate({ remoteHostAliases: nextAliases })) {
      syncRemoteHostAliases(nextAliases);
      setAliasMachine("");
      setAliasServerId("");
      setAliasFormKey((k) => k + 1);
    }
  }, [aliasMachine, effectiveAliasServerId, availableAliasHosts, currentServerId, normalizedAliases, saveImmediate]);

  const removeRemoteHostAlias = useCallback(
    async (machine: string) => {
      if (!Object.hasOwn(normalizedAliases, machine)) return;
      setAliasError(null);
      const { [machine]: _removed, ...rest } = normalizedAliases;
      if (await saveImmediate({ remoteHostAliases: rest })) {
        syncRemoteHostAliases(rest);
      }
    },
    [normalizedAliases, saveImmediate],
  );

  const aliasRowHint = (serverId: string): string => {
    if (currentServerId && serverId === currentServerId) {
      return `Points to this host (${serverId}) — ignored until removed or reassigned.`;
    }
    if (hostsSupported) {
      const target = availableAliasHosts.find((host) => host.serverId === serverId);
      if (target) return formatRemoteHostOptionLabel(target, availableAliasHosts);
      return `Host not configured (${serverId}) — treated as unmatched.`;
    }
    return serverId;
  };

  const toggleHarness = useCallback(
    async (key: HarnessSettingKey, enabled: boolean) => {
      await saveImmediate({ [key]: enabled });
    },
    [saveImmediate],
  );
  const toggleCompactTimeline = useCallback(
    async (compactTimeline: boolean) => {
      await saveImmediate({ compactTimeline });
    },
    [saveImmediate],
  );
  const toggleNotifications = useCallback(
    async (notificationsEnabled: boolean) => {
      await saveImmediate({ notificationsEnabled });
    },
    [saveImmediate],
  );
  const changeBackendMode = useCallback(
    async (backendMode: BackendMode) => {
      await saveImmediate({ backendMode });
    },
    [saveImmediate],
  );
  const changeDefaultLaunchBackend = useCallback(
    async (defaultLaunchBackend: LaunchBackend) => {
      await saveImmediate({ defaultLaunchBackend });
    },
    [saveImmediate],
  );
  const changeHerdrCoreSocket = useCallback(
    (herdrCoreSocket: string) => setDraft((d) => ({ ...reconcilePathsDraft(d, settings), herdrCoreSocket })),
    [settings],
  );
  const changeRexBin = useCallback(
    (rexBin: string) => setDraft((d) => ({ ...reconcilePathsDraft(d, settings), rexBin })),
    [settings],
  );
  const draftStale = activeDraft.revision !== settings.revision;
  const pathsChanged =
    activeDraft.herdrCoreSocket.trim() !== settings.values.herdrCoreSocketPath ||
    activeDraft.rexBin.trim() !== settings.values.rexBin;
  const reloadLatest = useCallback(async () => {
    setDraft((d) => ({
      revision: settings.revision,
      baseHerdrCoreSocket: settings.values.herdrCoreSocketPath,
      baseRexBin: settings.values.rexBin,
      herdrCoreSocket: settings.values.herdrCoreSocketPath,
      rexBin: settings.values.rexBin,
      syncKey: d.syncKey + 1,
      rebaseFromRevision: null,
    }));
    await settings.reload();
    refreshRexStatus();
  }, [settings, refreshRexStatus]);
  const save = useCallback(async () => {
    if (activeDraft.revision !== settings.revision) return;
    const nextHerdrCoreSocket = activeDraft.herdrCoreSocket.trim();
    const nextRexBin = activeDraft.rexBin.trim();
    const values = {
      ...settings.values,
      herdrCoreSocketPath: nextHerdrCoreSocket,
      rexBin: nextRexBin,
    };
    if (await settings.save(values, activeDraft.revision)) {
      setDraft((d) => ({
        ...d,
        baseHerdrCoreSocket: nextHerdrCoreSocket,
        baseRexBin: nextRexBin,
        herdrCoreSocket: nextHerdrCoreSocket,
        rexBin: nextRexBin,
        syncKey: d.syncKey + (d.herdrCoreSocket !== nextHerdrCoreSocket || d.rexBin !== nextRexBin ? 1 : 0),
        rebaseFromRevision: activeDraft.revision,
      }));
      afterSave();
      refreshRexStatus();
    }
  }, [settings, activeDraft, afterSave, refreshRexStatus]);

  return (
    <>
      <SettingsSection title="Backends">
        <SettingsCard>
          <SettingsSelect
            label="Backend mode"
            hint="Auto runs herdr-core, Rex (Experimental), and tmux side by side. Pick one to limit discovery to it."
            value={settings.values.backendMode}
            options={BACKEND_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={changeBackendMode}
          />
          {settings.values.backendMode === "auto" ? (
            <SettingsSelect
              label="Default launch backend"
              hint="Target backend for new agents and terminals when Backend mode is Auto. Auto picks herdr-core, then Rex (Experimental), then tmux."
              value={settings.values.defaultLaunchBackend ?? "auto"}
              options={DEFAULT_LAUNCH_BACKEND_OPTIONS}
              disabled={settings.saving}
              onValueChange={changeDefaultLaunchBackend}
            />
          ) : null}
          <SettingsInput
            key={`herdr-core-socket:${activeDraft.syncKey}`}
            label="herdr-core socket path"
            hint="Optional Unix socket for herdr-core (hc). Empty uses HC_SOCKET or the default runtime socket."
            initialValue={activeDraft.herdrCoreSocket}
            placeholder="auto"
            disabled={settings.saving}
            onChangeText={changeHerdrCoreSocket}
          />
          <SettingsInput
            key={`rex-bin:${activeDraft.syncKey}`}
            label="Rex binary path (Experimental)"
            hint={
              rexStatus?.resolvedPath
                ? `Optional path to the rex CLI (Rex is experimental). Empty auto-discovers PATH, ~/.local/bin/rex, and macOS Rex Server.app. Mux never starts a Rex server. Detected: ${rexStatus.resolvedPath}${rexStatus.version ? ` (${rexStatus.version})` : ""}`
                : "Optional path to the rex CLI (Rex is experimental). Empty auto-discovers PATH, ~/.local/bin/rex, and macOS Rex Server.app. Mux never starts a Rex server."
            }
            initialValue={activeDraft.rexBin}
            placeholder="auto"
            disabled={settings.saving}
            onChangeText={changeRexBin}
          />
          {pathsChanged || draftStale ? (
            <SettingsAction
              label="Apply paths"
              hint={
                draftStale
                  ? "Settings changed elsewhere. Reload the latest values before saving."
                  : "The socket and binary paths above take effect when saved."
              }
              actionLabel={settings.saving ? "Saving…" : "Save"}
              disabled={settings.saving || !pathsChanged || draftStale}
              onPress={save}
            />
          ) : null}
        </SettingsCard>
        {draftStale ? (
          <Banner
            tone="warning"
            title="Settings changed elsewhere"
            styles={styles}
            theme={theme}
            action={(
              <Button
                kind="secondary"
                label="Reload latest"
                disabled={settings.saving}
                onPress={() => void reloadLatest()}
                styles={styles}
              />
            )}
          >
            Your unsaved path edits are based on an older settings revision and cannot be saved until you reload the latest server values.
          </Banner>
        ) : null}
        {settings.saveError ? (
          <Text accessibilityRole="alert" style={danger}>
            {settings.saveError}
          </Text>
        ) : null}
        {settings.saveError && !draftStale ? (
          <Button
            kind="outline"
            label="Reload latest"
            disabled={settings.saving}
            onPress={() => void reloadLatest()}
            styles={styles}
          />
        ) : null}
      </SettingsSection>
      <SettingsSection title="Remote host aliases">
        <SettingsCard>
          {aliasEntries.length === 0 ? (
            <SettingsRow
              label="No remote host aliases"
              hint="Map a herdr-core or Rex (Experimental) machine name to a configured Paseo host when its label doesn't match exactly."
            />
          ) : (
            aliasEntries.map(([machine, serverId]) => (
              <SettingsRow key={machine} label={machine} hint={aliasRowHint(serverId)}>
                <Button
                  kind="outline"
                  label="Remove"
                  accessibilityLabel={`Remove alias for ${machine}`}
                  disabled={settings.saving}
                  onPress={() => void removeRemoteHostAlias(machine)}
                  styles={styles}
                />
              </SettingsRow>
            ))
          )}
          {availableAliasHosts.length > 0 ? (
            <>
              <SettingsInput
                key={`remote-alias-machine:${aliasFormKey}`}
                label="Remote machine name"
                hint="Exact, case-sensitive machine name reported by herdr-core or Rex (Experimental) (for example homelab or user@10.0.0.5)."
                initialValue={aliasMachine}
                placeholder="homelab"
                disabled={settings.saving}
                onChangeText={(text) => {
                  setAliasMachine(text);
                  setAliasError(null);
                }}
              />
              <SettingsSelect
                label="Paseo host"
                hint="Target non-current Paseo host (saved by serverId, not mutable label)."
                value={effectiveAliasServerId}
                options={hostSelectOptions}
                disabled={settings.saving}
                onValueChange={(next) => {
                  setAliasServerId(next);
                  setAliasError(null);
                }}
              />
              <SettingsAction
                label={aliasExists ? "Update alias" : "Add alias"}
                hint={
                  trimmedAliasMachine && effectiveAliasServerId
                    ? `Map "${trimmedAliasMachine}" to ${effectiveAliasServerId}.`
                    : "Enter a remote machine name and select a configured Paseo host."
                }
                actionLabel={settings.saving ? "Saving…" : aliasExists ? "Update" : "Save"}
                disabled={settings.saving || !trimmedAliasMachine || !effectiveAliasServerId}
                onPress={() => void saveRemoteHostAlias()}
              />
            </>
          ) : hostsSupported ? (
            <SettingsRow
              label="Add alias"
              hint="Connect another Paseo host in Paseo to map remote machine names."
            />
          ) : null}
        </SettingsCard>
        {aliasError ? (
          <Text accessibilityRole="alert" style={danger}>
            {aliasError}
          </Text>
        ) : null}
      </SettingsSection>
      <SettingsSection title="Agents">
        <SettingsCard>
          {HARNESS_TOGGLES.map((toggle) => (
            <SettingsSwitch
              key={toggle.key}
              label={toggle.label}
              hint={toggle.hint}
              value={settings.values[toggle.key]}
              disabled={settings.saving}
              onValueChange={(enabled) => void toggleHarness(toggle.key, enabled)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Timeline">
        <SettingsCard>
          <SettingsSwitch
            label="Compact tool & thinking activity"
            hint="Collapse consecutive thinking, shell, and read steps into one expandable row. File edits keep native diff cards. Applies to newly opened or reloaded chats."
            value={settings.values.compactTimeline ?? true}
            disabled={settings.saving}
            onValueChange={(enabled) => void toggleCompactTimeline(enabled)}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Notifications">
        <SettingsCard>
          <SettingsSwitch
            label="Native notifications"
            hint="Notify when a Mux agent needs approval or finishes a turn while you aren't viewing its chat."
            value={settings.values.notificationsEnabled ?? true}
            disabled={settings.saving}
            onValueChange={(enabled) => void toggleNotifications(enabled)}
          />
        </SettingsCard>
      </SettingsSection>
      {settings.values.enablePi ? <PiCompanion theme={theme} compact={compact} /> : null}
      <CopyDiagnostics theme={theme} compact={compact} />
    </>
  );
}

export function MuxSettings({ host, theme, layout }: PluginSurfaceProps) {
  useRegisterToast();
  const settings = useSettings(muxSettings);
  const compact = layout?.compact ?? false;

  const styles = useStyles(theme, compact);
  const fg = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") {
    return (
      <View style={styles.loadingState} accessibilityLabel="Loading settings" accessibilityState={{ busy: true }} aria-busy={true}>
        <Loading />
      </View>
    );
  }
  if (settings.status !== "ready")
    return (
      <SettingsSection title="Mux">
        <Text style={fg}>{settings.error}</Text>
        <SettingsAction label="Try again" actionLabel="Reload" onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label="Restore default settings" actionLabel="Reset" onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  return <MuxSettingsForm settings={settings} currentServerId={host?.id ?? null} theme={theme} compact={compact} />;
}
