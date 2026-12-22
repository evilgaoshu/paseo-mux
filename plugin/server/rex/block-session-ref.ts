import type { AgentSessionInfo, PaneProcessInfo } from "../backend/protocol.js";
import { resolveLayeredSessionRef } from "../backend/session-ref.js";
import type { RexCoreConfig } from "./core.js";
import { readRexSessionHook } from "./hooks.js";
import { toRexPaneId } from "./ids.js";
import type { RawRexBlock } from "./parse.js";

/**
 * Session ref of the agent in a Rex block from local evidence only: the hook file, the agent's own PID-keyed ref and
 * the foreground argv (`resolveLayeredSessionRef`). Never runs `rex`.
 */
export function resolveBlockSessionRef(
  config: RexCoreConfig,
  block: RawRexBlock,
  agentKind: string,
  proc: PaneProcessInfo,
  onUnreadable?: () => void,
): Promise<AgentSessionInfo | null> {
  return resolveLayeredSessionRef({
    paneId: toRexPaneId(block.id),
    agentKind,
    argvSourcePrefix: "rex",
    isLocal: true,
    readHook: (livePids) => readRexSessionHook(block.id, agentKind, config.hookOpts, livePids),
    foregroundArgv: proc.foreground_processes[0]?.argv,
    proc,
    pidContext: { home: config.hookOpts.home, env: config.hookOpts.env },
    probes: config.getProbes(),
    onUnreadable,
  });
}
