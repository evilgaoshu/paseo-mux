import { randomBytes } from "node:crypto";
import { access, constants, realpath as defaultRealpath, stat } from "node:fs/promises";
import { isAbsolute, normalize, sep } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { remoteHostOf } from "../shared/remote.js";
import { supportsApprovals } from "./approvals.js";
import { sleep as defaultSleep } from "./backend/async.js";
import { attachHint, readHint } from "./backend/attach.js";
import type {
  BackendCapabilities,
  BackendMethod,
  BackendParams,
  BackendRequestFn,
  BackendResults,
} from "./backend/pane-backend.js";
import {
  AgentInfoResultSchema,
  AgentListResultSchema,
  AgentStartedResultSchema,
  PaneListResultSchema,
  PaneProcessIdentityResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  type AgentInfo,
  type AgentSessionRef,
  type PaneInfo,
  type PaneProcessIdentityResult,
  type PaneProcessInfo,
} from "./backend/protocol.js";
import {
  processInstanceId,
  readLiveLocalProcess,
  type LiveLocalProcess,
  type ProcessIdentityReadOptions,
} from "./backend/process-instance.js";
import { extractSessionRefFromArgv, stripSessionArgsFromArgv } from "./backend/session-ref.js";
import { BackendError } from "./backend/types.js";

export { stripSessionArgsFromArgv };
import { sameSession, sessionRefOf } from "./binding.js";
import type { HarnessAdapter, HarnessHostContext, HarnessModel, PromptDeliveryContext } from "./harness/types.js";
import { createBlockedGate, LaunchError, type LaunchResult } from "./launch.js";
import { readPaneActivity } from "./origin-pre-reset.js";
import { isPlainShellForeground } from "./shell.js";
import {
  isDefinitePreWriteStartError,
  isRetryablePreWriteStartError,
  resetTerminalAfterStop,
  verifyPaneWritableBeforeStop,
  verifySurvivingParentShell,
} from "./signal-guard.js";
import { configureCapabilitiesOf } from "./config.js";
import {
  matchesEagerFreshOrigin,
  normalizeResetInputs,
  planInPaneResetConfig,
  syncCompanionOnFreshBind,
  type ResetOrigin,
} from "./reset-config.js";
import { resolveStage1TuiSlashConfigure, syncAfterStage1Reset } from "./reset-post-configure.js";

export type { ResetOrigin };

export interface ResetInPaneDeps {
  request: BackendRequestFn;
  /** Backend capabilities for the target pane(s). */
  capabilities?: (paneId?: string) => BackendCapabilities;
  /** Default: `process.kill`. */
  signal?(pid: number, sig: NodeJS.Signals): void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  makeName?: () => string;
  checkDirectory?: (path: string) => Promise<void>;
  realpath?: (path: string) => Promise<string>;
  /** Override Stage-1 in-process session-switch wait window (default 2500ms). */
  inProcessTimeoutMs?: number;
  /** Override pre-reset idle-settle grace window after Paseo's archive interrupt (default 1500ms). */
  idleSettleMs?: number;
  /** Live local process identity reader (default: `processInstanceId`). */
  readProcessInstanceId?: (pid: number, options?: ProcessIdentityReadOptions) => Promise<string>;
  /** Live local process inspector for confirming a surviving parent shell (default: `readLiveLocalProcess`). */
  inspectLocalProcess?: (pid: number) => Promise<LiveLocalProcess>;
  /** Whether `NATIVE_DEFAULT_MODEL` is a real selectable model in the provider catalog (default `true`). */
  nativeDefaultSelectable?: boolean;
  /** Optional catalog models used to normalize legacy/suffixed origin or config model IDs before planning. */
  catalogModels?: readonly HarnessModel[] | null;
  /** Optional daemon host paths/env forwarded to local adapter helpers during post-reset sync. */
  host?: HarnessHostContext;
  /** Tests: override settle delay between pasting text and verifying screen before Enter. */
  promptSettleMs?: number;
  /** Tests: override timeout when waiting for a post-reset TUI slash configure command to confirm. */
  configureTimeoutMs?: number;
  /** Tests: override poll cadence when waiting for post-reset screen settle or configure confirmation. */
  configurePollMs?: number;
  /** Tests: override settle window waiting for the post-`/new` footer to finish rendering (default 2500ms). */
  postResetSettleMs?: number;
}

const START_TIMEOUT_MS = 30_000;
const DEADLINE_SLACK_MS = 1_000;
const EXIT_TIMEOUT_MS = 5_000;
const BUSY_WINDOW_MS = 3_000;
const IN_PROCESS_RESET_TIMEOUT_MS = 2_500;
const IDLE_SETTLE_MS = 1_500;
const POLL_MS = 150;
const GHOST_MS = 1_500;
const UNREACHABLE_MS = 5_000;
const MAX_NAMES = 3;
const PANE_TAIL_LINES = 5;

