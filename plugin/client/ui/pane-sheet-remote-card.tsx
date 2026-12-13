import { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { configuredRemoteHostAlias, PASEO_MUX_INSTALL_COMMAND } from "../helpers.js";
import type { RemoteHostsState, RemoteMachineStatus } from "./hooks.js";
import { Button, ErrorText } from "./primitives.js";
import { RemoteHostAliasPicker } from "./remote-host-alias-picker.js";
import { toneColor, type Styles, type Theme } from "./styles.js";

interface RemotePaneBannerSpec {
  readonly tone: "accent" | "warning";
  readonly title: string;
  readonly text: string;
  readonly showInstallCommand: boolean;
}

function muxProvidersIncludes(providers: ReadonlySet<string> | readonly string[], provider: string): boolean {
  for (const candidate of providers) {
    if (candidate === provider) return true;
  }
  return false;
}

/**
 * The remote-host setup/status card for a remote agent pane.
 * Plain remote shells (`agent.plain`) never attach Paseo chats, so they stay free of pairing prompts.
 */
function remotePaneBanner(
  agent: { plain: boolean; provider: string | null; cwd: string | null },
  remoteMachine: string | null,
  canNavigate: boolean,
  hasOpenAgent: boolean,
  remoteHosts: RemoteHostsState | null | undefined,
  remoteStatus: RemoteMachineStatus | undefined,
): RemotePaneBannerSpec | null {
  if (!remoteMachine || agent.plain) return null;
  const title = `Runs on ${remoteMachine}`;
  const defaultSetupText = `Attaching a new chat needs ${remoteMachine}'s own Paseo daemon. Run this on ${remoteMachine}, then connect Paseo to it.`;
  switch (remoteStatus?.kind) {
    case "ready": {
      if (hasOpenAgent || !canNavigate || !agent.provider) {
        return null;
      }
      const { muxProviders } = remoteStatus.target;
      if (muxProviders !== undefined && !muxProvidersIncludes(muxProviders, agent.provider)) {
        return {
          tone: "accent",
          title,
          text: `Paseo host ${remoteStatus.hostLabel} does not register ${agent.provider} yet. Update paseo-mux on ${remoteMachine} to attach a chat here.`,
          showInstallCommand: true,
        };
      }
      const reason = !agent.cwd
        ? "this pane has no working folder path"
        : "this pane's remote terminal ID could not be mapped to a local ID";
      return {
        tone: "accent",
        title,
        text: `Can't attach a chat on Paseo host ${remoteStatus.hostLabel} because ${reason}.`,
        showInstallCommand: false,
      };
    }
    case "loading":
      return {
        tone: "accent",
        title,
        text: `Checking Paseo host ${remoteStatus.hostLabel}…`,
        showInstallCommand: false,
      };
    case "offline": {
      const detail =
        remoteStatus.connectionStatus === "connecting"
          ? " (connecting)"
          : remoteStatus.connectionStatus === "error"
            ? " (unreachable)"
            : "";
      return {
        tone: "accent",
        title,
        text: `Paseo host ${remoteStatus.hostLabel} is offline${detail}. Bring it online in Paseo to open or attach chats here.`,
        showInstallCommand: false,
      };
    }
    case "missing-plugin":
      return {
        tone: "accent",
        title,
        text: `Paseo host ${remoteStatus.hostLabel} is online, but paseo-mux is not installed there yet. Run this on ${remoteMachine} to open or attach chats here.`,
        showInstallCommand: true,
      };
    case "no-backend":
      return {
        tone: "accent",
        title,
        text: `paseo-mux on Paseo host ${remoteStatus.hostLabel} has no terminal backend available${remoteStatus.reason ? ` (${remoteStatus.reason})` : ""}. Make tmux, herdr-core or Rex (Experimental) reachable there to open or attach chats here.`,
        showInstallCommand: false,
      };
    case "ambiguous":
      return {
        tone: "warning",
        title,
        text: `Multiple Paseo hosts match ${remoteMachine}. Map ${remoteMachine} to one host or give it a unique name in Paseo.`,
        showInstallCommand: false,
      };
    case "query-error":
      return {
        tone: "warning",
        title,
        text: `Couldn't load chats from Paseo host ${remoteStatus.hostLabel} (${remoteStatus.error}).`,
        showInstallCommand: false,
      };
    case "unmatched":
    case undefined:
      if (remoteHosts?.supported) {
        const configuredAlias = configuredRemoteHostAlias(remoteMachine, remoteHosts.aliases);
        if (configuredAlias && remoteHosts.currentServerId && configuredAlias === remoteHosts.currentServerId) {
          return {
            tone: "warning",
            title,
            text: `Saved alias for ${remoteMachine} points to this host (${configuredAlias}), which isn't allowed. Map ${remoteMachine} to another Paseo host or remove the alias.`,
            showInstallCommand: false,
          };
        }
        if (configuredAlias) {
          return {
            tone: "warning",
            title,
            text: `${remoteMachine} is aliased to Paseo host ${configuredAlias}, which is not configured here. Pick another Paseo host or remove the alias.`,
            showInstallCommand: false,
          };
        }
        return {
          tone: "accent",
          title: `Connect ${remoteMachine} to open chats`,
          text: `No online Paseo host matched ${remoteMachine}. Map it to a connected host, or install Paseo and paseo-mux on ${remoteMachine}.`,
          showInstallCommand: true,
        };
      }
      return { tone: "accent", title: `Connect ${remoteMachine} to open chats`, text: defaultSetupText, showInstallCommand: true };
  }
}

export function PaneSheetRemoteCard({ agent, remoteMachine, canNavigate, hasOpenAgent, remoteHosts, remoteStatus, onCopyText, theme, styles }: {
  agent: { plain: boolean; provider: string | null; cwd: string | null };
  remoteMachine: string | null;
  canNavigate: boolean;
  hasOpenAgent: boolean;
  remoteHosts: RemoteHostsState | null;
  remoteStatus: RemoteMachineStatus | undefined;
  onCopyText(text: string): void;
  theme: Theme;
  styles: Styles;
}) {
  const toast = useToast();
  const [showInstallCmd, setShowInstallCmd] = useState(false);
  const [mappingHost, setMappingHost] = useState(false);

  const remoteBanner = remotePaneBanner(agent, remoteMachine, canNavigate, hasOpenAgent, remoteHosts, remoteStatus);
  const configuredAlias = remoteMachine ? configuredRemoteHostAlias(remoteMachine, remoteHosts?.aliases) : null;
  const availableAliasHosts = remoteHosts?.availableHosts ?? [];
  const canMapHost = Boolean(
    remoteMachine &&
    remoteHosts?.canEditAliases &&
    remoteHosts.setAlias &&
    availableAliasHosts.length > 0 &&
    (remoteStatus?.kind === "unmatched" || remoteStatus?.kind === "ambiguous"),
  );
  const canRemoveAlias = Boolean(
    remoteMachine &&
    remoteHosts?.canEditAliases &&
    remoteHosts.removeAlias &&
    configuredAlias &&
    remoteStatus?.kind === "unmatched",
  );

  useEffect(() => {
    if (!canMapHost) setMappingHost(false);
  }, [canMapHost]);

  const handleSaveAlias = useCallback(
    async (serverId: string): Promise<boolean> => {
      if (!remoteMachine || !remoteHosts?.setAlias) return false;
      const ok = await remoteHosts.setAlias(remoteMachine, serverId);
      if (ok) {
        const target = availableAliasHosts.find((host) => host.serverId === serverId);
        const targetLabel = target?.label.trim() || serverId;
        toast.show(`Mapped ${remoteMachine} to ${targetLabel}`, { variant: "success" });
        setMappingHost(false);
      }
      return ok;
    },
    [remoteMachine, remoteHosts, availableAliasHosts, toast],
  );

  const handleRemoveAlias = useCallback(async (): Promise<boolean> => {
    if (!remoteMachine || !remoteHosts?.removeAlias) return false;
    const ok = await remoteHosts.removeAlias(remoteMachine);
    if (ok) {
      toast.show(`Removed alias for ${remoteMachine}`, { variant: "info" });
      setMappingHost(false);
    }
    return ok;
  }, [remoteMachine, remoteHosts, toast]);

  if (!remoteBanner) return null;

  const remoteInstallCollapsible = Boolean(remoteBanner.showInstallCommand && canMapHost);
  const remoteInstallVisible = Boolean(
    remoteBanner.showInstallCommand && !mappingHost && (!remoteInstallCollapsible || showInstallCmd),
  );
  const remoteIconName = remoteBanner.tone === "warning" ? "TriangleAlert" : "Info";
  const remoteIconTone = remoteBanner.tone === "warning" ? styles.bannerIconWarning : styles.bannerIconAccent;
  const remoteIconColor = toneColor(theme, remoteBanner.tone);

  return (
    <View accessibilityRole="alert" style={styles.remoteCard}>
      <View style={styles.remoteCardHeader}>
        <View style={[styles.bannerIcon, remoteIconTone]} accessibilityElementsHidden importantForAccessibility="no">
          <Icon name={remoteIconName} size={14} color={remoteIconColor} />
        </View>
        <View style={styles.remoteCardBody}>
          <Text style={styles.bannerTitle}>{remoteBanner.title}</Text>
          <Text style={styles.bannerText}>{remoteBanner.text}</Text>
        </View>
      </View>
      {canMapHost && mappingHost && remoteMachine ? (
        <RemoteHostAliasPicker
          machine={remoteMachine}
          availableHosts={availableAliasHosts}
          currentAliasServerId={configuredAlias}
          saving={Boolean(remoteHosts?.savingAliases)}
          saveError={remoteHosts?.aliasSaveError ?? null}
          onSave={handleSaveAlias}
          onRemove={canRemoveAlias ? handleRemoveAlias : undefined}
          onCancel={() => setMappingHost(false)}
          theme={theme}
          styles={styles}
        />
      ) : canMapHost || canRemoveAlias ? (
        <>
          <View style={styles.actions}>
            {canMapHost ? (
              <Button
                kind="secondary"
                label={configuredAlias ? "Change Paseo host" : "Map to Paseo host"}
                disabled={Boolean(remoteHosts?.savingAliases)}
                onPress={() => setMappingHost(true)}
                styles={styles}
              />
            ) : null}
            {canRemoveAlias ? (
              <Button
                kind="outline"
                label="Remove alias"
                disabled={Boolean(remoteHosts?.savingAliases)}
                onPress={() => void handleRemoveAlias()}
                styles={styles}
              />
            ) : null}
            {remoteInstallCollapsible ? (
              <Button
                kind="outline"
                label={showInstallCmd ? "Hide install command" : "Show install command"}
                onPress={() => setShowInstallCmd((prev) => !prev)}
                styles={styles}
              />
            ) : null}
          </View>
          <ErrorText error={remoteHosts?.aliasSaveError} styles={styles} />
        </>
      ) : null}
      {remoteInstallVisible ? (
        <View style={styles.codeBox}>
          <Text style={[styles.mono, styles.grow]} selectable>{PASEO_MUX_INSTALL_COMMAND}</Text>
          <Button label="Copy" accessibilityLabel="Copy setup command" onPress={() => onCopyText(PASEO_MUX_INSTALL_COMMAND)} styles={styles} />
        </View>
      ) : null}
    </View>
  );
}
