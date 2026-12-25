import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { muxPastSessionsRpc, type PastSessionRow, type PastSessionsResult } from "../../shared/past-sessions.js";
import { muxChatReadyRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import { errorMessage } from "../helpers.js";
import { shortPath } from "../helpers-place.js";
import { agoText } from "../time.js";
import { SheetChevron, sheetRowStyle } from "./new-sheet-launch-config.js";
import { ErrorText, SheetSection } from "./primitives.js";
import { toneColor, type Navigation, type Styles, type Theme } from "./styles.js";

/** The default choice: nothing is resumed. */
export const NEW_SESSION_LABEL = "New session";
const UNTITLED = "Untitled session";

type Loaded = { key: string; at: number; result: PastSessionsResult } | { key: string; error: string };

/**
 * The saved session to resume, for one agent in one folder. Nothing is read until the user opens the list, and each
 * opening reads it again, because sessions start and stop. A pick never carries over to another agent or folder.
 */
export function useResumeSession(provider: string | null, cwd: string | null) {
  const list = useRpc(muxPastSessionsRpc);
  const listRef = useRef(list);
  listRef.current = list;
  const key = provider && cwd ? `${provider}\0${cwd}` : null;
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [picked, setPicked] = useState<{ key: string; id: string; title: string } | null>(null);
  const open = key !== null && openKey === key;

  useEffect(() => {
    if (!open || !provider || !cwd || key === null) return;
    let active = true;
    setLoaded(null);
    void listRef.current({ provider, cwd }).then(
      (result) => { if (active) setLoaded({ key, at: Date.now(), result }); },
      (error: unknown) => { if (active) setLoaded({ key, error: errorMessage(error) }); },
    );
    return () => { active = false; };
  }, [open, provider, cwd, key]);

  const pick = picked !== null && picked.key === key ? picked : null;
  return {
    target: key !== null ? { provider: provider!, cwd: cwd! } : null,
    open,
    loaded: open && loaded?.key === key ? loaded : null,
    pick,
    toggleOpen: () => setOpenKey(open ? null : key),
    select: (session: PastSessionRow | null) => {
      setPicked(session && key !== null ? { key, id: session.id, title: session.title ?? UNTITLED } : null);
      setOpenKey(null);
    },
  };
}

export type ResumeSessionState = ReturnType<typeof useResumeSession>;

/** Collapsed "Resume session" row of `NewSheet` and, once opened, the agent's saved sessions in the folder. */
export function ResumeSection({ resume, agentLabel, starting, onClose, navigation, theme, styles }: {
  resume: ResumeSessionState;
  agentLabel: string;
  starting: boolean;
  onClose(): void;
  navigation: Navigation;
  theme: Theme;
  styles: Styles;
}) {
  const paseo = usePaseo();
  const ready = useRpc(muxChatReadyRpc);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const { target, loaded, pick } = resume;
  if (!target) return null;
  const disabled = starting || opening;
  const summary = pick?.title ?? NEW_SESSION_LABEL;
  const result = loaded && "result" in loaded ? loaded : null;
  const sessions = result?.result.sessions ?? [];
  const refusals = [...new Set(sessions.flatMap((session) => session.refusal ?? []))];

  const openChat = async (pane: NonNullable<PastSessionRow["pane"]>) => {
    if (disabled || !navigation) return;
    setOpening(true);
    setOpenError(null);
    try {
      const agentId = pane.agentId ?? (await bindMuxChat(paseo, ready, { ...pane, provider: target.provider }, shortPath(target.cwd)));
      onClose();
      navigation.openAgent({ agentId });
    } catch (error) {
      setOpenError(errorMessage(error));
    } finally {
      setOpening(false);
    }
  };

  const row = (session: PastSessionRow | null, index: number) => {
    const selected = (pick?.id ?? null) === (session?.id ?? null);
    const pane = session?.pane ?? null;
    const free = session === null || session.use === "free";
    const rowDisabled = disabled || (!free && (!pane || !navigation));
    const title = session ? session.title ?? UNTITLED : NEW_SESSION_LABEL;
    const meta = session
      ? [agoText(session.updatedAt, result!.at, false), pane ? "Already open, open its chat" : session.use === "running" ? "Already open" : free ? null : "May be open"].filter(Boolean).join(" · ")
      : null;
    return (
      <Pressable
        key={session?.id ?? "new"}
        accessibilityRole={free ? "radio" : "button"}
        accessibilityState={free ? { checked: selected, disabled: rowDisabled } : { disabled: rowDisabled }}
        {...(free ? { "aria-checked": selected } : {})}
        accessibilityLabel={meta ? `${title}, ${meta}` : title}
        disabled={rowDisabled}
        onPress={() => (free ? resume.select(session) : void openChat(pane!))}
        style={sheetRowStyle(styles, rowDisabled, index === 0, free && selected)}
      >
        <View style={styles.grow}>
          <Text style={free && selected ? [styles.strong, { color: toneColor(theme, "accent") }] : styles.strong} numberOfLines={1}>{title}</Text>
          {meta ? <Text style={styles.small} numberOfLines={1}>{meta}</Text> : null}
        </View>
        {free && selected ? (
          <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
            <Icon name="Check" size={15} color={toneColor(theme, "accent")} />
          </View>
        ) : null}
      </Pressable>
    );
  };

  return (
    <SheetSection label="Resume session" styles={styles}>
      <View style={styles.card}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Resume session, ${summary}`}
          accessibilityState={{ expanded: resume.open, disabled }}
          disabled={disabled}
          onPress={resume.toggleOpen}
          style={sheetRowStyle(styles, disabled, true)}
        >
          <View style={styles.grow}>
            <Text style={styles.strong} numberOfLines={1}>{summary}</Text>
          </View>
          <SheetChevron expanded={resume.open} theme={theme} styles={styles} />
        </Pressable>
      </View>
      {pick && !resume.open ? (
        <Text style={styles.small}>{`Continues this session in a new pane. Agent options you set below apply to it; ${agentLabel} decides the rest.`}</Text>
      ) : null}
      {resume.open && !loaded ? <Text style={styles.small}>Loading sessions…</Text> : null}
      {loaded && "error" in loaded ? <Text style={styles.small}>{`Could not load the sessions: ${loaded.error}`}</Text> : null}
      {result?.result.unavailable ? <Text style={styles.small}>{result.result.unavailable}</Text> : null}
      {result && !result.result.unavailable && sessions.length === 0 ? (
        <Text style={styles.small}>{`No saved ${agentLabel} sessions found in this folder.`}</Text>
      ) : null}
      {sessions.length > 0 ? (
        <View style={styles.card}>
          <ScrollView style={styles.newSheetListCard} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            <View accessibilityRole="radiogroup" accessibilityLabel="Resume session">{[null, ...sessions].map(row)}</View>
          </ScrollView>
        </View>
      ) : null}
      {result?.result.truncated && sessions.length > 0 ? <Text style={styles.small}>Only the most recent sessions are listed.</Text> : null}
      {refusals.map((refusal) => <Text key={refusal} style={styles.small}>{refusal}</Text>)}
      <ErrorText error={openError} styles={styles} />
    </SheetSection>
  );
}
