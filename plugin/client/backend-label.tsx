import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginSvgIcon } from "@getpaseo/plugin";
import { useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { BackendKind } from "../shared/rpc.js";
import { baseBackendName } from "../shared/experimental.js";
import { MUX_BACKEND_OPTION, MUX_ORIGIN_OPTION } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import { parseMuxBindingMeta } from "./binding-meta.js";

/** Line icons drawn like Paseo's neighbouring composer glyphs. Filter chips and rows keep the solid backend marks. */
function lineIcon(body: string): PluginSvgIcon {
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`,
  };
}

/** Paseo's base text size, so the label follows its neighbours. Apps older than the plugin theme's `fontSize` omit it. */
function baseFontSize(theme: object): number {
  return (theme as { readonly fontSize?: { readonly base?: number } }).fontSize?.base ?? 14;
}

/** Wider than the inline label ever gets: only a sheet, which stretches its items, gives it this much. */
const SHEET_MIN_WIDTH = 240;

const LINE_ICONS: Record<BackendKind, PluginSvgIcon> = {
  "herdr-core": lineIcon(
    '<path d="M8.9 5.3C6.3 6 4.2 7.5 2.8 9.7c-.9 1.5 0 3 1.7 3h2.3c1.3 0 2.1.9 2.1 2.1V18a3 3 0 0 0 3 3H21"/><path d="M8.9 5.3A5 5 0 1 1 13.6 12a3.1 3.1 0 1 1 1.9-5.6"/><path d="M18.6 8.6A3 3 0 0 1 21 11.5V21"/><path d="M7.2 8.8h.01"/>',
  ),
  rex: lineIcon(
    '<path d="M11.6 4.7C16.2 3.8 21.3 6.2 21.6 10.6C21.8 13.7 19.3 15.6 15.6 15.9L11.2 16.5L15.4 17.8C14.1 20.4 11.4 21.8 8.7 21.1C6.8 20.6 5.6 19.2 5.3 17.6C4.4 17.5 3.8 16.7 4.2 15.9L4.7 14.9C3.3 14.4 2.7 13 3.7 11.9L4.5 11C3.3 10.1 3.3 8.4 4.7 7.8L6.1 7.2C5.6 5.8 6.7 4.3 8.1 4.8L8.9 5.1C9.2 3.4 10.9 2.9 11.6 4.7Z"/><path d="M10 12.2v.6"/>',
  ),
  tmux: lineIcon('<rect x="3" y="3" width="18" height="18" rx="2.5"/><path d="M3 17.5h18M12 3v14.5M12 10.25h9"/>'),
};

/**
 * The backend of the pane a `/clear` or `/new` draft goes on in, or null for a draft that opens a new one. The daemon
 * drops the origin from the shown options, and offers Paseo's **Backend** select, when that pane cannot be reused.
 */
function draftBackend(options: Readonly<Record<string, unknown>> | undefined): BackendKind | null {
  const origin = options?.[MUX_ORIGIN_OPTION] as { terminalId?: unknown } | null | undefined;
  const terminalId = typeof origin?.terminalId === "string" ? origin.terminalId : "";
  if (remoteHostOf(terminalId) !== null) return null;
  const backend = terminalId.startsWith("hc:")
    ? "herdr-core"
    : terminalId.startsWith("rex:") ? "rex" : terminalId.startsWith("tmux:") ? "tmux" : null;
  const chosen = options?.[MUX_BACKEND_OPTION];
  return typeof chosen === "string" && chosen !== "auto" && chosen !== backend ? null : backend;
}

/**
 * Names the terminal backend of a Mux chat next to Paseo's mode selector, also in the draft `/clear` leaves, which goes
 * on in the same pane. Not a control: a chat cannot change its backend, and new chats have Paseo's own **Backend** select.
 *
 * Phones and narrow panes move plugin items into a sheet, where this is a settings row. Paseo does not tell an item
 * where it sits, and `layout.compact` stays false in a narrow desktop pane, so the measured width decides there.
 */
export function MuxBackendLabel({ theme, layout }: PluginComposerItemProps) {
  const { context, agent } = useComposer();
  const [stretched, setStretched] = useState(false);
  if (!agent.provider?.startsWith("mux-")) return null;
  const backend = context === "agent" ? parseMuxBindingMeta(agent.metadata)?.backend
    : context === "draft" ? draftBackend(agent.options) : null;
  if (!backend) return null;
  const name = baseBackendName(backend);
  const { foreground, foregroundMuted, surface1, border } = theme.colors;
  const text = { fontSize: baseFontSize(theme) };
  const icon = <Icon icon={LINE_ICONS[backend]} size={16} color={foregroundMuted} />;
  const row = layout.compact || stretched;
  const value = <Text style={[text, { color: foregroundMuted }]} numberOfLines={1}>{name}</Text>;
  return (
    <View
      style={row ? [styles.sheetRow, { backgroundColor: surface1, borderColor: border }] : styles.toolbar}
      onLayout={(event) => setStretched(event.nativeEvent.layout.width > SHEET_MIN_WIDTH)}
      accessible
      accessibilityLabel={`Backend: ${name}`}
      testID="mux-backend-label"
    >
      {row ? (
        <>
          {icon}
          <Text style={[styles.rowLabel, text, { color: foreground }]} numberOfLines={1}>Backend</Text>
        </>
      ) : icon}
      {value}
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, paddingHorizontal: 8 },
  // Sized like the sheet's own one-row cards (Model, Thinking), so icon, label and value line up with theirs.
  sheetRow: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 46, paddingHorizontal: 16, borderWidth: 1, borderRadius: 8 },
  rowLabel: { flex: 1, minWidth: 0 },
});