async function defaultCheckDirectory(path: string): Promise<void> {
  if (!(await stat(path)).isDirectory()) throw new Error(`${path} is not a directory`);
  await access(path, constants.X_OK);
}

function normalizePath(path: string): string {
  const normalized = normalize(path);
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  return error instanceof BackendError && error.code === "agent_not_found";
}

/**
 * Reset or relaunch a coding agent in-place inside `origin.terminalId` when Paseo's `/clear` or `/new`
 * archived the previous chat and opened a fresh replacement session:
 *
 * 1. Returns `null` (leaving the pane untouched so the caller falls back to `launchAgent` in a new tab/workspace)
 *    when the origin pane is remote, closed, moved to a different working directory than `config.cwd`, or now
 *    occupied by a foreign non-shell process.
 * 2. Tries **in-process native reset** (`adapter.inProcessResetCommand`, `/clear` or `/new`) first when the
 *    running agent is idle, passes terminal draft/dialog guards, has a non-null non-argv-pinned `agent_session`,
 *    and switches to a verified new `agent_session` within `inProcessTimeoutMs`.
 * 3. Falls back to **in-pane restart** (`SIGTERM` -> wait for idle shell -> `agent.start` in the same `pane_id`,
 *    preserving non-session CLI flags) when in-process reset is unsupported, skipped, or does not switch `agent_session`.
 */
