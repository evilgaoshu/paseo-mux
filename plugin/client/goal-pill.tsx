import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  usePaseo,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import * as PaseoClient from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { ComposerPill, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { muxGoalGetRpc, type GoalDetail, type GoalStatus } from "../shared/goal.js";
import { errorMessage } from "./helpers.js";
import { selectIsLiveMuxAgent, useMuxAgentDetail } from "./home.js";
import { HIT, paletteFor, SPACE, type WebPressableState } from "./ui/styles.js";

export const GOAL_PILL_LABELS: Readonly<Record<GoalStatus, string>> = {
  active: "Goal active",
  paused: "Goal paused",
  blocked: "Goal blocked",
  limited: "Goal limit reached",
};
export const CLEAR_GOAL_LABEL = "Clear goal";
/** How long after a sent clear the button stays off while the status has not changed. */
export const CLEAR_GOAL_RETRY_MS = 15_000;
/** How often an open popover asks again: the reason and the number of checks change without the status doing so. */
export const GOAL_REFRESH_MS = 3_000;

type GoalRpc = (input: { agentId: string }) => Promise<GoalDetail | null>;
type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "failed" }
  | { readonly state: "ready"; readonly goal: GoalDetail | null };

const noopHook = (): null => null;

function useOptionalGoalRpc(): GoalRpc | null {
  const hook = (PaseoClient as Partial<typeof PaseoClient>).useRpc;
  const rpc = typeof hook === "function" ? hook(muxGoalGetRpc) : noopHook();
  return typeof rpc === "function" ? (rpc as GoalRpc) : null;
}

function useOptionalToast(): ReturnType<typeof PaseoUi.useToast> | null {
  const hook = (PaseoUi as Partial<typeof PaseoUi>).useToast;
  return typeof hook === "function" ? hook() : noopHook();
}

/** Changes when a card appears or goes, and when the turn starts or ends. */
const selectActivity = (agent: { status?: string; attentionReason?: string | null }): string =>
  `${agent.status ?? ""}:${agent.attentionReason ?? ""}`;

