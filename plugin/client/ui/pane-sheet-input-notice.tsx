import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { compactHomePath, type CompanionNotice } from "../helpers.js";
import type { FlatAgent } from "../view.js";
import type { useInstallCompanion } from "./hooks.js";
import { Banner, Button } from "./primitives.js";
import type { Styles, Theme } from "./styles.js";

export function PaneSheetInputNotice({ agent, piCompanion, localPi, degraded, readOnly, idle, canRestartAction, busy, installCompanion, theme, styles }: {
  agent: FlatAgent["agent"];
  piCompanion: CompanionNotice | null;
  localPi: boolean;
  degraded: boolean;
  readOnly: boolean;
  idle: boolean;
  canRestartAction: boolean;
  busy: boolean;
  installCompanion: ReturnType<typeof useInstallCompanion>;
  theme: Theme;
  styles: Styles;
}) {
  const [confirmReplaceCompanion, setConfirmReplaceCompanion] = useState(false);
  const companionTarget = useMemo(() => ({ terminalId: agent.terminalId, paneId: agent.paneId }), [agent.terminalId, agent.paneId]);
  const replacingCompanion = piCompanion?.action === "replace";
  const updatingCompanion = piCompanion?.state === "outdated";
  const confirmingReplaceCompanion = replacingCompanion && confirmReplaceCompanion;

  useEffect(() => {
    if (!replacingCompanion) setConfirmReplaceCompanion(false);
  }, [replacingCompanion]);

  const companionPath = compactHomePath(piCompanion?.path);
  const companionTitle = !piCompanion
    ? null
    : replacingCompanion
      ? "Companion path occupied"
      : updatingCompanion
        ? "Pi companion outdated"
        : piCompanion.state === "unknown"
          ? "Couldn't check Pi companion"
          : degraded
            ? "Fallback input"
            : readOnly
              ? "Read-only"
              : "Pi companion not installed";
  const companionText = !piCompanion
    ? null
    : replacingCompanion
      ? `Another file exists${companionPath ? ` at ${companionPath}` : ""}. Inspect before replacing.`
      : updatingCompanion
        ? `Update Pi companion${companionPath ? ` (${companionPath})` : ""} & reload`
        : piCompanion.state === "unknown"
          ? "See Settings → Plugins → Mux for help."
          : `Install Pi companion${companionPath ? ` (${companionPath})` : ""} for draft guard & model switch`;
  const companionButtonLabel = replacingCompanion
    ? (installCompanion.isPending ? "Replacing…" : "Replace")
    : updatingCompanion
      ? (installCompanion.isPending ? "Updating…" : "Update")
      : (installCompanion.isPending ? "Installing…" : "Install");

  return (
    <>
      {piCompanion ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>{companionTitle}</Text>
            <Text style={styles.noticeRowText} selectable>{companionText}</Text>
          </View>
          {piCompanion.action && !confirmingReplaceCompanion ? (
            <Button
              kind={replacingCompanion ? "destructive" : "secondary"}
              label={companionButtonLabel}
              accessibilityLabel={piCompanion.actionLabel ?? companionButtonLabel}
              disabled={busy}
              onPress={
                replacingCompanion
                  ? () => setConfirmReplaceCompanion(true)
                  : () => installCompanion.mutate({ action: piCompanion.action!, target: companionTarget })
              }
              styles={styles}
            />
          ) : null}
        </View>
      ) : degraded ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>Fallback input</Text>
            <Text style={styles.noticeRowText} selectable>
              {localPi
                ? (idle
                  ? "Companion not active for this process — reload to enable exact draft/dialog guards & model switch"
                  : "Companion not active yet — run /reload in Pi or wait until idle")
                : "Remote Pi uses backend input (best-effort screen draft check only; no dialog guard or live model switching)"}
            </Text>
          </View>
          {localPi && idle ? (
            <Button
              kind="secondary"
              label={installCompanion.isPending ? "Reloading…" : "Reload"}
              accessibilityLabel="Reload Pi to enable companion"
              disabled={busy}
              onPress={() => installCompanion.mutate({ action: "reload", target: companionTarget })}
              styles={styles}
            />
          ) : null}
        </View>
      ) : readOnly ? (
        <View style={styles.noticeRow}>
          <View style={styles.noticeRowBody}>
            <Text style={styles.noticeRowTitle}>Read-only</Text>
            <Text style={styles.noticeRowText} selectable>
              {canRestartAction
                ? (idle ? "Paseo can't verify live input for this agent. Restart to enable input." : "Paseo can't verify live input. Restart becomes available once idle.")
                : "Paseo can't verify live input for this agent."}
            </Text>
          </View>
        </View>
      ) : null}

      {confirmingReplaceCompanion ? (
        <Banner
          tone="danger"
          title="Replace existing file?"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={installCompanion.isPending ? "Replacing…" : "Replace"}
                disabled={busy}
                onPress={() => {
                  if (busy) return;
                  installCompanion.mutate({ action: "replace", target: companionTarget }, { onSuccess: () => setConfirmReplaceCompanion(false) });
                }}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={installCompanion.isPending}
                onPress={() => setConfirmReplaceCompanion(false)}
                styles={styles}
              />
            </>
          )}
        >
          {"This overwrites the existing file in Pi's extensions folder with this plugin's input companion. Any custom contents in that file will be lost."}
        </Banner>
      ) : null}
    </>
  );
}
