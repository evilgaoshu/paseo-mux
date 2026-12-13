import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import * as pluginClient from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { syncRemoteHostAliases } from "./cross-host-viewer.js";
import {
  filterAliasTargetHosts,
  formatRemoteHostOptionLabel,
  normalizeRemoteHostAliases,
  validateRemoteHostAlias,
  type RemoteHostSummary,
} from "./helpers.js";
import { Button } from "./ui/primitives.js";
import type { Styles } from "./ui/styles.js";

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

export function RemoteHostAliasesSection({
  remoteHostAliases,
  currentServerId,
  saving,
  styles,
  dangerStyle,
  onSaveAliases,
}: {
  remoteHostAliases: Record<string, string> | undefined;
  currentServerId: string | null;
  saving: boolean;
  styles: Styles;
  dangerStyle: { color: string };
  onSaveAliases(remoteHostAliases: Record<string, string>): Promise<boolean>;
}) {
  const { supported: hostsSupported, hosts } = useSafeSettingsHosts();
  const [aliasMachine, setAliasMachine] = useState("");
  const [aliasServerId, setAliasServerId] = useState("");
  const [aliasFormKey, setAliasFormKey] = useState(0);
  const [aliasError, setAliasError] = useState<string | null>(null);

  const availableAliasHosts = useMemo(
    () => filterAliasTargetHosts(hosts, currentServerId),
    [hosts, currentServerId],
  );
  const normalizedAliases = useMemo(
    () => normalizeRemoteHostAliases(remoteHostAliases),
    [remoteHostAliases],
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
    if (await onSaveAliases(nextAliases)) {
      syncRemoteHostAliases(nextAliases);
      setAliasMachine("");
      setAliasServerId("");
      setAliasFormKey((k) => k + 1);
    }
  }, [aliasMachine, effectiveAliasServerId, availableAliasHosts, currentServerId, normalizedAliases, onSaveAliases]);

  const removeRemoteHostAlias = useCallback(
    async (machine: string) => {
      if (!Object.hasOwn(normalizedAliases, machine)) return;
      setAliasError(null);
      const { [machine]: _removed, ...rest } = normalizedAliases;
      if (await onSaveAliases(rest)) {
        syncRemoteHostAliases(rest);
      }
    },
    [normalizedAliases, onSaveAliases],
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

  return (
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
                disabled={saving}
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
              disabled={saving}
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
              disabled={saving}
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
              actionLabel={saving ? "Saving…" : aliasExists ? "Update" : "Save"}
              disabled={saving || !trimmedAliasMachine || !effectiveAliasServerId}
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
        <Text accessibilityRole="alert" style={dangerStyle}>
          {aliasError}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
