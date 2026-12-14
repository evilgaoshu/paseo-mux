import type { AgentSessionInfo, PaneProcessInfo } from "../backend/protocol.js";
import { extractSessionRefFromArgv, resolveLayeredSessionRef } from "../backend/session-ref.js";
import type { RequestOptions } from "../backend/types.js";
import { createLogger, extractErrorCode } from "../log.js";
import { blockCallJsonResult } from "./block-call.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import { readRexSessionHook } from "./hooks.js";
import { toRexPaneId } from "./ids.js";
import type { RawRexBlock, RexBlockInspectState } from "./parse.js";
import { extractResumeRecords } from "./parse-inspect.js";

const log = createLogger("session-ref");
const REX_SESSION_REF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;

export interface RexSessionRefDeps {
  config: RexCoreConfig;
  transport: RexTransport;
  blocks: RexBlockRegistry;
}

/** Layers 1-3 session resolution only (hook / argv / local PID probe) — never spawns a `rex` CLI subprocess. */
export function resolveLocalBlockSessionRef(
  config: RexCoreConfig,
  block: RawRexBlock,
  agentKind: string,
  proc: PaneProcessInfo,
): Promise<AgentSessionInfo | null> {
  const fgProc = proc.foreground_processes[0];
  return resolveLayeredSessionRef({
    paneId: toRexPaneId(block.id, block.host),
    agentKind,
    argvSourcePrefix: "rex",
    isLocal: !block.host,
    readHook: (livePids) => readRexSessionHook(block.id, agentKind, config.hookOpts, livePids),
    foregroundArgv: fgProc?.argv,
    proc,
    pidContext: { home: config.hookOpts.home, env: config.hookOpts.env },
    probes: config.getProbes(),
  });
}

export async function resolveBlockSessionRef(
  deps: RexSessionRefDeps,
  block: RawRexBlock,
  agentKind: string,
  proc: PaneProcessInfo,
  options: RequestOptions,
  prevState?: RexBlockInspectState,
  behavior: { explicitResumeEvent?: boolean } = {},
): Promise<AgentSessionInfo | null> {
  const { config, transport, blocks } = deps;
  const fgProc = proc.foreground_processes[0];
  const paneId = toRexPaneId(block.id, block.host);
  const fgPid = fgProc?.pid ?? proc.foreground_process_group_id ?? null;
  return resolveLayeredSessionRef({
    paneId,
    agentKind,
    argvSourcePrefix: "rex",
    isLocal: !block.host,
    readHook: (livePids) => readRexSessionHook(block.id, agentKind, config.hookOpts, livePids),
    readLiveResume: async (livePids) => {
      if (!block.host && blocks.localRestoreDisabled === true && !behavior.explicitResumeEvent) {
        return { kind: "absent" };
      }
      // Native OSC 7577 `program_resume_records` (works for both local and remote Rex using Rex's own `proc` PIDs).
      const resumeRes = await blockCallJsonResult(
        transport,
        block.host,
        block.sessionId,
        block.id,
        "program_resume_records",
        options,
      );
      const hostKey = block.host ?? "";
      if (resumeRes.status === "unsupported") {
        blocks.hostResumeUnsupported.add(hostKey);
        log.debug(
          "rex_resume_records",
          { paneId, agent: agentKind, reason: "unsupported" },
          { key: `rex_resume:${hostKey || "local"}:unsupported`, ...REX_SESSION_REF_LOG_RATE_LIMIT },
        );
        return { kind: "absent" };
      }
      if (resumeRes.status === "failed") {
        const backendErrorCode = extractErrorCode(resumeRes.error);
        log.debug(
          "rex_resume_records",
          { paneId, agent: agentKind, reason: "failed", backendErrorCode },
          { key: `rex_resume:${paneId}:failed:${backendErrorCode}`, ...REX_SESSION_REF_LOG_RATE_LIMIT },
        );
        const prevFgPid = prevState?.proc.foreground_processes[0]?.pid ?? null;
        const nextFgPid = fgProc?.pid ?? null;
        if (prevState?.agentSession && prevState.agentKind === agentKind && prevFgPid !== null && nextFgPid === prevFgPid) {
          return { kind: "ref", info: prevState.agentSession };
        }
        return { kind: "absent" };
      }
      if (resumeRes.status !== "ok") return { kind: "absent" };
      blocks.hostResumeUnsupported.delete(hostKey);
      const probes = config.getProbes();
      const matches: Array<{ chosen: boolean; info: AgentSessionInfo }> = [];
      for (const rec of extractResumeRecords(resumeRes.value)) {
        if (rec.program) {
          const recKind = probes.mapAppHint(rec.program);
          if (recKind && recKind !== agentKind && probes.entries.some((entry) => entry.kind === recKind)) {
            continue;
          }
        }
        // Reject stale records whose owner PID does not belong to the live foreground job.
        if (rec.ownerPid !== null && livePids !== null && !livePids.has(rec.ownerPid)) {
          continue;
        }
        const ref = extractSessionRefFromArgv(agentKind, rec.argv);
        if (!ref) continue;
        matches.push({
          chosen: rec.chosen,
          info: { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref },
        });
      }
      if (matches.length === 0) {
        if (fgPid !== null && (behavior.explicitResumeEvent || blocks.liveResumePidByBlock.get(paneId) === fgPid)) {
          if (behavior.explicitResumeEvent) blocks.liveResumePidByBlock.set(paneId, fgPid);
          log.debug(
            "rex_resume_records",
            { paneId, agent: agentKind, reason: "cleared" },
            { key: `rex_resume:${paneId}:cleared`, ...REX_SESSION_REF_LOG_RATE_LIMIT },
          );
          return { kind: "cleared" };
        }
        return { kind: "absent" };
      }
      const chosen = matches.filter((m) => m.chosen);
      const pool = chosen.length > 0 ? chosen : matches;
      const first = pool[0]!.info;
      for (let i = 1; i < pool.length; i++) {
        const other = pool[i]!.info;
        if (other.kind !== first.kind || other.value !== first.value) {
          log.debug(
            "rex_resume_records",
            { paneId, agent: agentKind, reason: "ambiguous" },
            { key: `rex_resume:${paneId}:ambiguous`, ...REX_SESSION_REF_LOG_RATE_LIMIT },
          );
          return { kind: "ambiguous" };
        }
      }
      if (fgPid !== null) blocks.liveResumePidByBlock.set(paneId, fgPid);
      return { kind: "ref", info: first };
    },
    liveResumeLocalOnly: false,
    foregroundArgv: fgProc?.argv,
    proc,
    pidContext: { home: config.hookOpts.home, env: config.hookOpts.env },
    probes: config.getProbes(),
  });
}
