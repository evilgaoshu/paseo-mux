import type { ProviderConfigChanges } from "@getpaseo/plugin/server/provider";
import type { PaneProcessInfo } from "./backend/protocol.js";
import type { ProcessMode, ScreenMode } from "./harness/config-types.js";
import type { HarnessAdapter, ModeSwitchResult, PermissionModesSpec, TranscriptSnapshot } from "./harness/types.js";

/** What the validated foreground process proves about the mode. Without one, an adapter that reads it cannot tell. */
export function processModeOf(adapter: HarnessAdapter, process: PaneProcessInfo | null): ProcessMode {
  if (!adapter.processPermissionMode) return { kind: "none" };
  return process ? adapter.processPermissionMode(process) : { kind: "unknown" };
}

/** Refusals shared by both kinds of live change; nothing was written when one of these is shown. */
export const MODEL_CHANGE_TEXT = {
  readOnly: "This conversation is read-only; model and thinking level cannot be changed",
  remote: "Runtime model switching is only supported for local terminal panes",
  unguarded: "This terminal backend does not support guarded runtime model switching",
  busy: "The agent is working; change the model between turns",
  blocked: "The agent is waiting for approval in the terminal; change the model between turns",
  notIdle: "The agent is working or its turn state is unknown; change the model between turns",
};
export const MODE_CHANGE_TEXT: typeof MODEL_CHANGE_TEXT = {
  readOnly: "This conversation is read-only; the permission mode cannot be changed",
  remote: "Changing the permission mode is only supported for local terminal panes",
  unguarded: "This terminal backend does not support changing the permission mode safely",
  busy: "The agent is working; change the permission mode between turns",
  blocked: "The agent is waiting for approval in the terminal; change the permission mode between turns",
  notIdle: "The agent is working or its turn state is unknown; change the permission mode between turns",
};

/** For a chat that waits for a message to resume its session. */
export const PARKED_CHANGE_TEXT = "The agent is not running; send a message to resume its session first";

/** Modes of an adapter that can switch them in a running session, or `null`. */
export function switchableModes(adapter: HarnessAdapter): PermissionModesSpec | null {
  return typeof adapter.switchMode === "function" ? (adapter.permissionModes ?? null) : null;
}

/** Pure check of a request that names a permission mode. A request that also changes anything else is refused as a whole. */
export function validateModeChange(
  changes: ProviderConfigChanges,
  modes: PermissionModesSpec | null,
): { code: string; message: string } | null {
  const refuse = (message: string) => ({ code: "unsupported", message });
  if (!modes) return refuse("The permission mode of a running terminal session can only be changed in the terminal");
  if (
    changes.model !== undefined || changes.thinkingOption !== undefined ||
    Object.keys(changes.settings ?? {}).length > 0 || Object.keys(changes.providerOptions ?? {}).length > 0
  ) {
    return refuse("Change the permission mode on its own, separately from the model and other settings; nothing was changed");
  }
  const target = modes.modes.find((mode) => mode.id === changes.mode);
  if (!target) return refuse("Choose a specific permission mode to switch to; nothing was changed");
  if (target.isUnattended === true) {
    return refuse("A permission mode that skips approvals can only be turned on in the terminal; nothing was changed");
  }
  return null;
}

/**
 * The mode last seen on the terminal screen. An agent may not write an idle switch to its transcript until the next
 * prompt, so this outranks the transcript until the transcript gets a newer mode record.
 */
export class ScreenModeEvidence {
  private seen: {
    readonly mode: string | null;
    readonly records: number | undefined;
    readonly recorded: string | null | undefined;
    readonly labelled: boolean;
  } | null = null;

  /** `labelled`: the idle screen names this mode. */
  record(mode: string | null, snapshot: TranscriptSnapshot | null, labelled = false): void {
    this.seen = { mode, records: snapshot?.modeRecords, recorded: snapshot?.mode, labelled };
  }

  /**
   * The mode to show after a look at the idle screen: `null` clears it, `undefined` changes nothing. Only a mode the
   * screen has named is cleared, so a launch choice it never showed stays.
   */
  afterScreen(screen: ScreenMode): string | null | undefined {
    if (screen.kind === "mode") return screen.mode;
    return "unlabelled" in screen && this.seen?.labelled && this.seen.mode !== null ? null : undefined;
  }

  /** Mode to show for `snapshot`; `fallback` when neither the screen nor the transcript names one. */
  resolve(snapshot: TranscriptSnapshot | null | undefined, fallback: string | null): string | null {
    if (this.seen && this.isLatest(snapshot)) return this.seen.mode;
    return snapshot?.mode !== undefined ? snapshot.mode : fallback;
  }

  /** Whether `snapshot` brings a mode to show. A record newer than the screen counts even if it repeats the old value. */
  transcriptChanged(previous: TranscriptSnapshot | null, snapshot: TranscriptSnapshot): boolean {
    if (snapshot.mode === undefined || (this.seen && this.isLatest(snapshot))) return false;
    const overtaken = this.seen !== null;
    this.seen = null;
    return overtaken || snapshot.mode !== previous?.mode;
  }

  private isLatest(snapshot: TranscriptSnapshot | null | undefined): boolean {
    return snapshot?.modeRecords === this.seen?.records && snapshot?.mode === this.seen?.recorded;
  }
}

/** Answer a mode request. The mode the terminal really shows is announced before the answer, whatever the outcome. */
export function settleModeSwitch(
  result: ModeSwitchResult,
  answer: { readonly show: (mode: string | null) => void; readonly complete: () => void; readonly fail: (message: string, code: string) => void },
): void {
  if (result.type === "rejected") return answer.fail(result.message, result.code);
  answer.show(result.mode);
  if (result.type === "switched") return answer.complete();
  if (result.type === "unavailable") return answer.fail(result.message, "unsupported");
  answer.fail(`${result.message} The permission mode may have changed; check the terminal.`, "uncertain");
}