export function GoalPopover({ agentId, theme, layout }: PluginComposerPillPopoverProps) {
  const meta = useMuxAgentDetail(agentId)?.muxMeta ?? null;
  const activity = useAgent(agentId, selectActivity);
  const paseo = usePaseo();
  const getGoal = useOptionalGoalRpc();
  const toast = useOptionalToast();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const getGoalRef = useRef(getGoal);
  getGoalRef.current = getGoal;
  const status = meta?.goalStatus ?? null;
  const overlay = meta?.terminalOverlay ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new status is the confirmation the sent note waits for.
  useEffect(() => {
    setSent(false);
    setError(null);
  }, [agentId, status]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these changes means the goal or whether it can be cleared may have changed.
  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = getGoalRef.current;
    if (!load) {
      setLoaded({ state: "failed" });
      return;
    }
    // The next request waits for this one, so a slow host is never asked twice at once.
    const refresh = () => load({ agentId })
      .then(
        (goal) => { if (!stale) setLoaded({ state: "ready", goal }); },
        // A failed refresh keeps what is shown.
        () => { if (!stale) setLoaded((shown) => (shown.state === "ready" ? shown : { state: "failed" })); },
      )
      .finally(() => { if (!stale) timer = setTimeout(refresh, GOAL_REFRESH_MS); });
    void refresh();
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [agentId, status, overlay, meta?.outcome, activity]);

  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(false), CLEAR_GOAL_RETRY_MS);
    return () => clearTimeout(timer);
  }, [sent]);

  const c = theme.colors;
  const palette = paletteFor(theme);
  const compact = Boolean(layout?.compact);
  const goal = loaded.state === "ready" ? loaded.goal : null;

  const fail = (message: string) => {
    if (mountedRef.current) setError(message);
    toast?.error?.(message);
  };
  const clear = async () => {
    // A ref, not the state: two presses can land before the disabled state renders.
    if (inFlightRef.current || !getGoal) return;
    inFlightRef.current = true;
    setSending(true);
    setError(null);
    try {
      // Asked again right before sending: a card, a panel or a lost connection may have appeared since.
      const current = await getGoal({ agentId });
      if (mountedRef.current) setLoaded({ state: "ready", goal: current });
      if (!current) return;
      if (current.unavailable) return fail(`Nothing was sent. ${current.unavailable}`);
      // As a steer, so the running turn goes on. One case is left: if Mux refuses the steer (for example a draft in the
      // terminal's input box), Paseo stops the turn and sends it again, as it does for any message from the composer.
      await paseo.agents.ref(agentId).send(current.clearCommand, { activeTurnBehavior: "steer" });
      if (mountedRef.current) setSent(true);
    } catch (cause) {
      fail(`The goal was not cleared: ${errorMessage(cause)}`);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  };

  const unavailable =
    meta?.outcome === "readonly"
      ? "This conversation is read-only."
      : overlay !== null && overlay !== "closed"
        ? "A panel may be open in the terminal."
        : (goal?.unavailable ?? null);
  const disabled = sending || sent || unavailable !== null;
  const label = { color: c.foregroundMuted, fontSize: 12, fontWeight: "600" as const };
  const body = { color: c.foreground, fontSize: 13, lineHeight: 18 };
  const note = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 };

  return (
    <View style={{ padding: SPACE.md, gap: SPACE.sm, maxWidth: "100%" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name="Target" size={14} color={status === "active" || status === null ? palette.readableAccent : palette.statusWarning} />
        <Text accessibilityRole="header" style={{ color: c.foreground, fontSize: 14, fontWeight: "600", flex: 1, minWidth: 0 }}>
          {goal ? GOAL_PILL_LABELS[goal.status] : "Goal"}
        </Text>
      </View>
      {loaded.state === "loading" ? <Text style={note}>Loading the goal…</Text> : null}
      {loaded.state === "failed" ? (
        <Text accessibilityRole="alert" style={{ ...note, color: palette.statusDanger }}>
          The goal could not be loaded. Close this and open it again.
        </Text>
      ) : null}
      {loaded.state === "ready" && !goal ? <Text style={note}>No goal is set.</Text> : null}
      {goal ? (
        <>
          <ScrollView style={{ maxHeight: compact ? 260 : 240 }} contentContainerStyle={{ gap: SPACE.sm }}>
            <View style={{ gap: 2 }}>
              <Text style={label}>Condition</Text>
              <Text selectable style={body}>{goal.condition}</Text>
            </View>
            {goal.reason ? (
              <View style={{ gap: 2 }}>
                <Text style={label}>Last check: not met yet</Text>
                <Text selectable style={body}>{goal.reason}</Text>
              </View>
            ) : null}
            {goal.checks !== undefined ? <Text style={note}>{`Checks so far: ${goal.checks}`}</Text> : null}
          </ScrollView>
          <View style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: SPACE.sm, gap: SPACE.xs }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={CLEAR_GOAL_LABEL}
              accessibilityState={{ disabled, busy: sending }}
              aria-busy={sending}
              disabled={disabled}
              onPress={() => {
                void clear();
              }}
              style={({ pressed, hovered, focused }: WebPressableState) => [
                {
                  minHeight: compact ? HIT : 32,
                  alignSelf: compact ? ("stretch" as const) : ("flex-start" as const),
                  paddingHorizontal: SPACE.md,
                  borderRadius: 9999,
                  borderWidth: 1,
                  borderColor: palette.pillBorder,
                  backgroundColor: palette.surface3,
                  flexDirection: "row" as const,
                  alignItems: "center" as const,
                  justifyContent: "center" as const,
                  gap: 6,
                },
                hovered && !disabled && { opacity: 0.92 },
                focused && !disabled && { outlineWidth: 2, outlineStyle: "solid", outlineColor: palette.borderFocus, outlineOffset: 1 },
                pressed && !disabled && { opacity: 0.8 },
                disabled && { opacity: 0.5 },
              ]}
            >
              <View accessibilityElementsHidden importantForAccessibility="no">
                <Icon name="X" size={13} color={c.foreground} />
              </View>
              <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }} numberOfLines={1}>
                {sending ? "Sending…" : CLEAR_GOAL_LABEL}
              </Text>
            </Pressable>
            {sent ? (
              <Text accessibilityLiveRegion="polite" style={note}>
                {`Sent ${goal.clearCommand}. The goal stays shown until the terminal confirms it.`}
              </Text>
            ) : null}
            {unavailable ? <Text style={note}>{unavailable}</Text> : null}
            {error ? (
              <Text accessibilityRole="alert" style={{ ...note, color: palette.statusDanger }}>{error}</Text>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}

function MuxGoalPillActive({ agentId, openPopover }: {
  agentId: string;
  openPopover: PluginComposerPillItemProps["openPopover"];
}) {
  const status = useMuxAgentDetail(agentId)?.muxMeta?.goalStatus ?? null;
  if (!status) return null;
  return (
    <ComposerPill
      icon="Target"
      label={GOAL_PILL_LABELS[status]}
      title="Show the goal of this conversation"
      onPress={() => openPopover(GoalPopover)}
    />
  );
}

/**
 * Composer pill shown while a live Mux chat's agent has a goal. Exported as a plain function component (never
 * `React.memo`).
 */
export function MuxGoalPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const isLiveMuxAgent = useAgent(agentId, selectIsLiveMuxAgent);
  if (!agentId || !isLiveMuxAgent || typeof openPopover !== "function") return null;
  return <MuxGoalPillActive agentId={agentId} openPopover={openPopover} />;
}
