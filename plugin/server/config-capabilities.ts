import type { ProviderConfigChanges } from "@getpaseo/plugin/server/provider";
import { MUX_BACKEND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { PaneReadResultSchema, type AgentInfo } from "./backend/protocol.js";
import type { BackendRequestFn } from "./backend/pane-backend.js";
import { processModeOf, validateModeChange } from "./config-mode.js";
import type { PaneProcessInfo } from "./backend/protocol.js";
import type { ScreenMode } from "./harness/config-types.js";
import type { ConfigureTransport, HarnessAdapter, HarnessModel, PermissionModesSpec, TranscriptSnapshot } from "./harness/types.js";

/**
 * Paseo keeps the model the replies name as the chat's model. A gateway can answer under a name it refuses as a
 * request, and then a process started with that name fails every message. True only for a name that is neither in the
 * static catalog nor one the adapter says can be asked for. Never applies to a model the user picked.
 */
export function isUnrequestableModel(
  adapter: Pick<HarnessAdapter, "canRequestModel">,
  model: string,
  catalog: readonly HarnessModel[] | null | undefined,
): boolean {
  if (!model || model === NATIVE_DEFAULT_MODEL || catalog?.some((candidate) => candidate.id === model)) return false;
  return adapter.canRequestModel?.(model) === false;
}

export interface ResolvedConfigureCapabilities {
  readonly model: boolean;
  readonly thinking: boolean;
  readonly transport: ConfigureTransport | null;
  readonly syncAfterReset?: false;
}

export function supportsLiveReadConfig(adapter: HarnessAdapter): boolean {
  return typeof adapter.readConfig === "function";
}

export function configureCapabilitiesOf(adapter: HarnessAdapter): ResolvedConfigureCapabilities {
  if (typeof adapter.configure !== "function") return { model: false, thinking: false, transport: null };
  const declared = adapter.configureCapabilities;
  if (declared) {
    const model = Boolean(declared.model);
    const thinking = Boolean(declared.thinking);
    if (!model && !thinking) return { model: false, thinking: false, transport: null };
    return {
      model, thinking, transport: declared.transport ?? (supportsLiveReadConfig(adapter) ? "companion" : "tui-slash"),
      ...(declared.syncAfterReset === false ? { syncAfterReset: false } : {}),
    };
  }
  return supportsLiveReadConfig(adapter)
    ? { model: true, thinking: true, transport: "companion" }
    : { model: false, thinking: false, transport: null };
}

export function supportsConfigureModel(adapter: HarnessAdapter): boolean { return configureCapabilitiesOf(adapter).model; }
export function supportsConfigureThinking(adapter: HarnessAdapter): boolean { return configureCapabilitiesOf(adapter).thinking; }
export function supportsConfigure(adapter: HarnessAdapter): boolean {
  const caps = configureCapabilitiesOf(adapter);
  return caps.model || caps.thinking;
}

/** Pure, atomic pre-I/O check of requested `session.configure` fields against `caps` (zero bytes written on refusal). */
export function validateConfigureChanges(
  changes: ProviderConfigChanges,
  caps: ResolvedConfigureCapabilities,
  modes: PermissionModesSpec | null = null,
): { code: string; message: string } | null {
  if (
    (changes.providerOptions && Object.hasOwn(changes.providerOptions, MUX_BACKEND_OPTION)) ||
    (changes.settings && Object.hasOwn(changes.settings, MUX_BACKEND_OPTION))
  ) {
    return { code: "unsupported", message: "The terminal backend cannot be changed after a session has opened" };
  }
  if (changes.mode !== undefined) return validateModeChange(changes, modes);
  const hasModel = changes.model !== undefined;
  const hasThinking = changes.thinkingOption !== undefined;
  const hasOther = Object.keys(changes.settings ?? {}).length > 0 || Object.keys(changes.providerOptions ?? {}).length > 0;
  if (!caps.model && !caps.thinking) {
    return {
      code: "unsupported",
      message: hasModel || hasThinking
        ? "The model or thinking level of a running terminal session can only be changed in the terminal"
        : "This setting cannot be changed on a running terminal session",
    };
  }
  if (hasOther) {
    return {
      code: "unsupported",
      message: caps.model && caps.thinking
        ? "Only the model and the thinking level can be changed"
        : caps.model
          ? "Only the model can be changed on a running terminal session"
          : "Only the thinking level can be changed on a running terminal session",
    };
  }
  if (hasModel && !caps.model) {
    return { code: "unsupported", message: "The model of a running terminal session can only be changed in the terminal" };
  }
  if (hasThinking && !caps.thinking) {
    return {
      code: "unsupported",
      message: hasModel
        ? "The thinking level of a running terminal session can only be changed in the terminal; nothing was changed"
        : "The thinking level of a running terminal session can only be changed in the terminal",
    };
  }
  if (
    caps.transport === "tui-slash" &&
    changes.model !== undefined &&
    (changes.model === null || changes.model.trim() === "" || changes.model.trim() === NATIVE_DEFAULT_MODEL)
  ) {
    return {
      code: "unsupported",
      message: "Choose a specific model to switch to; resetting to the default model can only be done in the terminal",
    };
  }
  return null;
}

/**
 * What the idle screen may still stand in for: nothing once the chat has messages, and never what the transcript records.
 * Records alone are not messages: the transcript a `/clear` starts already has some. Where the transcript never records a
 * mode, the screen names it at any time, unless the process proves one or its arguments cannot be read.
 */
export function screenStandIns(
  snapshot: TranscriptSnapshot | null,
  adapter: HarnessAdapter,
  process: PaneProcessInfo | null,
): { mode: boolean; model: boolean } {
  const empty = (snapshot?.items.length ?? 0) === 0;
  return {
    mode: (empty || adapter.transcriptRecordsMode === false) && snapshot?.mode === undefined &&
      processModeOf(adapter, process).kind === "none",
    model: empty && snapshot?.model === undefined && snapshot?.thinkingLevel === undefined,
  };
}

/** Read visible idle pane screen and parse active model/effort via `adapter.parseScreenConfig`, returning `null` on unknown/error. */
export async function readIdleScreenConfig(params: {
  adapter: HarnessAdapter;
  paneId: string;
  request: BackendRequestFn;
  signal: AbortSignal;
  models: readonly HarnessModel[] | null;
}): Promise<{ model?: string; thinkingLevel?: string | null } | null> {
  return readIdleScreen(params, (text) => params.adapter.parseScreenConfig?.(text, params.models) ?? null, params.adapter.parseScreenConfig);
}

/** What the visible idle screen says about the permission mode; `null` when it was not read. Sends nothing. */
export async function readIdleScreenMode(params: IdleScreenParams & { adapter: HarnessAdapter }): Promise<ScreenMode | null> {
  return readIdleScreen(params, (text) => params.adapter.parseScreenMode?.(text) ?? null, params.adapter.parseScreenMode);
}

interface IdleScreenParams {
  paneId: string;
  request: BackendRequestFn;
  signal: AbortSignal;
}

async function readIdleScreen<T>(params: IdleScreenParams, parse: (text: string) => T | null, supported: unknown): Promise<T | null> {
  if (!supported || params.signal.aborted) return null;
  try {
    const readSignal = AbortSignal.any([params.signal, AbortSignal.timeout(1_000)]);
    const raw = await params.request("pane.read", { pane_id: params.paneId, source: "visible", strip_ansi: true }, { signal: readSignal });
    if (params.signal.aborted) return null;
    const parsed = PaneReadResultSchema.safeParse(raw);
    return parsed.success ? parse(parsed.data.read.text) : null;
  } catch {
    return null;
  }
}

export function isIdleAgentStatus(status: AgentInfo["agent_status"]): boolean {
  return status === "idle" || status === "done";
}

export function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, parent: AbortSignal, ms: number): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent.addEventListener("abort", abort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error("Timed out reading the agent configuration")); }, ms);
  });
  return Promise.race([work(controller.signal), timeout]).finally(() => {
    clearTimeout(timer);
    parent.removeEventListener("abort", abort);
  });
}

const THINKING_LABEL_MAP: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
  ultra: "Ultra",
};

export function formatThinkingOptionLabel(level: string): string {
  return THINKING_LABEL_MAP[level.toLowerCase()] ?? level;
}

export function formatObservedModelDisplay(modelId: string): { label: string; description?: string } {
  const slash = modelId.lastIndexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    return { label: modelId.slice(slash + 1), description: modelId.slice(0, slash) };
  }
  return { label: modelId };
}