export async function resetAgentInPane(
  deps: ResetInPaneDeps,
  adapter: HarnessAdapter,
  config: ProviderSessionConfig,
  origin: ResetOrigin,
  signal: AbortSignal,
): Promise<LaunchResult | null> {
  const launch = adapter.launch;
  if (!launch) return null;
  if (remoteHostOf(origin.terminalId) !== null || (origin.paneId && remoteHostOf(origin.paneId) !== null)) {
    return null;
  }
  const { config: effectiveConfig, origin: effectiveOrigin, omittedModel } = normalizeResetInputs(
    adapter,
    config,
    origin,
    deps.catalogModels,
  );
  try {
    launch.args(effectiveConfig);
  } catch (error) {
    throw new LaunchError(describe(error), "start_rejected");
  }
  const kind = launch.kind;
  const planOptions = {
    ...(deps.nativeDefaultSelectable !== undefined ? { nativeDefaultSelectable: deps.nativeDefaultSelectable } : {}),
    ...(deps.catalogModels ? { catalogModels: deps.catalogModels } : {}),
    agentKind: kind,
  };
  const now = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? defaultSleep;
  const kill = deps.signal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const makeName = deps.makeName ?? (() => `paseo-${randomBytes(3).toString("hex")}`);
  const checkDirectory = deps.checkDirectory ?? defaultCheckDirectory;
  const realpath = deps.realpath ?? defaultRealpath;
  const inProcessTimeoutMs = deps.inProcessTimeoutMs ?? IN_PROCESS_RESET_TIMEOUT_MS;
  const idleSettleMs = deps.idleSettleMs ?? IDLE_SETTLE_MS;
  const readInstanceId =
    deps.readProcessInstanceId ?? ((pid: number, options?: ProcessIdentityReadOptions) => processInstanceId(pid, options));
  const inspectLocal = deps.inspectLocalProcess ?? ((pid: number) => readLiveLocalProcess(pid));
  const cwd = config.cwd;

  if (!isAbsolute(cwd)) throw new LaunchError(`Working directory must be an absolute path: ${cwd}`, "invalid_cwd");
  try {
    await checkDirectory(cwd);
  } catch (error) {
    throw new LaunchError(`Working directory does not exist, is not a directory, or is not accessible: ${cwd} (${describe(error)})`, "invalid_cwd");
  }

  const wanted = normalizePath(cwd);
  let wantedReal: Promise<string | null> | undefined;
  const realOf = async (p: string): Promise<string | null> => {
    try {
      return await realpath(p);
    } catch {
      return null;
    }
  };
  const sameDirectory = async (reported: string): Promise<boolean> => {
    if (normalizePath(reported) === wanted) return true;
    wantedReal ??= realOf(cwd);
    const real = await realOf(reported);
    return real !== null && real === (await wantedReal);
  };

  const call = <M extends BackendMethod>(method: M, params?: BackendParams[M]): Promise<BackendResults[M]> =>
    deps.request(method, params, { signal });
  const sleep = async (ms: number): Promise<void> => {
    try {
      await sleepFn(ms, signal);
    } catch {
      // Followed by signal.aborted checks.
    }
  };

  // Locate the origin pane via `pane.list` (falling back to `agent.list` on minimal test backends without `pane.list`).
  let pane: Pick<PaneInfo, "pane_id" | "terminal_id" | "workspace_id" | "tab_id" | "cwd" | "foreground_cwd"> | undefined;
  try {
    const panes = PaneListResultSchema.parse(await call("pane.list")).panes;
    pane = panes.find((candidate) => candidate.terminal_id === origin.terminalId);
  } catch (error) {
    if (signal.aborted) throw new LaunchError("Launch aborted", "aborted");
    if (!(error instanceof BackendError && error.code === "unknown_method")) {
      return null;
    }
  }

  const listTargetedAgents = async (): Promise<AgentInfo[]> =>
    AgentListResultSchema.parse(await call("agent.list", { terminal_id: origin.terminalId, pane_only: true })).agents;

  let liveAgent = (await listTargetedAgents().catch(() => [])).find(
    (candidate) => candidate.terminal_id === origin.terminalId,
  );
  if (signal.aborted) throw new LaunchError("Launch aborted", "aborted");

  if (!pane && liveAgent) {
    pane = {
      pane_id: liveAgent.pane_id,
      terminal_id: liveAgent.terminal_id,
      workspace_id: liveAgent.workspace_id,
      tab_id: liveAgent.tab_id,
      cwd: liveAgent.cwd ?? null,
      foreground_cwd: liveAgent.foreground_cwd ?? null,
    };
  }
  if (!pane) return null;
  if (remoteHostOf(pane.terminal_id) !== null || remoteHostOf(pane.pane_id) !== null) return null;

  const reportedCwd = pane.cwd ?? pane.foreground_cwd ?? liveAgent?.cwd ?? liveAgent?.foreground_cwd ?? null;
  if (reportedCwd !== null && !(await sameDirectory(reportedCwd))) {
    return null;
  }

  const target = {
    workspaceId: pane.workspace_id,
    tabId: pane.tab_id,
    paneId: pane.pane_id,
    terminalId: pane.terminal_id,
  };
  let agentName: string | undefined = liveAgent?.name ?? undefined;
  const resources = () => ({ ...target, ...(agentName ? { agentName } : {}) });
  const where = (code?: LaunchError["code"]): string => {
    const base = `workspace ${target.workspaceId}, tab ${target.tabId}, pane ${target.paneId}`;
    const read = readHint(target.paneId);
    const attach = attachHint(target.paneId);
    if (code === "exited" || code === "unreachable") return read ? `${base}; inspect the pane with: ${read}` : base;
    return attach ? `${base}; attach with: ${attach}` : base;
  };
  const fail = (code: LaunchError["code"], message: string, place = where(code)): LaunchError =>
    new LaunchError(place ? `${message} (${place})` : message, code, resources());
  const abortedError = (): LaunchError => fail("aborted", "Launch aborted");

  const foreground = async (): Promise<PaneProcessInfo> =>
    PaneProcessInfoResultSchema.parse(await call("pane.process_info", { pane_id: target.paneId })).process_info;

  let before: PaneProcessInfo;
  try {
    before = await foreground();
  } catch {
    if (signal.aborted) throw abortedError();
    return null;
  }
  if (before.pane_id !== target.paneId || before.foreground_unknown) return null;

  // Remote safety check via process_identity contract before inspecting local PIDs or sending local signals.
  let identityCheck: PaneProcessIdentityResult | null = null;
  try {
    const raw = await call("pane.process_identity", { pane_id: target.paneId });
    const parsed = PaneProcessIdentityResultSchema.safeParse(raw);
    if (parsed.success) identityCheck = parsed.data;
  } catch (error) {
    if (signal.aborted) throw abortedError();
    if (!(error instanceof BackendError && error.code === "unknown_method")) throw error;
  }
  if (identityCheck && (identityCheck.remote || identityCheck.host !== null)) {
    return null;
  }

  let previousPid: number | null = null;
  let oldRef: AgentSessionRef | null = liveAgent ? sessionRefOf(liveAgent) : null;
  let leaderArgv: readonly string[] | null | undefined;

  if (adapter.isOccupant(before) && before.foreground_process_group_id) {
    // Allow a brief grace window if Paseo's archive interrupt (`Esc` / `abort`) is still settling the agent to idle.
    const settleDeadline = now() + idleSettleMs;
    while (
      (!liveAgent || (liveAgent.agent_status !== "idle" && liveAgent.agent_status !== "done")) &&
      now() < settleDeadline
    ) {
      await sleep(POLL_MS);
      if (signal.aborted) throw abortedError();
      before = await foreground();
      liveAgent = (await listTargetedAgents()).find((candidate) => candidate.terminal_id === origin.terminalId);
      if (!adapter.isOccupant(before)) break;
    }

    if (adapter.isOccupant(before) && before.foreground_process_group_id) {
      const pid = before.foreground_process_group_id;
      if (identityCheck && identityCheck.pid !== null && identityCheck.pid !== pid) {
        throw fail("not_ready", `The foreground process in pane ${target.paneId} changed before reset; nothing was changed`);
      }
      if (liveAgent?.agent && liveAgent.agent !== kind) {
        return null;
      }
      if (!liveAgent || (liveAgent.agent_status !== "idle" && liveAgent.agent_status !== "done")) {
        const status = liveAgent?.agent_status ?? "busy";
        throw fail(
          "not_ready",
          `${adapter.label} is ${status} in the terminal; finish or stop the active turn before starting a new session`,
        );
      }

      let initialInstanceResult: { ok: true; id: string } | { ok: false; error: unknown };
      try {
        initialInstanceResult = { ok: true, id: await readInstanceId(pid, { fresh: true }) };
      } catch (error) {
        initialInstanceResult = { ok: false, error };
      }
      if (signal.aborted) throw abortedError();
      if (initialInstanceResult.ok && identityCheck?.instanceId && identityCheck.instanceId !== initialInstanceResult.id) {
        throw fail("not_ready", `The foreground process in pane ${target.paneId} changed before reset; nothing was changed`);
      }

      previousPid = pid;
      oldRef = sessionRefOf(liveAgent);
      agentName = liveAgent.name ?? undefined;
      const leader = before.foreground_processes.find((p) => p.pid === pid) ?? before.foreground_processes[0];
      leaderArgv = leader?.argv;

      const resetConfigPlan = planInPaneResetConfig(launch.args, effectiveConfig, effectiveOrigin, leaderArgv, planOptions);
      const configCaps = configureCapabilitiesOf(adapter);
      // An eager `/clear` already started this conversation (or fresh lazy-ref process): bind it as is, writing nothing.
      const matchedFresh = matchesEagerFreshOrigin({
        adapter, origin, liveRef: oldRef, sessionUnreadable: liveAgent.agent_session_unreadable, pid,
        liveInstanceId: initialInstanceResult.ok ? initialInstanceResult.id : null,
        liveActivity: origin.freshProcess ? await readPaneActivity(deps.request, liveAgent, signal) : null,
      });
      if (matchedFresh && resetConfigPlan.unchanged) {
        if (oldRef) {
          const freshPaneCaps = deps.capabilities?.(target.paneId);
          await syncCompanionOnFreshBind({
            adapter, caps: configCaps, changes: resetConfigPlan.syncChanges, pid, ref: oldRef,
            pane: { paneId: target.paneId, terminalId: target.terminalId, process: before },
            ...(freshPaneCaps ? { paneCaps: freshPaneCaps } : {}), signal,
          });
        }
        if (signal.aborted) throw abortedError();
        const name = agentName ?? makeName();
        if (!agentName) await call("agent.rename", { target: target.paneId, name }).catch(() => undefined);
        return {
          ...target, agentName: name, createdWorkspace: false, cwd, sessionRef: oldRef,
          ...(origin.freshResolvedConfig ? { resolvedConfig: origin.freshResolvedConfig } : {}),
          ...(origin.freshConfigureAttempted ? { configureAttempted: true } : {}),
          ...(origin.freshOmittedModel ? { omittedModel: origin.freshOmittedModel } : {}),
        };
      }

      // Pre-reset terminal draft/mode/dialog guard: never clobber or SIGTERM over an unsent terminal draft.
      const checkInput =
        adapter.checkResetInput?.bind(adapter) ??
        (adapter.checkPromptInput
          ? (t: Parameters<NonNullable<HarnessAdapter["checkPromptInput"]>>[0], c: PromptDeliveryContext) =>
              adapter.checkPromptInput!(t, adapter.inProcessResetCommand ?? "/clear", c)
          : null);
      const promptCtx: PromptDeliveryContext = {
        clientMessageId: `mux-reset:${randomBytes(6).toString("hex")}`,
        delivery: "auto",
        ...(deps.capabilities ? { capabilities: deps.capabilities } : {}),
        signal,
        request: deps.request,
      };
      const resetTarget = {
        pid,
        ref: oldRef,
        instanceId: `reset:${pid}`,
        paneId: target.paneId,
        terminalId: target.terminalId,
        agentKind: kind,
        pane: { paneId: target.paneId, terminalId: target.terminalId, process: before },
      };

      if (checkInput) {
        const preCheck = await checkInput(resetTarget, promptCtx);
        if (signal.aborted) throw abortedError();
        if (preCheck) {
          // A maybe-suggestion refusal is read by people: keep the attach command, not the workspace and tab ids.
          const attach = preCheck.unverifiedDraft ? attachHint(target.paneId) : null;
          throw fail("not_ready", preCheck.message, attach ? `attach with: ${attach}` : undefined);
        }
      }

      // Stage 1: Try in-process native reset (`/clear` or `/new`) when `oldRef` is known and not pinned by CLI argv.
      const resetCmd = adapter.inProcessResetCommand;
      const hasArgvPinnedSession = extractSessionRefFromArgv(kind, leaderArgv) !== null;
      const canLiveCompanionConfigure =
        configCaps.transport === "companion" &&
        (!resetConfigPlan.configureChanges?.model || configCaps.model) &&
        (!resetConfigPlan.configureChanges?.thinkingLevel || configCaps.thinking);
      let canApplyConfigInProcess = resetConfigPlan.unchanged;
      if (
        !canApplyConfigInProcess &&
        resetConfigPlan.canUseLiveConfigure &&
        canLiveCompanionConfigure &&
        typeof adapter.inputReachable === "function"
      ) {
        const paneCaps = deps.capabilities?.(target.paneId);
        const mode = await adapter
          .inputReachable(pid, {
            paneId: target.paneId,
            terminalId: target.terminalId,
            ...(paneCaps ? { capabilities: paneCaps } : {}),
          })
          .catch(() => null);
        canApplyConfigInProcess = mode === "companion" || mode === true;
      }
      let stage1CatalogModels = deps.catalogModels;
      if (resetCmd && oldRef !== null && !hasArgvPinnedSession && !canApplyConfigInProcess && configCaps.transport === "tui-slash") {
        const stage1Tui = await resolveStage1TuiSlashConfigure({
          adapter, plan: resetConfigPlan, caps: configCaps, paneCaps: deps.capabilities?.(target.paneId),
          catalogModels: deps.catalogModels, requestedThinking: effectiveConfig.thinkingOption,
          cwd, ...(deps.host ? { host: deps.host } : {}), signal,
        });
        if (signal.aborted) throw abortedError();
        if (stage1Tui.allowed) {
          canApplyConfigInProcess = true;
          stage1CatalogModels = stage1Tui.catalogModels;
        }
      }

      let stage1Wrote = false;
      if (resetCmd && oldRef !== null && !hasArgvPinnedSession && canApplyConfigInProcess) {
        const submitReset = adapter.submitInProcessReset
          ? () => adapter.submitInProcessReset!(resetTarget, promptCtx)
          : () => adapter.submitPrompt({ ...resetTarget, ref: null }, resetCmd, promptCtx);

        const delivery = await submitReset().catch((error) => ({
          type: "uncertain" as const,
          message: describe(error),
        }));
        if (delivery.type !== "rejected") {
          stage1Wrote = true;
        }
        if (signal.aborted) throw abortedError();

        if (delivery.type === "accepted" || delivery.type === "uncertain") {
          let resetDeadline = now() + inProcessTimeoutMs;
          // An agent may ask how to run the reset (Codex `/new` worktree picker). Answered at most once, with
          // guarded keys only; an unrecognised picker gets no key and the reset falls back below once it times out.
          let pickerPending = typeof adapter.confirmInProcessReset === "function";
          while (now() < resetDeadline) {
            await sleep(POLL_MS);
            if (signal.aborted) throw abortedError();
            if (pickerPending) {
              const answer = await adapter
                .confirmInProcessReset!({ pid, paneId: target.paneId }, promptCtx)
                .catch((error) => ({ type: "uncertain" as const, message: describe(error) }));
              if (signal.aborted) throw abortedError();
              if (answer.type === "confirmed" || answer.type === "uncertain") {
                pickerPending = false;
                // The new session starts only after the answer: give it the full wait from here.
                resetDeadline = now() + inProcessTimeoutMs;
              }
            }
            const updated = (await listTargetedAgents().catch(() => [])).find(
              (candidate) => candidate.terminal_id === origin.terminalId,
            );
            const newRef = updated ? sessionRefOf(updated) : null;
            if (
              updated &&
              updated.agent === kind &&
              updated.interactive_ready &&
              (updated.agent_status === "idle" || updated.agent_status === "done") &&
              newRef !== null &&
              !sameSession(adapter, newRef, oldRef)
            ) {
              const after = await foreground().catch(() => null);
              if (!after || after.pane_id !== target.paneId || after.foreground_process_group_id !== pid || !adapter.isOccupant(after)) {
                break;
              }
              const updatedPaneCaps = deps.capabilities?.(updated.pane_id);
              const inspected = await adapter
                .inspectInput(
                  {
                    pid,
                    ref: newRef,
                    pane: { paneId: updated.pane_id, terminalId: updated.terminal_id, process: after },
                    ...(updatedPaneCaps ? { capabilities: updatedPaneCaps } : {}),
                  },
                  signal,
                )
                .catch(() => null);
              if (!inspected || inspected.pid !== pid) continue;

              const postSync = await syncAfterStage1Reset({
                adapter,
                caps: configCaps,
                plan: resetConfigPlan,
                kind,
                pid,
                initialInstanceId: initialInstanceResult.ok ? initialInstanceResult.id : null,
                ref: newRef,
                inspectedInstanceId: inspected.instanceId,
                paneId: updated.pane_id,
                terminalId: updated.terminal_id,
                cwd,
                ...(updatedPaneCaps ? { paneCaps: updatedPaneCaps } : {}),
                deps: stage1CatalogModels !== deps.catalogModels ? { ...deps, catalogModels: stage1CatalogModels } : deps,
                listTargetedAgents,
                foreground,
                readProcessInstanceId: readInstanceId,
                now,
                sleep,
                signal,
              });
              if (signal.aborted) throw abortedError();

              let finalName = updated.name ?? agentName;
              if (!finalName) {
                finalName = makeName();
                await call("agent.rename", { target: updated.pane_id, name: finalName }).catch(() => undefined);
              }
              return {
                agentName: finalName,
                terminalId: updated.terminal_id,
                paneId: updated.pane_id,
                tabId: updated.tab_id,
                workspaceId: updated.workspace_id,
                createdWorkspace: false,
                cwd,
                sessionRef: newRef,
                ...(postSync.resolvedConfig ? { resolvedConfig: postSync.resolvedConfig } : {}),
                ...(postSync.configureAttempted ? { configureAttempted: true } : {}),
              };
            }
          }
        }
      }

      // Stage 2 Step A: Stop the existing occupant so the pane returns to its shell for a clean launch.
      const stage2OutcomeSuffix = stage1Wrote
        ? "; no signal was sent, but an in-process reset already wrote to the terminal. Check the pane in a terminal."
        : "; nothing was changed";
      const preKill = await foreground();
      if (signal.aborted) throw abortedError();
      if (preKill.foreground_unknown) {
        throw fail("not_ready", `Could not verify the foreground process in pane ${target.paneId} before restart${stage2OutcomeSuffix}`);
      }
      if (adapter.isOccupant(preKill)) {
        if (preKill.pane_id !== target.paneId || preKill.foreground_process_group_id !== pid) {
          throw fail("not_ready", `The foreground process in pane ${target.paneId} changed before restart${stage2OutcomeSuffix}`);
        }

        const preKillAgent = (await listTargetedAgents()).find((candidate) => candidate.terminal_id === origin.terminalId);
        if (signal.aborted) throw abortedError();
        if (
          !preKillAgent ||
          preKillAgent.agent !== kind ||
          preKillAgent.pane_id !== target.paneId ||
          (preKillAgent.agent_status !== "idle" && preKillAgent.agent_status !== "done")
        ) {
          const status = preKillAgent?.agent_status ?? "changed";
          throw fail(
            "not_ready",
            preKillAgent && preKillAgent.agent === kind && preKillAgent.pane_id === target.paneId
              ? `${adapter.label} is ${status} in the terminal; finish or stop the active turn before starting a new session${stage1Wrote ? stage2OutcomeSuffix : ""}`
              : `The agent in pane ${target.paneId} changed before restart${stage2OutcomeSuffix}`,
          );
        }

        const shellCheck = await verifySurvivingParentShell(preKill, pid, inspectLocal);
        if (signal.aborted) throw abortedError();
        if (!shellCheck.ok) {
          if ((shellCheck.reason === "direct_launch" || shellCheck.reason === "non_shell_root") && !stage1Wrote) {
            return null;
          }
          if (shellCheck.reason === "direct_launch") {
            throw fail(
              "not_ready",
              `${adapter.label} is running directly as the pane's root process, so stopping it would close the pane, and an in-process reset already wrote to the terminal. Check the pane in a terminal.`,
            );
          }
          if (shellCheck.reason === "non_shell_root") {
            throw fail(
              "not_ready",
              `The pane's root process is not an interactive shell, so stopping ${adapter.label} would close the pane, and an in-process reset already wrote to the terminal. Check the pane in a terminal.`,
            );
          }
          throw fail(
            "not_ready",
            `Could not confirm a surviving interactive shell behind ${adapter.label}${stage2OutcomeSuffix}`,
          );
        }

        if (!initialInstanceResult.ok) {
          throw fail(
            "not_ready",
            `Could not verify the agent process identity before restart (${describe(initialInstanceResult.error)})${stage2OutcomeSuffix}`,
          );
        }

        let currentInstanceId: string;
        try {
          currentInstanceId = await readInstanceId(pid, { fresh: true });
        } catch (error) {
          throw fail(
            "not_ready",
            `Could not verify the agent process identity before restart (${describe(error)})${stage2OutcomeSuffix}`,
          );
        }
        if (currentInstanceId !== initialInstanceResult.id) {
          throw fail("not_ready", `The foreground process in pane ${target.paneId} changed before restart${stage2OutcomeSuffix}`);
        }
        if (signal.aborted) throw abortedError();
        // Verify the pane can accept automated writes (not in copy-mode, dead, or at a hidden password prompt)
        // and still has the expected foreground PID BEFORE sending SIGTERM so nothing is killed unnecessarily.
        try {
          await verifyPaneWritableBeforeStop({ request: deps.request, paneId: target.paneId, expectedPid: pid, signal });
        } catch (error) {
          if (signal.aborted) throw abortedError();
          throw fail("not_ready", `Pane ${target.paneId} is not writable before restart (${describe(error)})${stage2OutcomeSuffix}`);
        }
        if (signal.aborted) throw abortedError();
        kill(pid, "SIGTERM");
        let lastForeign: PaneProcessInfo | null = null;
        for (const exitDeadline = now() + EXIT_TIMEOUT_MS; ;) {
          await sleep(POLL_MS);
          if (signal.aborted) throw abortedError();
          const current = await foreground();
          if (!current.foreground_unknown && !adapter.isOccupant(current)) {
            lastForeign = current;
            // A prompt hook (`git status` in PS1) may briefly own the foreground: keep polling for the idle shell.
            if (isPlainShellForeground(current)) break;
          }
          if (now() >= exitDeadline) {
            if (!lastForeign) throw fail("not_ready", `${adapter.label} didn't exit within ${EXIT_TIMEOUT_MS / 1000}s; nothing was started`);
            break; // never became an idle shell: fails closed below
          }
        }
        if (lastForeign) before = lastForeign;
      } else {
        before = preKill;
      }
    }
  }

  // If the pane is not at an idle shell (e.g. occupied by `vim` or another foreign process), leave it untouched
  // when we never touched it (`previousPid === null`), or fail closed if our own stop left a non-shell foreground.
  if (!isPlainShellForeground(before) || adapter.isOccupant(before)) {
    if (previousPid === null) return null;
    throw fail("not_ready", `Pane ${target.paneId} is not at an idle shell prompt after stopping ${adapter.label}`);
  }

  // Stage 2 Step B: Start a fresh agent session inside the existing shell pane.
  const { stage2Config, clearArgv } = planInPaneResetConfig(launch.args, effectiveConfig, effectiveOrigin, leaderArgv, planOptions);
  const launchArgs = stripSessionArgsFromArgv(kind, leaderArgv, launch.args(stage2Config), clearArgv);
  const shellPid = before.foreground_process_group_id ?? undefined;
  if (previousPid !== null) {
    try {
      await resetTerminalAfterStop({ request: deps.request, capabilities: deps.capabilities, paneId: target.paneId, expectedPid: shellPid, signal, retry: { now, sleep, windowMs: BUSY_WINDOW_MS, pollMs: POLL_MS } });
    } catch (error) {
      if (signal.aborted) throw abortedError();
      throw fail("not_ready", `${adapter.label} stopped, but resetting the terminal failed: ${describe(error)}. Run \`${[kind, ...launchArgs].join(" ")}\` in the pane`);
    }
  }
  let name = agentName ?? makeName();
  let namesUsed = 1;
  let startOk = false;
  let startedAt = now();
  const paneReadyAt = now();
  let transportDownSince: number | null = null;
  const noteReply = (): void => {
    transportDownSince = null;
  };
  const noteTransportFailure = (error: unknown): void => {
    const at = now();
    transportDownSince ??= at;
    if (at - transportDownSince >= UNREACHABLE_MS) {
      throw fail(
        "unreachable",
        `The terminal backend became unreachable during launch (no reply for ${Math.round((at - transportDownSince) / 1000)}s: ${describe(error)})`,
      );
    }
  };
  const paneTail = async (): Promise<string> => {
    try {
      const reply = PaneReadResultSchema.parse(
        await deps.request("pane.read", { pane_id: target.paneId, source: "recent", lines: 40, strip_ansi: true }),
      );
      const lines = reply.read.text
        .split("\n")
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== "");
      return lines.slice(-PANE_TAIL_LINES).join("\n");
    } catch {
      return "";
    }
  };
  const exitedError = async (reason: string): Promise<LaunchError> => {
    const tail = await paneTail();
    return fail("exited", tail ? `${reason}. Last pane output:\n${tail}\n` : reason);
  };

  for (;;) {
    agentName = name;
    startedAt = now();
    try {
      AgentStartedResultSchema.parse(
        await call("agent.start", {
          name,
          kind,
          pane_id: target.paneId,
          args: launchArgs,
          timeout_ms: START_TIMEOUT_MS,
          ...(shellPid !== undefined ? { expected_pid: shellPid } : {}),
        }),
      );
      startOk = true;
      break;
    } catch (error) {
      if (signal.aborted) throw abortedError();
      // Pre-write rejections only (see `isRetryablePreWriteStartError`): never retried once a byte was written.
      if (isRetryablePreWriteStartError(error) && now() - paneReadyAt < BUSY_WINDOW_MS) {
        await sleep(POLL_MS);
        if (signal.aborted) throw abortedError();
        continue;
      }
      if (error instanceof BackendError && error.code === "agent_name_taken" && namesUsed < MAX_NAMES) {
        name = makeName();
        namesUsed += 1;
        continue;
      }
      if (!isDefinitePreWriteStartError(error)) {
        noteTransportFailure(error);
        break;
      }
      throw fail("start_rejected", `The terminal backend rejected agent.start (${error.code}): ${error.message}`);
    }
  }

  const deadline = startedAt + START_TIMEOUT_MS + DEADLINE_SLACK_MS;
  let registered = startOk;
  let agentEverSet = false;
  let ghostSince: number | null = null;
  const allowBlocked = supportsApprovals(adapter);
  const blockedCounts = createBlockedGate(now);

  const getAgent = async (key: string): Promise<AgentInfo | null> => {
    let reply: unknown;
    try {
      reply = await call("agent.get", { target: key });
    } catch (error) {
      if (signal.aborted) throw abortedError();
      if (!(error instanceof BackendError)) noteTransportFailure(error);
      else noteReply();
      if (isNotFound(error)) return null;
      throw error;
    }
    noteReply();
    return AgentInfoResultSchema.parse(reply).agent;
  };

  const freshReady = async (info: AgentInfo): Promise<LaunchResult | null> => {
    if (info.agent !== kind) return null;
    const isBlockedAllowed = blockedCounts(info) && info.agent_status === "blocked" && allowBlocked;
    const isIdleReady = info.interactive_ready && (info.agent_status === "idle" || info.agent_status === "done");
    if (!isIdleReady && !isBlockedAllowed) return null;

    const reportedRef = sessionRefOf(info);
    // Reject stale pre-exit session refs if the backend hasn't refreshed away from `oldRef` yet.
    if (oldRef !== null && reportedRef !== null && sameSession(adapter, reportedRef, oldRef)) return null;
    if (reportedRef === null && adapter.sessionRefTiming !== "lazy") return null;

    const after = await foreground().catch(() => null);
    if (!after || after.pane_id !== target.paneId) return null;
    const nextPid = after.foreground_process_group_id;
    if (!nextPid || (previousPid !== null && nextPid === previousPid) || !adapter.isOccupant(after)) return null;
    const nextInstanceId =
      reportedRef === null && adapter.sessionRefTiming === "lazy"
        ? await readInstanceId(nextPid, { fresh: true }).catch(() => null)
        : null;

    return {
      agentName: name, terminalId: target.terminalId, paneId: target.paneId,
      tabId: target.tabId, workspaceId: target.workspaceId, createdWorkspace: false, cwd, sessionRef: reportedRef,
      ...(nextInstanceId ? { freshProcess: { pid: nextPid, instanceId: nextInstanceId } } : {}),
      ...(omittedModel ? { omittedModel } : {}),
    };
  };

  for (;;) {
    if (signal.aborted) throw abortedError();
    const tick = now();
    let byName: AgentInfo | null | undefined;
    try {
      byName = await getAgent(name);
    } catch (error) {
      if (error instanceof LaunchError) throw error;
      byName = undefined;
    }

    if (byName) {
      registered = true;
      if (byName.terminal_id !== target.terminalId || (byName.name != null && byName.name !== name)) {
        throw fail("not_ready", `Agent ${name} no longer matches the target terminal`);
      }
      if (byName.agent) agentEverSet = true;
      if (byName.agent && byName.agent !== kind) {
        throw fail("not_ready", `The terminal backend detected agent "${byName.agent}" in the pane instead of "${kind}"`);
      }
      if (byName.agent_status === "blocked" && !allowBlocked && blockedCounts(byName)) {
        throw fail("not_ready", `Agent ${name} is blocked waiting for input before it is ready`);
      }
      const ready = await freshReady(byName);
      if (ready) return ready;

      if (byName.launch_pending && !byName.agent && !agentEverSet) {
        let idle = false;
        try {
          const info = await foreground();
          idle = !info.foreground_unknown && isPlainShellForeground(info) && !adapter.isOccupant(info);
        } catch {
          if (signal.aborted) throw abortedError();
        }
        if (!idle) ghostSince = null;
        else {
          ghostSince ??= tick;
          if (now() - ghostSince >= GHOST_MS) {
            throw await exitedError(`${kind} exited right after starting`);
          }
        }
      } else {
        ghostSince = null;
      }
    } else if (byName === null) {
      let byPane: AgentInfo | null | undefined;
      try {
        byPane = await getAgent(target.paneId);
      } catch (error) {
        if (error instanceof LaunchError) throw error;
        byPane = undefined;
      }
      if (byPane === null && registered) {
        throw await exitedError(`${kind} exited before it became ready`);
      }
      if (byPane) {
        if (byPane.terminal_id !== target.terminalId || (byPane.name != null && byPane.name !== name)) {
          throw fail("not_ready", "The pane now hosts a different agent than the one launched");
        }
        if (byPane.agent && byPane.agent !== kind) {
          throw fail("not_ready", `The terminal backend detected agent "${byPane.agent}" in the pane instead of "${kind}"`);
        }
        if (byPane.agent === kind) {
          try {
            await call("agent.rename", { target: target.paneId, name });
          } catch (error) {
            if (signal.aborted) throw abortedError();
            throw fail("timeout", `${kind} is running but the terminal backend would not re-attach the name ${name}: ${describe(error)}`);
          }
          registered = true;
          agentEverSet = true;
          if (byPane.agent_status === "blocked" && !allowBlocked && blockedCounts(byPane)) {
            throw fail("not_ready", `Agent ${name} is blocked waiting for input before it is ready`);
          }
          const ready = await freshReady(byPane);
          if (ready) return ready;
        }
      }
    }

    if (now() >= deadline) {
      throw fail(
        "timeout",
        `Agent ${name} was not ready within ${Math.round((START_TIMEOUT_MS + DEADLINE_SLACK_MS) / 1000)}s; ${kind} may still be starting`,
      );
    }
    await sleep(POLL_MS);
  }
}
