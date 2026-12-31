import { z } from "zod";
import { MUX_METADATA_KEY } from "../shared/contracts.js";
import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { parseBinding, sameSession, sessionRefOf } from "./binding.js";
import { normalizeExpectedInstanceId } from "./harness/tui-menu-nav.js";
import type { HarnessAdapter } from "./harness/types.js";
import { decodePluginPersistence } from "./rpc-chats.js";

/**
 * What the origin chat of a `/clear` or `/new` draft owned, from Paseo's stored record of that chat. The draft's
 * `muxOrigin` only says which chat and pane to ask about: that pane may run another conversation by now.
 */
export interface OriginOwner {
  /** Every session the chat's records name; empty only when none of them ever had one. */
  readonly sessionRefs: readonly AgentSessionRef[];
  /** The process the chat was bound to: stands for its conversation while it has no session to compare. */
  readonly occupant?: { readonly pid: number; readonly instanceId: string };
}

/** The parts of Paseo's agent snapshot that record a chat's binding. */
export interface OriginRecord {
  readonly persistence?: { sessionId: string; metadata?: Record<string, unknown> } | null;
  readonly metadata?: Record<string, unknown> | null;
}

const MirrorSchema = z.object({ sessionRef: z.object({ kind: z.enum(["path", "id"]), value: z.string().min(1) }) });

/** Undefined when the record cannot be read or is about another pane: that is unknown, and unknown owns nothing. */
export function originOwnerOf(record: OriginRecord | undefined, adapter: HarnessAdapter, terminalId: string): OriginOwner | undefined {
  const persisted = decodePluginPersistence(record?.persistence);
  if (!persisted) return undefined;
  let binding: ReturnType<typeof parseBinding>;
  try {
    binding = parseBinding({ version: persisted.version, data: persisted.data as never }, adapter);
  } catch {
    return undefined;
  }
  if (binding.terminalId !== terminalId) return undefined;
  // Paseo saves the persistence and `metadata.mux` at different times, so either one may be behind.
  const mirror = MirrorSchema.safeParse(record?.metadata?.[MUX_METADATA_KEY]);
  const sessionRefs = [binding.sessionRef, mirror.success ? mirror.data.sessionRef : null].filter((ref) => ref !== null);
  return { sessionRefs, ...(binding.occupant ? { occupant: binding.occupant } : {}) };
}

/**
 * Whether the agent in the pane is positively still the origin chat's own conversation: the session every record
 * names or, for a chat that never had one, the very process it was bound to. Anything missing or unreadable is not.
 */
export function isOriginsConversation(
  adapter: Pick<HarnessAdapter, "sameSessionRef">,
  owner: OriginOwner | undefined,
  agent: AgentInfo | undefined,
  pid: number,
  instanceId: string | null,
): boolean {
  if (!owner || !agent || agent.agent_session_unreadable) return false;
  const live = sessionRefOf(agent);
  if (owner.sessionRefs.length > 0) return owner.sessionRefs.every((ref) => sameSession(adapter, ref, live));
  const bound = owner.occupant;
  return bound !== undefined && bound.pid === pid && normalizeExpectedInstanceId(bound.instanceId) === instanceId;
}

/** Whether the pane still shows the session (or the lack of one) that passed {@link isOriginsConversation}. */
export function stillRunsSession(
  adapter: Pick<HarnessAdapter, "sameSessionRef">,
  agent: AgentInfo | undefined,
  checked: AgentSessionRef | null,
): boolean {
  if (!agent || agent.agent_session_unreadable) return false;
  const live = sessionRefOf(agent);
  return checked === null ? live === null : sameSession(adapter, live, checked);
}
