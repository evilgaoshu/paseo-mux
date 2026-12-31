import { adapterAcceptsKind } from "./harness/resolve.js";
import type { UnresolvableSessionRefPrediction } from "./harness/types.js";
import { processInstanceId } from "./harness/process-identity.js";
import { normalizeExpectedInstanceId } from "./harness/tui-menu-nav.js";
import {
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  type AgentInfo,
  type PaneProcessIdentityResult,
  type PaneProcessInfo,
  type PaneProcessInfoResult,
} from "./backend/protocol.js";
import { remoteHostOf } from "../shared/remote.js";
import { BackendError, InputValidationFreezeError } from "./backend/types.js";
import { isEndedTerminalId, sameSession, sessionRefOf, type Binding } from "./binding.js";
import {
  applyDeferredSessionRebind,
  canConsumeDeferredSessionSwitch,
  matchesPendingSessionSwitchOccupant,
} from "./deferred-session-rebind.js";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import { messageOf, type MuxOriginOptionValue } from "./session-types.js";
import type { MuxHarnessSession } from "./session.js";
import { createLogger, extractErrorCode } from "./log.js";

/** Remote panes have no **Open current chat** button, so the Mux screen is always named too. */
const SESSION_CHANGED_NOTICE =
  "This conversation is frozen. For what the terminal runs now, tap Open current chat above the chat input, or open the agent from the Mux screen. To continue this conversation instead, use + New → Resume session on the Mux screen. Do not import through the native provider: that creates a second process.";

const log = createLogger("session");

export interface SessionValidatorHooks {
  originOptionValue(): MuxOriginOptionValue | null;
  syncAgentMetadata(): void;
}

/** Live binding validation, occupant identity checks, commit sequencing and unresolved-session notices. */
export class SessionValidator {
  /**
   * `validateAgent` calls take a sequence number at the start. A call older than the last committed one never commits:
   * it returns that newer commit's agent instead (`committed`), so a caller does not read the overlap as "unavailable".
   */
  private validationSeq = 0;
  private committedSeq = 0;
  private committed: AgentInfo | null = null;
  private degraded = false;
  private degradedNoticeEmitted = false;
  private unresolvedSessionNoticeEmitted = false;
  private unresolvedSessionNoticeTitle: string | null = null;
  private lastUnresolvablePredictionKey: string | null = null;

  constructor(
    private readonly session: MuxHarnessSession,
    private readonly hooks: SessionValidatorHooks,
  ) {}

  get committedAgent(): AgentInfo | null { return this.committed; }
  get isDegraded(): boolean { return this.degraded; }

  /**
   * Run `validateAgent()` during `open()`: only explicit permanent rejections (`InputValidationFreezeError`)
   * freeze the session read-only; transient backend, timeout, or process-check errors leave it `active` and
   * disconnected so `LiveSession` retries automatically.
   */
  async validateOnOpen(): Promise<{ validated: boolean; disconnectReason?: string; disconnectReasonCode?: string }> {
    const session = this.session;
    try {
      const agent = await session.validateAgent();
      if (agent) return { validated: true };
      if (!session.isAborted && session.state.outcome === "active") {
        return { validated: false, disconnectReason: "pane moved during validation" };
      }
      return { validated: false };
    } catch (error) {
      if (session.isAborted || session.state.outcome !== "active") return { validated: false };
      if (error instanceof InputValidationFreezeError) {
        session.freeze(error.title, error.message, { reason: error.reason });
        return { validated: false };
      }
      return {
        validated: false,
        disconnectReason: messageOf(error),
        disconnectReasonCode: extractErrorCode(error),
      };
    }
  }

