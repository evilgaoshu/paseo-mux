import type { RemoteBoundChat, RemoteBoundChats } from "../client/helpers.js";

/** A remote host's bound-chat index for tests: one active chat of `harness` per `[localTerminalId, agentId]` pair. */
export function boundChats(pairs: ReadonlyArray<readonly [string, string]>, harness = "pi"): RemoteBoundChats {
  return new Map(
    pairs.map(([terminalId, agentId]): [string, readonly RemoteBoundChat[]] => [
      terminalId,
      [{ agentId, harness, sessionRef: null, outcome: "active", activityMs: 0 }],
    ]),
  );
}
