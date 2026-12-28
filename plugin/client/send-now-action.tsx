import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import * as PaseoClient from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon } from "@getpaseo/plugin/client/ui";
import { muxSteersSendNowRpc, type SendNowResult } from "../shared/pending-steers.js";
import { HIT, paletteFor, SPACE, type WebPressableState } from "./ui/styles.js";

export const SEND_NOW_LABEL = "Send now";
export const SEND_NOW_DESCRIPTION =
  "Sends all queued messages, including any typed in the terminal, and interrupts the current reply.";
const SEND_NOW_UNKNOWN = "Send now may not have gone through. Check the terminal.";

type SendNowRpc = (input: { agentId: string }) => Promise<SendNowResult>;

const noopUseRpc = (): null => null;
const noopUseToast = (): null => null;

/** Both hooks are missing on older Paseo clients; the button then does not render. */
function useSendNowRpc(): SendNowRpc | null {
  const hook = (PaseoClient as Partial<typeof PaseoClient>).useRpc;
  const rpc = typeof hook === "function" ? hook(muxSteersSendNowRpc) : noopUseRpc();
  return typeof rpc === "function" ? (rpc as SendNowRpc) : null;
}

function useOptionalToast(): ReturnType<typeof PaseoUi.useToast> | null {
  const hook = (PaseoUi as Partial<typeof PaseoUi>).useToast;
  return typeof hook === "function" ? hook() : noopUseToast();
}

/** The queued-messages card's "Send now"; shown only when the server offers it (`canSendNow`). */
export function SendNowAction({ agentId, theme, compact }: { agentId: string; theme: PluginTheme; compact: boolean }) {
  const send = useSendNowRpc();
  const toast = useOptionalToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  if (!send) return null;
  const palette = paletteFor(theme);

  const fail = (message: string) => {
    if (toast?.error) toast.error(message);
    else if (mountedRef.current) setError(message);
  };
  const press = async () => {
    // A ref, not the state: two presses can land before the disabled state renders.
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await send({ agentId });
      if (result.result === "sent") toast?.show?.("Sent the queued messages", { variant: "success" });
      else if (result.result === "refused") fail(`Nothing was sent. ${result.reason ?? ""}`.trim());
      else fail(result.reason ?? SEND_NOW_UNKNOWN);
    } catch {
      fail(SEND_NOW_UNKNOWN);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <View style={{ gap: SPACE.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Send all queued messages now and interrupt the current reply"
        accessibilityState={{ disabled: busy, busy }}
        aria-busy={busy}
        disabled={busy}
        onPress={() => {
          void press();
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
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          },
          hovered && !busy && { opacity: 0.92 },
          focused && !busy && { outlineWidth: 2, outlineStyle: "solid", outlineColor: palette.borderFocus, outlineOffset: 1 },
          pressed && !busy && { opacity: 0.8 },
          busy && { opacity: 0.5 },
        ]}
      >
        <View accessibilityElementsHidden importantForAccessibility="no">
          <Icon name="Send" size={13} color={theme.colors.foreground} />
        </View>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }} numberOfLines={1}>
          {busy ? "Sending…" : SEND_NOW_LABEL}
        </Text>
      </Pressable>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{SEND_NOW_DESCRIPTION}</Text>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: palette.statusDanger, fontSize: 12, lineHeight: 17 }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
