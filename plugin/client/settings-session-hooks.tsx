import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { SessionHooksPanel } from "./ui/session-hooks-panel.js";
import { useStyles } from "./ui/styles.js";

/** Optional session hooks status and explicit install/remove controls in Settings -> Plugins -> Mux. */
export function SessionHooksSection({ theme, compact }: { theme: PluginSurfaceProps["theme"]; compact: boolean }) {
  const styles = useStyles(theme, compact);
  return (
    <SettingsSection title="Session hooks">
      <SessionHooksPanel theme={theme} styles={styles} />
    </SettingsSection>
  );
}
