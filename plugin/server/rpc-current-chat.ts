import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  muxChatCurrentOpenRpc,
  muxChatCurrentRpc,
  type CurrentChatOpenOutput,
  type CurrentChatOutput,
  type CurrentChatRefusal,
} from "../shared/current-chat.js";
import { displayTitle } from "../shared/labels.js";
import { MUX_BIND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { remoteHostOf } from "../shared/remote.js";
import {
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  type AgentInfo,
  type PaneProcessInfo,
} from "./backend/protocol.js";
import { listPaneTargets } from "./backend/targets.js";
import { InputValidationFreezeError } from "./backend/types.js";
import { sessionRefOf } from "./binding.js";
import type { HarnessAdapter } from "./harness/types.js";
import { muxChats, readMuxChat, reconcileChats } from "./rpc-chats.js";
import type { ManagementContext, PaseoApi } from "./rpc-context.js";
import { withDeadline } from "./rpc-support.js";

/** How long an active chat on the pane may take to notice that its session changed. */
const RECONCILE_DEADLINE_MS = 5_000;

/**
 * Where the read-only chat was bound. `tty` and `shellPid` only ever rule a pane out (a backend that restarted can give
 * the same id to an unrelated pane); nothing here is carried into the new binding.
 */
interface FrozenPane { terminalId: string; tty: string | null; shellPid: number | null }

/** The agent in the pane now, read and validated the way a fresh bind validates it. */
interface CurrentPane { agent: AgentInfo; adapter: HarnessAdapter; cwd: string; process: PaneProcessInfo; instanceId: string }

type Resolved<T> = { ok: true; value: T } | { ok: false; reason: CurrentChatRefusal };
const refuse = (reason: CurrentChatRefusal) => ({ ok: false as const, reason });

async function readFrozenPane({ deps }: ManagementContext, paseo: PaseoApi, agentId: string): Promise<Resolved<FrozenPane>> {
  const sessions = deps.openSessions?.byAgentId(agentId) ?? [];
  if (sessions.some((session) => session.state.outcome !== "readonly")) return refuse("not_readonly");
  const frozen = sessions.at(-1);
  if (frozen) {
    const { binding, process } = frozen.state;
    if (!binding.terminalId) return refuse("unavailable");
    return {
      ok: true,
      value: { terminalId: binding.terminalId, tty: binding.occupant?.tty ?? null, shellPid: process?.shell_pid ?? null },
    };
  }
  // Not open in this daemon (it restarted since): the persisted binding and mirrored outcome are what is left.
  try {
    const chat = await readMuxChat(paseo, deps.harnesses, agentId);
    if (!chat) return refuse("unavailable");
    if (chat.outcome !== "readonly") return refuse("not_readonly");
    return { ok: true, value: { terminalId: chat.terminalId, tty: chat.occupant?.tty ?? null, shellPid: null } };
  } catch {
    return refuse("unknown");
  }
}

/** Both sides must be known to differ: a missing TTY or shell pid proves nothing. */
function isAnotherPane(frozen: FrozenPane, process: PaneProcessInfo): boolean {
  const tty = process.tty?.trim() || null;
  const shellPid = process.shell_pid ?? null;
  return (
    (frozen.tty !== null && tty !== null && frozen.tty !== tty) ||
    (frozen.shellPid !== null && shellPid !== null && frozen.shellPid !== shellPid)
  );
}

/**
 * Live, uncached resolution of the pane. It repeats the reads and refusals of a fresh bind (`handleBindSessionOpen` and
 * `SessionValidator`), so an agent whose new chat would freeze at once is not offered. It never writes to the terminal.
 */
async function resolveCurrentPane(
  ctx: ManagementContext,
  frozen: FrozenPane,
  options: { recheckUnavailable?: boolean } = {},
): Promise<Resolved<CurrentPane>> {
  const { deps, resolver } = ctx;
  const { terminalId } = frozen;
  if (remoteHostOf(terminalId) !== null) return refuse("unavailable");
  try {
    const { backendMode, enabled } = await deps.readSettings();
    const active = await ctx.backend.resolve(backendMode, options);
    const agent = (await listPaneTargets(active.req, { terminalId })).find((candidate) => candidate.terminal_id === terminalId);
    if (!agent?.agent || remoteHostOf(agent.pane_id) !== null) return refuse("unavailable");
    if (agent.stale || agent.agent_session_unreadable) return refuse("unknown");
    const adapter = resolver.select(agent.agent);
    const cwd = agent.cwd ?? agent.foreground_cwd;
    if (!adapter || !(enabled?.(adapter.id) ?? true) || !cwd) return refuse("unavailable");

    const { process_info: process } = PaneProcessInfoResultSchema.parse(
      await active.req("pane.process_info", { pane_id: agent.pane_id }),
    );
    if (process.pane_id !== agent.pane_id || process.foreground_unknown) return refuse("unknown");
    const pid = process.foreground_process_group_id;
    if (!pid || !adapter.isOccupant(process) || isAnotherPane(frozen, process)) return refuse("unavailable");

    const capabilities = active.capabilities?.(agent.pane_id);
    const processIdentity = capabilities?.processIdentity.remote
      ? PaneProcessIdentityResultSchema.parse(await active.req("pane.process_identity", { pane_id: agent.pane_id }))
      : undefined;
    if (processIdentity && (processIdentity.remote || processIdentity.host !== null)) return refuse("unavailable");

    let ref = sessionRefOf(agent);
    if (!ref) {
      if (adapter.sessionRefTiming !== "lazy") return refuse("unavailable");
      ref = (await adapter.readPidSessionRef?.(pid)) ?? null;
    }
    const identity = await adapter.inspectInput({
      pid,
      ref,
      pane: { paneId: agent.pane_id, terminalId, process },
      ...(processIdentity ? { processIdentity } : {}),
      ...(capabilities ? { capabilities } : {}),
    });
    if (identity.pid !== pid) return refuse("unknown");
    if (ref && !(await adapter.resolveTranscript(ref, { cwd, remote: false }))) {
      return refuse("unavailable");
    }
    // A session only the process itself could name (an input companion) still has to match the chat already on it.
    const current: AgentInfo =
      ref && !agent.agent_session ? { ...agent, agent_session: { source: adapter.id, agent: agent.agent, ...ref } } : agent;
    return { ok: true, value: { agent: current, adapter, cwd, process, instanceId: identity.instanceId } };
  } catch (error) {
    // A permanent rejection would freeze the new chat too. Any other failure says nothing about the pane.
    return refuse(error instanceof InputValidationFreezeError ? "unavailable" : "unknown");
  }
}

/**
 * The open chat that owns the pane, after giving it the chance to notice a session change. One that is still active
 * then either runs this session or can't tell yet; in both cases it holds the pane and a second chat can't bind it.
 */
async function openOwner({ deps }: ManagementContext, terminalId: string): Promise<string | null> {
  const owners = () =>
    (deps.openSessions?.all() ?? []).filter(
      (session) => session.state.outcome === "active" && session.paseoAgentId && session.state.binding.terminalId === terminalId,
    );
  const before = owners();
  if (before.length === 0) return null;
  await Promise.allSettled(before.map((session) => withDeadline(session.live.reconcile(), RECONCILE_DEADLINE_MS)));
  return owners().at(-1)?.paseoAgentId ?? null;
}

/** A chat already bound to exactly this session and process that Paseo has not opened since the daemon started. */
async function closedOwner(
  { deps, resolver }: ManagementContext,
  paseo: PaseoApi,
  { agent, process, instanceId }: CurrentPane,
): Promise<string | null> {
  const chats = (await muxChats(paseo, deps.harnesses)).filter(
    (chat) => chat.terminalId === agent.terminal_id && (!chat.occupant?.instanceId || chat.occupant.instanceId === instanceId),
  );
  const live = new Map([[agent.terminal_id, agent]]);
  const processes = new Map([[agent.terminal_id, process]]);
  return reconcileChats(chats, live, resolver, processes, { openSessions: deps.openSessions }).get(agent.terminal_id)?.owner.agentId ?? null;
}

/** The same create call as the Mux screen's (`bindMuxChat`); the provider resolves and validates the pane once more. */
async function attachChat(ctx: ManagementContext, paseo: PaseoApi, { agent, adapter, cwd }: CurrentPane): Promise<string> {
  const workspace = await paseo.workspaces.open(cwd);
  const chat = await workspace.agents.create({
    title: displayTitle(agent) ?? adapter.label,
    config: {
      provider: `mux-${adapter.id}/${NATIVE_DEFAULT_MODEL}`,
      options: { [MUX_BIND_OPTION]: { terminalId: agent.terminal_id, paneId: agent.pane_id } },
    },
  });
  // Paseo listens to the chat once `create` resolves, so its earlier conversation can be sent (see `mux.chat.ready`).
  ctx.deps.boundSessions?.flushHistory(agent.terminal_id);
  ctx.notifyOverviewDirty();
  return chat.id;
}

export function registerCurrentChatRpcs(
  server: Pick<PluginServerContext, "handle">,
  ctx: ManagementContext,
  { isStopped }: { isStopped: () => boolean },
): void {
  // Per pane, across every client and every read-only chat of that pane: a second click joins the first one's result.
  const opening = new Map<string, Promise<string>>();

  server.handle(muxChatCurrentRpc, async ({ agentId }, { paseo }): Promise<CurrentChatOutput> => {
    if (isStopped()) return { harness: null, reason: "stopped" };
    const frozen = await readFrozenPane(ctx, paseo, agentId);
    if (!frozen.ok) return { harness: null, reason: frozen.reason };
    const pane = await resolveCurrentPane(ctx, frozen.value);
    return pane.ok ? { harness: pane.value.adapter.label, reason: null } : { harness: null, reason: pane.reason };
  });

  server.handle(muxChatCurrentOpenRpc, async ({ agentId }, { paseo }): Promise<CurrentChatOpenOutput> => {
    if (isStopped()) return { agentId: null, reason: "stopped" };
    const frozen = await readFrozenPane(ctx, paseo, agentId);
    if (!frozen.ok) return { agentId: null, reason: frozen.reason };
    const pane = await resolveCurrentPane(ctx, frozen.value, { recheckUnavailable: true });
    if (!pane.ok) return { agentId: null, reason: pane.reason };
    const { terminalId } = frozen.value;
    let run = opening.get(terminalId);
    if (!run) {
      run = (async () =>
        (await openOwner(ctx, terminalId)) ??
        (await closedOwner(ctx, paseo, pane.value)) ??
        (await attachChat(ctx, paseo, pane.value)))().finally(() => opening.delete(terminalId));
      opening.set(terminalId, run);
    }
    return { agentId: await run, reason: null };
  });
}
