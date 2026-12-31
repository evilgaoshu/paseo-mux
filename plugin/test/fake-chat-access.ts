import { vi } from "vitest";

/**
 * A caller's `context.paseo` for the chat access check. `read` answers `refresh()` like Paseo 0.23.x: the chat when
 * the account can open it, null for an unknown id, a rejection outside the account's projects.
 */
export function callerPaseo(read: (agentId: string) => unknown = (id) => ({ agent: { id }, project: null })) {
  const refresh = vi.fn(async (agentId: string) => read(agentId));
  return { paseo: { agents: { ref: (agentId: string) => ({ refresh: () => refresh(agentId) }) } }, refresh };
}

export function outsideScope(agentId: string): never {
  throw Object.assign(new Error(`Agent ${agentId} is outside session scope`), { code: "access_denied" });
}
