import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { muxPastSessionsRpc, type PastSessionRow, type PastSessionsResult } from "../../shared/past-sessions.js";
import { muxChatReadyRpc } from "../../shared/rpc.js";
import { bindMuxChat } from "../actions.js";
import { errorMessage } from "../helpers.js";
import { shortPath } from "../helpers-place.js";
import { agoText } from "../time.js";
import { OptionRow, RowCheck, sheetRowStyle, type RevealFn } from "./new-sheet-rows.js";
import { ErrorText } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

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
    close: () => setOpenKey(null),
    select: (session: PastSessionRow | null) => {
      setPicked(session && key !== null ? { key, id: session.id, title: session.title ?? UNTITLED } : null);
      setOpenKey(null);
    },
  };
}

export type ResumeSessionState = ReturnType<typeof useResumeSession>;

/** The "Session" row of `NewSheet` and, while open, the agent's saved sessions in the folder. */
export function SessionOption({ resume, agentLabel, starting, first, onToggle, onClose, reveal, navigation, theme, styles }: {
  resume: ResumeSessionState;
  agentLabel: string;
  starting: boolean;
  first: boolean;
  onToggle(): void;
  onClose(): void;
  reveal: RevealFn;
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
          <Text style={styles.strong} numberOfLines={1}>{title}</Text>
          {meta ? <Text style={styles.small} numberOfLines={1}>{meta}</Text> : null}
        </View>
        <RowCheck selected={free && selected} theme={theme} styles={styles} />
      </Pressable>
    );
  };

  const notice = (
    <>
      {pick && !resume.open ? (
        <Text style={styles.newSheetNote}>{`Continues this session in a new pane. What you set under Model and mode applies to it; ${agentLabel} decides the rest.`}</Text>
      ) : null}
      {openError ? <View style={styles.newSheetCardPad}><ErrorText error={openError} styles={styles} /></View> : null}
    </>
  );
  const note = (text: string) => <Text key={text} style={styles.newSheetNote}>{text}</Text>;

  return (
    <OptionRow
      name="Session"
      value={pick?.title ?? "New"}
      changed={pick !== null}
      expanded={resume.open}
      disabled={disabled}
      first={first}
      onToggle={onToggle}
      reveal={reveal}
      notice={notice}
      flush
      theme={theme}
      styles={styles}
    >
      {!loaded ? note("Loading sessions…") : null}
      {loaded && "error" in loaded ? note(`Could not load the sessions: ${loaded.error}`) : null}
      {result?.result.unavailable ? note(result.result.unavailable) : null}
      {result && !result.result.unavailable && sessions.length === 0 ? note(`No saved ${agentLabel} sessions found in this folder.`) : null}
      {sessions.length > 0 ? (
        <ScrollView style={[styles.newSheetListCard, styles.newSheetSublist]} nestedScrollEnabled keyboardShouldPersistTaps="handled">
          <View accessibilityRole="radiogroup" accessibilityLabel="Session">{[null, ...sessions].map(row)}</View>
        </ScrollView>
      ) : null}
      {result?.result.truncated && sessions.length > 0 ? note("Only the most recent sessions are listed.") : null}
      {refusals.map(note)}
    </OptionRow>
  );
}
