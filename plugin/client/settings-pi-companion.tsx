import { useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { muxCompanionRpc } from "../shared/rpc.js";
import { errorMessage } from "./helpers.js";
import { PI_COMPANION_QUERY_KEY, useInstallCompanion } from "./ui/hooks.js";
import { Banner, Button } from "./ui/primitives.js";
import { paletteFor, useStyles } from "./ui/styles.js";

/**
 * The Pi input companion's state, with the one action that fixes it. Installing is always this explicit press (or the
 * same button on the Mux screen); the plugin never installs it by itself.
 */
export function PiCompanion({ theme, compact }: { theme: PluginSurfaceProps["theme"]; compact: boolean }) {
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
