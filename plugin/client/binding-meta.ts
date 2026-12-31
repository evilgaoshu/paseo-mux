import { backendKindSchema, TerminalOverlayStateSchema, type BackendKind, type TerminalOverlayStateWire } from "../shared/rpc.js";
import { goalStatusSchema, type GoalStatus } from "../shared/goal.js";
import { parseBackgroundCount } from "./background-shells.js";
import { localTerminalIdOnRemote, remoteHostOf } from "./helpers.js";

/** The part of a chat's mirrored binding metadata (`agent.metadata.mux`) the composer pills read. */
export interface MuxBindingMeta {
  readonly backend: BackendKind;
  readonly terminalId: string;
  readonly paneId: string | null;
  readonly workspaceId: string | null;
  /** `"readonly"` once the server froze the chat for good; `null` when the mirror doesn't say. */
  readonly outcome: "active" | "readonly" | null;
  readonly canConfigureModel: boolean | null;
  readonly canConfigureThinking: boolean | null;
  readonly terminalOverlay: TerminalOverlayStateWire | null;
  /** Background shells read from the live terminal footer; `null` = unknown (never treated as 0). */
  readonly backgroundShellCount: number | null;
  /** Total of mixed background tasks from the same footer; `null` = unknown. */
  readonly backgroundTaskCount: number | null;
  /** The status of the agent's goal; `null` = no goal known. */
  readonly goalStatus: GoalStatus | null;
}

/** Decodes `agent.metadata.mux`, or null when it is absent or names no known backend and terminal. */
export function parseMuxBindingMeta(metadata: unknown): MuxBindingMeta | null {
  if (!metadata || typeof metadata !== "object" || !("mux" in metadata)) return null;
  const mux = (metadata as { mux?: unknown }).mux;
  if (!mux || typeof mux !== "object") return null;
  const record = mux as {
    backend?: unknown;
    terminalId?: unknown;
    paneId?: unknown;
    workspaceId?: unknown;
    outcome?: unknown;
    canConfigureModel?: unknown;
    canConfigureThinking?: unknown;
    terminalOverlay?: unknown;
    backgroundShellCount?: unknown;
    backgroundTaskCount?: unknown;
    goalStatus?: unknown;
  };
  const parsedBackend = backendKindSchema.safeParse(record.backend);
  if (!parsedBackend.success || typeof record.terminalId !== "string" || !record.terminalId.trim()) return null;
  const parsedOverlay = TerminalOverlayStateSchema.safeParse(record.terminalOverlay);
  const parsedGoal = goalStatusSchema.safeParse(record.goalStatus);
  return {
    backend: parsedBackend.data,
    terminalId: record.terminalId.trim(),
    paneId: typeof record.paneId === "string" && record.paneId.trim() ? record.paneId.trim() : null,
    workspaceId: typeof record.workspaceId === "string" && record.workspaceId.trim() ? record.workspaceId.trim() : null,
    outcome: record.outcome === "active" || record.outcome === "readonly" ? record.outcome : null,
    canConfigureModel: typeof record.canConfigureModel === "boolean" ? record.canConfigureModel : null,
    canConfigureThinking: typeof record.canConfigureThinking === "boolean" ? record.canConfigureThinking : null,
    terminalOverlay: parsedOverlay.success ? parsedOverlay.data : null,
    backgroundShellCount: parseBackgroundCount(record.backgroundShellCount),
    backgroundTaskCount: parseBackgroundCount(record.backgroundTaskCount),
    goalStatus: parsedGoal.success ? parsedGoal.data : null,
  };
}

/** Concise terminal pane + host context formatted for `MuxTerminalPill` tooltip (e.g. `tmux:%0 · local`). */
export function formatMuxPaneContext(meta: Pick<MuxBindingMeta, "terminalId">): string {
  const remoteHost = remoteHostOf(meta.terminalId);
  const localId = localTerminalIdOnRemote(meta.terminalId);
  const colon = meta.terminalId.indexOf(":");
  const prefix = colon >= 0 ? meta.terminalId.slice(0, colon + 1) : "";
  const shortId = remoteHost && localId ? `${prefix}${localId}` : meta.terminalId;
  return `${shortId} · ${remoteHost ?? "local"}`;
}
