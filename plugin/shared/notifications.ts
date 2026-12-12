/**
 * Shared screen ID and notification payload contract between the server notifier (`server/notifications.ts`)
 * and the client open handler (`client/notifications.ts`). Pure TypeScript — no Node built-ins or React Native.
 */

export const OVERVIEW_SCREEN_ID = "mux-overview";

export type MuxNotificationKind = "blocked" | "finished";

export interface MuxNotificationData {
  readonly kind: MuxNotificationKind;
  readonly terminalId: string;
  readonly agentId?: string;
  readonly paneId?: string;
}

/** Build URL-safe screen params that open the Mux overview focused on a pane. */
export function buildOverviewFocusParams(
  terminalId?: string | null,
  kind?: MuxNotificationKind | null,
): Record<string, string> {
  const params: Record<string, string> = {};
  if (kind === "blocked" || kind === "finished") {
    params.filter = kind;
  }
  const trimmed = terminalId?.trim();
  if (trimmed) {
    params.focus = trimmed;
  }
  return params;
}

/** Safely extract structured Mux notification metadata from Paseo's frozen `event.data` object. */
export function parseMuxNotificationData(raw: unknown): MuxNotificationData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "blocked" && kind !== "finished") return null;
  const terminalId = typeof record.terminalId === "string" ? record.terminalId.trim() : "";
  if (!terminalId) return null;
  const agentId = typeof record.agentId === "string" && record.agentId.trim() ? record.agentId.trim() : undefined;
  const paneId = typeof record.paneId === "string" && record.paneId.trim() ? record.paneId.trim() : undefined;
  return {
    kind,
    terminalId,
    ...(agentId ? { agentId } : {}),
    ...(paneId ? { paneId } : {}),
  };
}
