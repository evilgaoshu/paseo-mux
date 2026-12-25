import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { muxRexStatusRpc, type RexStatus } from "../shared/rpc.js";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  muxSettings,
  type BackendMode,
  type HarnessSettingKey,
  type LaunchBackend,
} from "../shared/settings.js";
import { OVERVIEW_QUERY_KEY } from "./helpers.js";
import { CopyDiagnostics } from "./settings-diagnostics.js";
import { HookApprovalSection } from "./settings-hook-approval.js";
import { reconcilePathsDraft, type PathsDraft } from "./settings-paths-draft.js";
import { PiCompanion } from "./settings-pi-companion.js";
import { RemoteHostAliasesSection } from "./settings-remote-host-aliases.js";
import { SessionHooksSection } from "./settings-session-hooks.js";
import { Banner, Button } from "./ui/primitives.js";
import { paletteFor, useStyles } from "./ui/styles.js";
import { useRegisterToast } from "./ui/toast-hook.js";

type Ready = Extract<SettingsState<typeof muxSettings.schema>, { status: "ready" }>;

const BACKEND_MODE_OPTIONS: readonly { label: string; value: BackendMode }[] = [
  { label: "Auto (herdr-core + Rex (Experimental) + tmux)", value: "auto" },
  { label: "herdr-core only", value: "herdr-core" },
  { label: "Rex (Experimental) only", value: "rex" },
  { label: "tmux only", value: "tmux" },
];

const DEFAULT_LAUNCH_BACKEND_OPTIONS: readonly { label: string; value: LaunchBackend }[] = [
  { label: "Auto (herdr-core → tmux → Rex (Experimental))", value: "auto" },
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
  const [draft, setDraft] = useState<PathsDraft>(() => ({
    revision: settings.revision,
    baseHerdrCoreSocket: settings.values.herdrCoreSocketPath,
    baseRexBin: settings.values.rexBin,
    herdrCoreSocket: settings.values.herdrCoreSocketPath,
    rexBin: settings.values.rexBin,
    syncKey: 0,
    rebaseFromRevision: null,
  }));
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

  const saveRemoteHostAliases = useCallback(
    async (remoteHostAliases: Record<string, string>) => saveImmediate({ remoteHostAliases }),
    [saveImmediate],
  );
  const saveHookApprovalWait = useCallback(
    async (hookApprovalWaitSeconds: number) => saveImmediate({ hookApprovalWaitSeconds }),
    [saveImmediate],
  );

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
  const togglePreferHookStatus = useCallback(
    async (preferHookStatus: boolean) => {
      await saveImmediate({ preferHookStatus });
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
              hint="Target backend for new agents and terminals when Backend mode is Auto. Auto creates new workspaces on backends with an interactive terminal first: herdr-core, then tmux, then Rex (Experimental). Reusing an existing local workspace in the same folder checks herdr-core, then Rex (Experimental), then tmux."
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
      <RemoteHostAliasesSection
        remoteHostAliases={settings.values.remoteHostAliases}
        currentServerId={currentServerId}
        saving={settings.saving}
        styles={styles}
        dangerStyle={danger}
        onSaveAliases={saveRemoteHostAliases}
      />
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
            hint="Notify when a Mux agent needs approval, has a question or finishes a turn while you aren't viewing its chat."
            value={settings.values.notificationsEnabled ?? true}
            disabled={settings.saving}
            onValueChange={(enabled) => void toggleNotifications(enabled)}
          />
        </SettingsCard>
      </SettingsSection>
      <HookApprovalSection
        hookApprovalWaitSeconds={settings.values.hookApprovalWaitSeconds ?? DEFAULT_HOOK_APPROVAL_WAIT_SECONDS}
        saving={settings.saving}
        dangerStyle={danger}
        onSave={saveHookApprovalWait}
      />
      <SettingsSection title="Experimental">
        <SettingsCard>
          <SettingsSwitch
            label="Hook-first status detection (Experimental)"
            hint="Prefer validated local lifecycle hook events over terminal screen detection for agent status, falling back to screen detection when events are missing, expired, or invalid. Requires optional hooks installed."
            value={settings.values.preferHookStatus ?? false}
            disabled={settings.saving}
            onValueChange={(enabled) => void togglePreferHookStatus(enabled)}
          />
        </SettingsCard>
      </SettingsSection>
      <SessionHooksSection theme={theme} compact={compact} />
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