  /**
   * Refresh terminal, native session, foreground leader and process-local nonce.
   * Always queries live backend state (never cached) so a stale pre-restart `sessionRef`
   * or `pid` can never falsely freeze the chat or hide a process replacement.
   */
  async validateAgent(moveRetry = false, seq = ++this.validationSeq): Promise<AgentInfo | null> {
    const session = this.session;
    const generation = session.state.generation;
    const binding = session.state.binding;
    const stale = () => seq < this.committedSeq;
    const remoteIdentityCapable = (paneId: string): boolean =>
      session.deps.capabilities ? session.deps.capabilities(paneId).processIdentity.remote : false;
    const freezeRemote = (host: string, reason?: string, paneId?: string): AgentInfo | null => {
      if (stale()) return this.committed;
      session.freeze(
        "Remote pane cannot be validated locally",
        reason
          ? `This pane runs on remote host ${host}. ${reason}; this conversation is read-only.`
          : `This pane runs on remote host ${host}. Local process identity verification is not supported for remote panes; this conversation is read-only.`,
        { reason: "remote_unsupported", ...(paneId ? { paneId } : {}) },
      );
      return null;
    };
    const bindingRemoteHost = remoteHostOf(binding.terminalId);
    if (bindingRemoteHost && !remoteIdentityCapable(binding.terminalId)) {
      return freezeRemote(bindingRemoteHost);
    }
    const agents = await session.deps.listAgents(session.signal, binding.terminalId || undefined);
    if (!session.current(generation) || session.state.outcome !== "active") return null;
    let agent = agents.find((candidate) => candidate.terminal_id === binding.terminalId);
    const awaitingLazyRef = session.lazySessionRef && binding.sessionRef === null;
    const reportedRef = agent ? sessionRefOf(agent) : null;
    const refDiffers = Boolean(agent) && !awaitingLazyRef && !sameSession(session.adapter, reportedRef, binding.sessionRef);
    if (agent && !refDiffers) session.resume.awaitingRef = false;
    // A source that could not be read (e.g. a session file caught half-written) is no evidence of another session,
    // and neither is a just-resumed agent that has not named its session yet.
    let refUnknown = refDiffers && binding.sessionRef !== null &&
      (agent?.agent_session_unreadable === true || (session.resume.awaitingRef && reportedRef === null));
    if (agent && refDiffers && !refUnknown && reportedRef === null && session.adapter.unreportedSessionRefIsUnknown) {
      refUnknown = await this.runsBoundProcess(agent, binding.occupant);
      if (!session.current(generation) || session.state.outcome !== "active") return null;
    }
    const deferredSwitch =
      agent && refDiffers && !refUnknown ? canConsumeDeferredSessionSwitch(session, reportedRef) : null;
    if (agent && (!adapterAcceptsKind(session.adapter, agent.agent) || (refDiffers && !refUnknown && !deferredSwitch))) {
      if (stale()) return this.committed;
      const changedSession = adapterAcceptsKind(session.adapter, agent.agent);
      // A reopened chat whose pane has provably moved on waits to be resumed elsewhere instead. Nothing is sent here.
      if (changedSession && session.resume.canPark) {
        const movedOn = await this.hasMovedOn(agent, reportedRef, binding.occupant);
        if (!session.current(generation) || session.state.outcome !== "active") return null;
        if (stale()) return this.committed;
        if (movedOn && session.resume.park("session_moved")) return null;
      }
      session.freeze(
        changedSession ? "The native session changed" : "The bound agent was replaced",
        changedSession
          ? SESSION_CHANGED_NOTICE
          : "The bound foreground agent changed; no input will be sent to its replacement.",
        {
          reason: changedSession ? "session_changed" : "agent_kind_changed",
          paneId: agent.pane_id,
          ...(changedSession ? { refChanged: true } : {}),
        },
      );
      return null;
    }
    if (!agent) {
      // Recovery by native ref needs a known ref; a null ref cannot disambiguate panes.
      // Never cross host boundaries (local <-> remote or remote host A <-> remote host B).
      const matches = binding.sessionRef !== null
        ? agents.filter((candidate) =>
          remoteHostOf(candidate.terminal_id) === bindingRemoteHost &&
          remoteHostOf(candidate.pane_id) === bindingRemoteHost &&
          adapterAcceptsKind(session.adapter, candidate.agent) &&
          sameSession(session.adapter, sessionRefOf(candidate), binding.sessionRef))
        : [];
      // Recovery never trusts a native path alone; require retained process evidence below. An imported ended session
      // never had a process: it was picked by its ref, so the one pane that reports it now is validated like any other.
      if (matches.length !== 1 || (!binding.occupant && !isEndedTerminalId(binding.terminalId))) {
        if (stale()) return this.committed;
        // Gone, not ambiguous: a chat that is being reopened can resume its session on the next prompt instead.
        if (matches.length === 0 && session.resume.park("agent_gone")) return null;
        session.freeze(
          `${session.adapter.label} agent unavailable`,
          "The bound agent is no longer present or recovery is ambiguous; this conversation is read-only.",
          { reason: "agent_unavailable" },
        );
        return null;
      }
      agent = matches[0];
      // With no process to check the match against, a ref kept from an earlier read proves nothing.
      if (agent!.stale && isEndedTerminalId(binding.terminalId)) {
        throw new BackendError("unavailable", `Could not read which session ${session.adapter.label} is running`);
      }
    }
    if (!binding.sessionRef && !session.lazySessionRef) {
      if (stale()) return this.committed;
      session.freeze(
        "History unavailable",
        "The terminal backend did not report a native session reference for this agent; the conversation is read-only. Install or reload the agent's session hook, then open a new chat from the Mux screen.",
        { reason: "missing_session_ref", paneId: agent.pane_id, hasRef: false },
      );
      return null;
    }
    const remoteHost = remoteHostOf(agent.terminal_id) ?? remoteHostOf(agent.pane_id);
    if (remoteHost && !remoteIdentityCapable(agent.pane_id)) {
      return freezeRemote(remoteHost, undefined, agent.pane_id);
    }
    const result: PaneProcessInfoResult = PaneProcessInfoResultSchema.parse(
      await session.deps.request("pane.process_info", { pane_id: agent.pane_id }, { signal: session.signal }),
    );
    if (!session.current(generation) || session.state.outcome !== "active") return null;
    const process = result.process_info;
    const pid = process.foreground_process_group_id;
    if (process.pane_id !== agent.pane_id) {
      // The backend resolves an old pane id to its new location after a move. The move
      // can happen between agent.list and process_info; re-read both identities
      // instead of treating an alias response as a replaced process.
      if (!moveRetry) return session.validateAgent(true, seq);
      // A newer commit already proved the pane reachable: this older observation must not mark it disconnected.
      if (stale()) return this.committed;
      session.live.noteDisconnected("pane moved during validation", "pane_moved");
      return null;
    }
    if (process.foreground_unknown) {
      log.warn(
        "foreground_unknown",
        {
          paneId: agent.pane_id,
          terminalId: binding.terminalId,
          adapter: session.adapter.id,
        },
        { key: `foreground_unknown:${agent.pane_id}` },
      );
      throw new BackendError("unavailable", "Could not verify the foreground process in the terminal");
    }
    if (!pid || !session.adapter.isOccupant(process)) {
      if (stale()) return this.committed;
      session.freeze(
        "The bound agent was replaced",
        "The foreground process is not the bound harness; input is disabled.",
        {
          reason: "occupant_replaced",
          paneId: agent.pane_id,
          prevPid: binding.occupant?.pid ?? null,
          nextPid: pid ?? null,
        },
      );
      return null;
    }
    const previous = binding.occupant;
    // Remote panes must use the contract. A backend that can identify remote processes is also asked about panes
    // whose id carries no host (it may still report them remote). Otherwise local panes keep the single
    // `pane.process_info` probe: the adapter reads the local start time itself, so asking too would probe twice.
    let procIdentity: PaneProcessIdentityResult | null = null;
    if (remoteHost !== null || remoteIdentityCapable(agent.pane_id)) {
      procIdentity = PaneProcessIdentityResultSchema.parse(
        await session.deps.request("pane.process_identity", { pane_id: agent.pane_id }, { signal: session.signal }),
      );
      if (!session.current(generation) || session.state.outcome !== "active") return null;
    }
    const isRemote = remoteHost !== null || procIdentity?.remote === true || procIdentity?.host != null;
    const effectiveRemoteHost = procIdentity?.host ?? remoteHost;
    if (isRemote) {
      if (!procIdentity?.supported || !procIdentity.remote || !effectiveRemoteHost || !procIdentity.instanceId) {
        return freezeRemote(effectiveRemoteHost ?? "unknown", procIdentity?.reason, agent.pane_id);
      }
      if (procIdentity.pid !== pid) {
        if (stale()) return this.committed;
        session.freeze(
          "The bound agent was replaced",
          "The foreground process identity changed; no input will be sent to the replacement.",
          {
            reason: "pid_or_tty_changed",
            paneId: agent.pane_id,
            prevPid: procIdentity.pid ?? binding.occupant?.pid ?? null,
            nextPid: pid,
            ttyChanged: false,
          },
        );
        return null;
      }
    }
    const nextTty = (procIdentity?.tty?.trim() || null) ?? (process.tty?.trim() || null);
    const ttyChanged = previous !== undefined && previous.tty !== null && nextTty !== null && previous.tty !== nextTty;
    if (previous && (previous.pid !== pid || ttyChanged)) {
      if (stale()) return this.committed;
      session.freeze(
        "The bound agent was replaced",
        "The foreground process identity changed; no input will be sent to the replacement.",
        {
          reason: "pid_or_tty_changed",
          paneId: agent.pane_id,
          prevPid: previous.pid,
          nextPid: pid,
          ttyChanged,
        },
      );
      return null;
    }
    if (refUnknown) {
      log.warn(
        "session_ref_unreadable",
        { paneId: agent.pane_id, terminalId: binding.terminalId, adapter: session.adapter.id },
        { key: `session_ref_unreadable:${agent.pane_id}` },
      );
      throw new BackendError("unavailable", `Could not read which session ${session.adapter.label} is running`);
    }
    let effectiveRef = deferredSwitch
      ? reportedRef
      : (binding.sessionRef ?? (awaitingLazyRef ? reportedRef : null));
    if (awaitingLazyRef && effectiveRef === null && !isRemote && typeof session.adapter.readPidSessionRef === "function") {
      // If a local PID-bound session source (e.g. an input companion) finished starting between `listAgents` and
      // `pane.process_info`, resolve it once here before `inspectInput` so a startup race never freezes the chat.
      effectiveRef = await session.adapter.readPidSessionRef(pid).catch((err: unknown) => {
        log.warn(
          "pid_session_ref_error",
          {
            paneId: agent.pane_id,
            terminalId: binding.terminalId,
            adapter: session.adapter.id,
            pid,
            backendErrorCode: extractErrorCode(err),
          },
          { key: `pid_session_ref_error:${agent.pane_id}` },
        );
        return null;
      });
      if (!session.current(generation) || session.state.outcome !== "active") return null;
    }
    let identity: { pid: number; instanceId: string; degraded?: { title?: string; description: string } };
    const paneCapabilities = session.deps.capabilities?.(agent.pane_id);
    try {
      if (isRemote && procIdentity?.supported && procIdentity.instanceId) {
        // Lift #26's blanket remote freeze ONLY when the backend supplies a verified remote identity.
        // Companion-backed adapters (e.g. Pi) still enforce adapter-level constraints with `processIdentity`
        // without ever reading local `/proc`; non-companion adapters use the remote `instanceId` directly.
        if (typeof session.adapter.inputCompanionStatus === "function") {
          identity = await session.adapter.inspectInput(
            {
              pid,
              ref: effectiveRef,
              pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process },
              processIdentity: procIdentity,
              ...(paneCapabilities ? { capabilities: paneCapabilities } : {}),
            },
            session.signal,
          );
        } else {
          identity = { pid: procIdentity.pid ?? pid, instanceId: procIdentity.instanceId };
        }
      } else {
        identity = await session.adapter.inspectInput(
          {
            pid,
            ref: effectiveRef,
            pane: { paneId: agent.pane_id, terminalId: agent.terminal_id, process },
            ...(procIdentity ? { processIdentity: procIdentity } : {}),
            ...(paneCapabilities ? { capabilities: paneCapabilities } : {}),
          },
          session.signal,
        );
      }
    } catch (error) {
      if (error instanceof InputValidationFreezeError && stale()) return this.committed;
      throw error;
    }
    if (!session.current(generation) || session.state.outcome !== "active") return null;
    if (identity.pid !== pid || (previous && previous.instanceId !== identity.instanceId)) {
      if (stale()) return this.committed;
      const instanceChanged = Boolean(previous && previous.instanceId !== identity.instanceId);
      session.freeze(
        "The bound agent was replaced",
        "The process-local input identity changed; no input will be sent to the replacement.",
        {
          reason: "input_identity_changed",
          paneId: agent.pane_id,
          prevPid: previous?.pid ?? pid,
          nextPid: identity.pid,
          instanceChanged,
        },
      );
      return null;
    }
    const resolvedTty = nextTty ?? previous?.tty ?? null;
    if (
      deferredSwitch &&
      !matchesPendingSessionSwitchOccupant(deferredSwitch, {
        pid,
        tty: resolvedTty,
        instanceId: identity.instanceId,
      })
    ) {
      if (stale()) return this.committed;
      session.freeze(
        "The native session changed",
        SESSION_CHANGED_NOTICE,
        { reason: "session_changed", paneId: agent.pane_id, refChanged: true },
      );
      return null;
    }
    const committed = this.commitValidated(
      agent,
      process,
      { pid, tty: resolvedTty, instanceId: identity.instanceId },
      seq,
      effectiveRef,
      Boolean(identity.degraded),
      Boolean(deferredSwitch),
    );
    if (committed && identity.degraded && !this.degradedNoticeEmitted) {
      this.degradedNoticeEmitted = true;
      log.info("input_degraded", {
        paneId: committed.pane_id,
        terminalId: binding.terminalId,
        adapter: session.adapter.id,
        pid,
      });
      session.emit({
        type: "session.notice",
        sessionId: session.sessionId,
        notice: {
          id: "degraded-input",
          severity: "warning",
          title: identity.degraded.title ?? `${session.adapter.label} input is degraded`,
          description: identity.degraded.description,
        },
      });
    }
    if (
      committed &&
      !stale() &&
      session.lazySessionRef &&
      session.state.binding.sessionRef === null &&
      !this.unresolvedSessionNoticeEmitted &&
      typeof session.adapter.predictUnresolvableSessionRef === "function"
    ) {
      const caps = session.deps.capabilities?.(committed.pane_id);
      const predictionKey = `${pid}:${String(caps?.liveSessionRef)}`;
      if (this.lastUnresolvablePredictionKey !== predictionKey) {
        this.lastUnresolvablePredictionKey = predictionKey;
        const leader = process.foreground_processes.find((p) => p.pid === pid);
        const argv = leader?.argv ?? [];
        let prediction: UnresolvableSessionRefPrediction = "unknown";
        try {
          prediction = await session.adapter.predictUnresolvableSessionRef(argv, caps, {
            isRemote,
            ...(session.deps.host ? { host: session.deps.host } : {}),
            signal: session.signal,
          });
        } catch (err) {
          log.warn(
            "predict_unresolvable_error",
            {
              paneId: committed.pane_id,
              terminalId: binding.terminalId,
              adapter: session.adapter.id,
              pid,
              backendErrorCode: extractErrorCode(err),
            },
            { key: `predict_unresolvable_error:${committed.pane_id}` },
          );
          prediction = "unknown";
        }
        if (
          session.current(generation) &&
          session.state.outcome === "active" &&
          session.state.binding.sessionRef === null &&
          !this.unresolvedSessionNoticeEmitted
        ) {
          if (prediction === true && session.adapter.unresolvedSessionNotice) {
            this.emitUnresolvedSessionNotice(session.adapter.unresolvedSessionNotice);
          } else if (typeof prediction === "object" && prediction !== null && prediction.unresolvable) {
            const notice = prediction.notice ?? session.adapter.unresolvedSessionNotice;
            if (notice) this.emitUnresolvedSessionNotice(notice);
          }
        }
      }
    }
    return committed;
  }

  /**
   * Whether the bound local process provably runs another, known session now while the chat's own is open nowhere.
   * A replaced process, a stale or missing ref and anything unreadable are no.
   */
  private async hasMovedOn(agent: AgentInfo, reportedRef: Binding["sessionRef"], occupant: Binding["occupant"]): Promise<boolean> {
    return reportedRef !== null && !agent.stale &&
      (await this.runsBoundProcess(agent, occupant)) && (await this.session.resume.sessionIsFree());
  }

  /**
   * Whether the pane's foreground is provably the very process the chat is bound to: local, same PID and start time.
   * Anything remote or unreadable is no proof.
   */
  private async runsBoundProcess(agent: AgentInfo, occupant: Binding["occupant"]): Promise<boolean> {
    const session = this.session;
    if (!occupant || remoteHostOf(agent.terminal_id) !== null || remoteHostOf(agent.pane_id) !== null) return false;
    const params = { pane_id: agent.pane_id };
    const options = { signal: session.signal };
    try {
      if (session.deps.capabilities?.(agent.pane_id).processIdentity.remote) {
        const identity = PaneProcessIdentityResultSchema.parse(await session.deps.request("pane.process_identity", params, options));
        if (identity.remote || identity.host != null) return false;
      }
      const { process_info: process } = PaneProcessInfoResultSchema.parse(await session.deps.request("pane.process_info", params, options));
      if (process.pane_id !== agent.pane_id || process.foreground_unknown ||
          process.foreground_process_group_id !== occupant.pid || !session.adapter.isOccupant(process)) return false;
      const read = session.deps.readProcessInstanceId ?? processInstanceId;
      return await read(occupant.pid, { fresh: true }) === normalizeExpectedInstanceId(occupant.instanceId);
    } catch {
      return false;
    }
  }

  /**
   * Commit a validated observation. A validation that started earlier but finished after a later one must not move the
   * claim or state back: it returns what the later one committed (the session is still active here, so that commit did not freeze it).
   */
  private commitValidated(
    agent: AgentInfo,
    process: PaneProcessInfo,
    occupant: NonNullable<Binding["occupant"]>,
    seq: number,
    discoveredRef?: Binding["sessionRef"],
    degraded = false,
    deferredSwitch = false,
  ): AgentInfo | null {
    const session = this.session;
    const binding = session.state.binding;
    const previous = binding.occupant;
    if (seq < this.committedSeq) return this.committed;
    this.committedSeq = seq;
    if (session.deps.claimPane && !session.deps.claimPane(agent.terminal_id)) {
      session.freeze(
        `This ${session.adapter.label} agent is already open in another conversation`,
        "This conversation is read-only; the other conversation keeps control of the running agent.",
        { reason: "already_claimed", paneId: agent.pane_id },
      );
      return null;
    }
    const moved = binding.terminalId !== agent.terminal_id || session.state.paneId !== agent.pane_id;
    const reportedRef = sessionRefOf(agent);
    let deferredRebound = false;
    if (deferredSwitch && reportedRef !== null && canConsumeDeferredSessionSwitch(session, reportedRef)) {
      applyDeferredSessionRebind(session, reportedRef);
      deferredRebound = true;
    }
    const candidateRef = reportedRef ?? discoveredRef ?? null;
    const adoptedRef = !deferredRebound && session.lazySessionRef && binding.sessionRef === null && candidateRef !== null;
    if (adoptedRef) {
      binding.sessionRef = candidateRef;
    }
    if ((adoptedRef || deferredRebound) && this.unresolvedSessionNoticeEmitted) {
      const dismissTitle = this.unresolvedSessionNoticeTitle ?? session.adapter.unresolvedSessionNotice?.title;
      this.unresolvedSessionNoticeEmitted = false;
      this.unresolvedSessionNoticeTitle = null;
      if (dismissTitle) {
        session.emit({
          type: "session.notice",
          sessionId: session.sessionId,
          notice: {
            id: "unresolved-session-ref",
            severity: "warning",
            title: dismissTitle,
            dismissed: true,
          },
        });
      }
    }
    binding.occupant = occupant;
    binding.terminalId = agent.terminal_id;
    this.degraded = degraded;
    session.state.paneId = agent.pane_id;
    session.state.process = process;
    session.state.status = agent.agent_status;
    session.state.statusChangedMs = agent.status_changed_ms ?? null;
    if (!previous || moved || adoptedRef || deferredRebound) session.persist();
    if (moved) {
      session.live.paneChanged();
      if (session.state.connected) {
        const nextOrigin = this.hooks.originOptionValue();
        if (nextOrigin) session.config.publishProviderOptions({ [MUX_ORIGIN_OPTION]: nextOrigin });
      }
    }
    this.committed = agent;
    this.hooks.syncAgentMetadata();
    return agent;
  }

  emitUnresolvedSessionNotice(notice: { readonly title: string; readonly description: string }): void {
    if (this.unresolvedSessionNoticeEmitted) return;
    this.unresolvedSessionNoticeEmitted = true;
    this.unresolvedSessionNoticeTitle = notice.title;
    this.session.emit({
      type: "session.notice",
      sessionId: this.session.sessionId,
      notice: {
        id: "unresolved-session-ref",
        severity: "warning",
        title: notice.title,
        description: notice.description,
      },
    });
  }
}
