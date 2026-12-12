import { buildLocalProcessIdentity, type LocalProcessIdentityReader } from "../backend/process-identity.js";
import { BackendError, type RequestOptions } from "../backend/types.js";
import type { PaneProcessIdentityResult, PaneProcessInfo, PaneProcessInfoResult } from "../backend/protocol.js";
import { parseTmuxPaneId, toTmuxPaneId } from "./ids.js";
import type { TmuxProcessInspector } from "./process.js";
import { safeRawListPanes, type TmuxExecFn } from "./exec.js";
import type { TmuxSnapshotStore } from "./snapshot.js";

export interface TmuxPaneProcessesDeps {
  execTmux: TmuxExecFn;
  inspectProcess: TmuxProcessInspector;
  readProcessInstanceId?: LocalProcessIdentityReader;
  snapshots: TmuxSnapshotStore;
}

export interface TmuxLiveProcess {
  proc: PaneProcessInfo;
  paneCurrentCommand: string;
  paneInMode: boolean;
  alternateOn: boolean;
  paneDead: boolean;
  width: number;
  height: number;
}

/** A pane's foreground process and local process identity: live by default, or from the snapshot cache on request. */
export class TmuxPaneProcesses {
  private readonly execTmux: TmuxExecFn;
  private readonly inspectProcess: TmuxProcessInspector;
  private readonly readProcessInstanceId?: LocalProcessIdentityReader;
  private readonly snapshots: TmuxSnapshotStore;

  constructor(deps: TmuxPaneProcessesDeps) {
    this.execTmux = deps.execTmux;
    this.inspectProcess = deps.inspectProcess;
    this.readProcessInstanceId = deps.readProcessInstanceId;
    this.snapshots = deps.snapshots;
  }

  /**
   * The pane's live foreground process: a fresh `list-panes` and a process scan that starts after this call, never the
   * shared table of a recent poll. Pre-write checks rely on that: a table even 500 ms old can still show an agent that
   * has exited back to its shell, with the shell's stale `tpgid` pointing at it.
   */
  async getProcessInfo(paneId: string, options: RequestOptions = {}): Promise<PaneProcessInfo> {
    return (await this.getLiveProcess(paneId, options)).proc;
  }

  /**
   * {@link getProcessInfo} plus tmux's own live `pane_current_command` and pane mode/dead/dimension state, for
   * callers that cross-check pane readiness before writing.
   */
  async getLiveProcess(paneId: string, options: RequestOptions = {}): Promise<TmuxLiveProcess> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const match = rawPanes.find((p) => p.id === rawPane);
    if (!match) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
    const proc = await this.inspectProcess(
      {
        paneId: toTmuxPaneId(match.id),
        panePid: match.pid,
        paneTty: match.tty,
        paneCurrentCommand: match.command,
        paneCurrentPath: match.cwd,
        paneDead: match.paneDead,
      },
      { fresh: true },
    );
    return {
      proc,
      paneCurrentCommand: match.command,
      paneInMode: match.paneInMode,
      alternateOn: match.alternateOn,
      paneDead: match.paneDead,
      width: match.width,
      height: match.height,
    };
  }

  /**
   * Live by default (see {@link getProcessInfo}) so validation, restart, and launch checks never see stale PIDs.
   * With `cached = true` (overview reads and cross-backend dedup), serves from the recent
   * `snapshotState()` cache (or coalesced snapshot) without spawning extra `list-panes` / process probes.
   */
  async paneProcessInfo(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessInfoResult> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const nsPaneId = toTmuxPaneId(rawPane);
    if (cached && this.snapshots.ttlMs > 0) {
      const fresh = this.snapshots.fresh();
      if (fresh) {
        const hit = fresh.processByPaneId.get(nsPaneId);
        if (hit) return { type: "pane_process_info", process_info: hit };
      } else {
        const hadInFlight = this.snapshots.hasInFlight();
        const snap = await this.snapshots.get(options, false);
        const hit = snap.processByPaneId.get(nsPaneId);
        if (hit) return { type: "pane_process_info", process_info: hit };
        if (!hadInFlight) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
      }
    }
    const process_info = await this.getProcessInfo(paneId, options);
    return { type: "pane_process_info", process_info };
  }

  async inspectProcessIdentity(paneId: string, options: RequestOptions = {}, cached = false): Promise<PaneProcessIdentityResult> {
    const { process_info: proc } = await this.paneProcessInfo(paneId, options, cached);
    if (!cached && proc.foreground_unknown) {
      throw new BackendError("unavailable", `Could not verify foreground process identity for tmux pane ${paneId}`);
    }
    const pid = proc.foreground_process_group_id ?? (cached ? proc.shell_pid : null) ?? null;
    return buildLocalProcessIdentity({
      pid,
      tty: proc.tty ?? null,
      cached,
      readProcessInstanceId: this.readProcessInstanceId,
    });
  }
}
