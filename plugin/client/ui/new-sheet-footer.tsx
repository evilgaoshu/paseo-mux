import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import type { LaunchBackendWire } from "../../shared/rpc.js";
import { backendLabel } from "../helpers-backend.js";
import { validateFolder, workspaceText } from "../helpers-place.js";
import { ErrorText } from "./primitives.js";
import type { Styles } from "./styles.js";

/**
 * Where submitting puts the new pane, in one sentence. It must stay true for what the daemon does: a terminal outside a
 * picked workspace always gets a new workspace, but an agent gets a tab in a workspace already in that folder when
 * there is one (`server/launch.ts`), so for an agent only the new pane is promised.
 */
export function newSheetSummary({ needsChoice, tabIn, folder, backend, terminal }: {
  needsChoice: boolean;
  /** The picked workspace, when the new pane really is a tab in it. */
  tabIn: { number: number; label: string } | null;
  /** Shown as given: a typed path is not rewritten, as `~` may be another home on the daemon. */
  folder: string;
  /** Null when it is not known which backend will be used. */
  backend: LaunchBackendWire | null;
  terminal: boolean;
}): string {
  if (needsChoice) return "Pick a workspace above, or New folder…";
  const named = backend && backend !== "auto" ? backendLabel(backend) : null;
  if (tabIn) return `New tab in ${workspaceText(tabIn)}${named ? ` · ${named}` : ""}`;
  if (validateFolder(folder)) return "Enter a folder to continue";
  const noun = terminal ? "workspace" : "pane";
  return `New ${named ? `${named} ` : ""}${noun} in ${folder.trim()}${backend === "auto" ? " · Auto backend" : ""}`;
}

/** The sheet's pinned foot: the error, then the summary (or why Start is off) next to the primary button. */
export function NewSheetFooter({ summary, warn, blockedReason, error, children, styles }: {
  summary: string;
  warn: boolean;
  blockedReason: string | null;
  error: string | null;
  /** The primary button. */
  children: ReactNode;
  styles: Styles;
}) {
  return (
    <View style={styles.newSheetFooter}>
      {/* A failed launch can quote several lines of the pane: bounded, so it never pushes the button away. */}
      {error ? <ScrollView style={styles.newSheetError}><ErrorText error={error} styles={styles} /></ScrollView> : null}
      <View style={styles.newSheetFooterRow}>
        <View style={styles.newSheetSummary} accessibilityLiveRegion="polite" aria-live="polite">
          {blockedReason ? (
            <Text accessibilityRole="alert" style={styles.warning}>{blockedReason}</Text>
          ) : (
            <Text style={warn ? styles.newSheetSummaryWarn : styles.newSheetSummaryText}>{summary}</Text>
          )}
        </View>
        {children}
      </View>
    </View>
  );
}
