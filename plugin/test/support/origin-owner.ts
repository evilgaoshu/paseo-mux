import type { AgentSessionRef } from "../../server/backend/protocol.js";
import { persistenceOf } from "../../server/binding.js";
import type { OriginOwner } from "../../server/origin-owner.js";

/** What `resolveEligibleOrigin` reads from the origin chat's record, for a chat that owns this session. */
export const owning = (value: string, kind: AgentSessionRef["kind"] = "id"): OriginOwner => ({ sessionRefs: [{ kind, value }] });

/** The same for a chat that never had a session ref: it owns the process it was bound to. */
export const owningProcess = (pid: number, instanceId: string): OriginOwner => ({ sessionRefs: [], occupant: { pid, instanceId } });

/** `agent.persistence` as `refresh()` answers it for a Paseo chat that Mux bound to `terminalId`. */
export function savedChat(
  harness: string,
  terminalId: string,
  sessionRef: AgentSessionRef | null,
  occupant?: { pid: number; instanceId: string },
) {
  const persistence = persistenceOf({
    harness, terminalId, agentName: null, sessionRef, cwd: "/repo", submittedMessages: {},
    ...(occupant ? { occupant: { ...occupant, tty: null } } : {}),
  });
  return { provider: `mux-${harness}`, sessionId: "plugin:chat", metadata: { pluginProviderPersistence: persistence } };
}
