import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { copyText } from "@getpaseo/plugin/client/react-native";
import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { herdrDiagnosticsRpc, type PaseoUsageGuard } from "../shared/rpc.js";
import { herdrSettings, type BackendMode, type HarnessSettingKey } from "../shared/settings.js";
import { diagnosticsText, errorMessage, OVERVIEW_QUERY_KEY, TARGET_QUERY_KEY, usageGuardBanner, withShellSwitch } from "./helpers.js";

type Ready = Extract<SettingsState<typeof herdrSettings.schema>, { status: "ready" }>;

/** Bug-report data in one tap: fetched from the daemon on press, never polled. */
function CopyDiagnostics({ theme }: { theme: PluginSurfaceProps["theme"] }) {
  const fetchDiagnostics = useRpc(herdrDiagnosticsRpc);
  const [state, setState] = useState<{ status: "idle" | "busy" | "copied" } | { status: "failed"; error: string; text?: string }>({ status: "idle" });
  const [usageGuard, setUsageGuard] = useState<PaseoUsageGuard | undefined>(undefined);
  const muted = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  const fg = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const danger = useMemo(() => ({ color: theme.colors.statusDanger }), [theme]);
  const warning = useMemo(() => ({ color: theme.colors.statusWarning }), [theme]);
  const copy = useCallback(async () => {
    setState({ status: "busy" });
    let text: string;
    try {
      const diagnostics = await fetchDiagnostics({});
      setUsageGuard(diagnostics.paseoUsageGuard);
      text = diagnosticsText(diagnostics);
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
  const guardWarning = usageGuardBanner(usageGuard);
  return (
    <SettingsSection title="Diagnostics">
      <SettingsCard>
        <SettingsAction
          label="Bug report info"
          actionLabel={state.status === "busy" ? "Collecting…" : "Copy diagnostics"}
          disabled={state.status === "busy"}
          onPress={copy}
        />
      </SettingsCard>
      {guardWarning ? (
        <Text accessibilityRole="alert" style={warning}>
          {guardWarning}
        </Text>
      ) : null}
      <Text style={muted}>
        Plugin version, backend status (herdr-core / Rex / tmux), input companion state, Paseo usage-guard status and, per agent, its pane and whether input is ready. No prompts, transcripts, working folders or environment values; your home directory shows as ~ in paths.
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

const BACKEND_MODE_OPTIONS: readonly { label: string; value: BackendMode }[] = [
  { label: "Auto (herdr-core + Rex + tmux)", value: "auto" },
  { label: "herdr-core only", value: "herdr-core" },
  { label: "Rex only", value: "rex" },
  { label: "tmux only", value: "tmux" },
];

const HARNESS_TOGGLES: readonly { key: HarnessSettingKey; label: string; hint: string }[] = [
  { key: "enablePi", label: "Enable Pi agents", hint: "Off: no new Pi discovery, import or launch. Open chats keep working." },
  { key: "enableClaude", label: "Enable Claude Code agents", hint: "Off: no new Claude Code discovery, import or launch. Open chats keep working." },
  { key: "enableCodex", label: "Enable Codex agents", hint: "Off: no new Codex discovery, import or launch. Open chats keep working." },
  { key: "enableAgy", label: "Enable Antigravity (agy) agents", hint: "Off: no new Antigravity discovery, import or launch. Open chats keep working." },
];

function HerdrSettingsForm({ settings, theme }: { settings: Ready; theme: PluginSurfaceProps["theme"] }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => ({
    herdrCoreSocket: settings.values.herdrCoreSocketPath,
    rexBin: settings.values.rexBin,
    revision: settings.revision,
  }));
  const danger = useMemo(() => ({ color: theme.colors.statusDanger }), [theme]);

  const afterSave = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: TARGET_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: OVERVIEW_QUERY_KEY });
  }, [queryClient]);

  const toggleHarness = useCallback(
    async (key: HarnessSettingKey, enabled: boolean) => {
      if (await settings.save({ ...settings.values, [key]: enabled }, settings.revision)) afterSave();
    },
    [settings, afterSave],
  );
  const changeBackendMode = useCallback(
    async (backendMode: BackendMode) => {
      if (await settings.save({ ...settings.values, backendMode }, settings.revision)) afterSave();
    },
    [settings, afterSave],
  );
  const toggleShell = useCallback(
    async (allowShell: boolean) => {
      if (await settings.save(withShellSwitch(settings.values, allowShell, Date.now()), settings.revision)) afterSave();
    },
    [settings, afterSave],
  );
  const changeHerdrCoreSocket = useCallback((herdrCoreSocket: string) => setDraft((d) => ({ ...d, herdrCoreSocket })), []);
  const changeRexBin = useCallback((rexBin: string) => setDraft((d) => ({ ...d, rexBin })), []);
  const save = useCallback(async () => {
    const values = {
      ...settings.values,
      herdrCoreSocketPath: draft.herdrCoreSocket.trim(),
      rexBin: draft.rexBin.trim(),
    };
    if (await settings.save(values, settings.revision)) afterSave();
  }, [settings, draft, afterSave]);

  return (
    <>
      <SettingsSection title="Terminal Backends & Agents">
        <SettingsCard>
          <SettingsSelect
            label="Backend mode"
            hint="Auto runs herdr-core, Rex, and tmux simultaneously. Pick a single backend to restrict discovery."
            value={settings.values.backendMode}
            options={BACKEND_MODE_OPTIONS}
            disabled={settings.saving}
            onValueChange={changeBackendMode}
          />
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
          <SettingsSwitch
            label="Allow shell input"
            hint="Off (default): no conversation can type into a plain shell pane, whatever its own setting says; open shell conversations freeze. On: a conversation that opted in (herdrBind allowShell) runs its prompts as shell commands. Turning this off disarms every conversation that opted in, closed ones included; turning it on again does not re-arm them."
            value={settings.values.allowShell}
            disabled={settings.saving}
            onValueChange={toggleShell}
          />
          <SettingsInput
            label="herdr-core socket path"
            hint="Optional Unix socket for herdr-core (hc). Empty uses HC_SOCKET or the default runtime socket."
            initialValue={draft.herdrCoreSocket}
            placeholder="auto"
            disabled={settings.saving}
            onChangeText={changeHerdrCoreSocket}
          />
          <SettingsInput
            label="Rex binary path"
            hint="Optional path to the rex CLI binary. Empty uses rex on PATH (never auto-starts a Rex server)."
            initialValue={draft.rexBin}
            placeholder="auto"
            disabled={settings.saving}
            onChangeText={changeRexBin}
          />
          <SettingsAction
            label="Connection"
            actionLabel={settings.saving ? "Saving…" : "Save"}
            disabled={settings.saving}
            onPress={save}
          />
        </SettingsCard>
        {settings.saveError ? (
          <Text accessibilityRole="alert" style={danger}>
            {settings.saveError}
          </Text>
        ) : null}
      </SettingsSection>
      <CopyDiagnostics theme={theme} />
    </>
  );
}

export function HerdrSettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(herdrSettings);
  const fg = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={fg}>Loading settings…</Text>;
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
  return <HerdrSettingsForm settings={settings} theme={theme} />;
}
