import { isAbsolute } from "node:path";
import type { BackendKind } from "../shared/rpc.js";
import type { BackendCapabilities } from "./backend/pane-backend.js";
import { isHerdrCoreBackendId, isRexBackendId, isTmuxBackendId } from "./backend/composite.js";
import { expandHome } from "./folders.js";
import type { ManagementDeps } from "./rpc-context.js";
import { findOnPath } from "./rpc-support.js";

const SHELL_SAFE = /^[A-Za-z0-9_.@%+=:,/-]+$/;
export const shellQuoteArg = (value: string): string => (SHELL_SAFE.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/** Fallback safe `tmux` attach argv when `deps.tmuxAttachArgs` is not explicitly injected. */
function defaultTmuxAttachArgs(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[] {
  const rawPane = terminalId.startsWith("tmux:") ? terminalId.slice(5) : terminalId;
  const rawWs = pane?.workspaceId?.startsWith("tmux:ws:")
    ? pane.workspaceId.slice(8)
    : pane?.workspaceId?.startsWith("tmux:")
      ? pane.workspaceId.slice(5)
      : null;
  const args = rawWs ? ["attach-session", "-t", rawWs] : ["attach-session"];
  if (rawPane) args.push(";", "select-pane", "-t", rawPane);
  return args;
}

const SAFE_HC_ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Fallback safe `herdr-core attach <addr>` argv when `deps.hcAttachArgs` is not explicitly injected. */
function defaultHcAttachArgs(terminalId: string): string[] | null {
  const raw = terminalId.startsWith("hc:") ? terminalId.slice(3) : terminalId;
  if (!raw || raw.includes("..") || !SAFE_HC_ADDR_RE.test(raw)) return null;
  return ["attach", raw];
}

const SAFE_REX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Fallback safe `rex --autostart=false block focus <block>` argv when `deps.rexFocusArgs` is not injected. */
function defaultRexFocusArgs(terminalId: string): string[] | null {
  const raw = terminalId.startsWith("rex:") ? terminalId.slice(4) : terminalId;
  if (!raw || raw.includes("..") || !SAFE_REX_ID_RE.test(raw)) return null;
  return ["--autostart=false", "block", "focus", raw];
}

export function backendKindOfId(id: string): BackendKind | undefined {
  if (isHerdrCoreBackendId(id)) return "herdr-core";
  if (isRexBackendId(id)) return "rex";
  if (isTmuxBackendId(id)) return "tmux";
  return undefined;
}

/** Binary lookups and safe argv builders for reaching a pane from another terminal. */
export interface AttachCommands {
  findTmuxBinary(): Promise<string | null>;
  findHerdrCoreBinary(): Promise<string | null>;
  findRexBinary(rexBin?: string): Promise<string | null>;
  safeHcArgsFor(terminalId: string): string[] | null;
  safeRexArgsFor(terminalId: string, sessionId?: string): string[] | null;
  safeTmuxArgsFor(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[] | null;
  /**
   * Copyable shell command string for reaching a pane from another terminal (including Rex's one-shot GUI
   * focus command). Empty when the pane's backend has no copyable command or the id is malformed.
   */
  attachCommandFor(
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    options?: { rexBinCommand?: string },
  ): string;
  /**
   * Runs `herdr-core attach <addr>` or `tmux attach-session ...` without a shell, for a Paseo terminal. Rex blocks
   * have no attach command (`BackendCapabilities.terminalAttach === false`).
   */
  terminalAttachFor(
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    capabilities?: BackendCapabilities,
  ): Promise<{ command: string; args: string[] } | null>;
  /**
   * Per-snapshot attach resolver sharing the exact capability gating and command resolution of
   * `terminalAttachFor`, while coalescing binary lookups across all panes in one overview pass.
   */
  createAttachResolver(): (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    capabilities?: BackendCapabilities,
  ) => Promise<{ command: string; args: string[] } | null>;
}

export function createAttachCommands(deps: ManagementDeps, now: () => number, home?: () => string): AttachCommands {
  const findTmuxBinary = (): Promise<string | null> =>
    deps.findTmux ? deps.findTmux() : findOnPath("tmux", deps.env, { now });
  const findHerdrCoreBinary = (): Promise<string | null> =>
    deps.findHerdrCore ? deps.findHerdrCore() : findOnPath("herdr-core", deps.env, { now });
  const findRexBinary = (rexBin?: string): Promise<string | null> => {
    if (deps.findRex) return deps.findRex(rexBin);
    const explicit = rexBin?.trim();
    if (explicit) {
      const expanded = home ? expandHome(explicit, home()) : explicit;
      if (isAbsolute(expanded)) return Promise.resolve(expanded);
      return findOnPath(expanded, deps.env, { now });
    }
    return findOnPath("rex", deps.env, { now });
  };
  const safeHcArgsFor = (terminalId: string): string[] | null => {
    try {
      return deps.hcAttachArgs ? deps.hcAttachArgs(terminalId) : defaultHcAttachArgs(terminalId);
    } catch {
      return null;
    }
  };
  const safeRexArgsFor = (terminalId: string, sessionId?: string): string[] | null => {
    try {
      return deps.rexFocusArgs ? deps.rexFocusArgs(terminalId, sessionId) : defaultRexFocusArgs(terminalId);
    } catch {
      return null;
    }
  };
  const safeTmuxArgsFor = (terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[] | null => {
    try {
      return (deps.tmuxAttachArgs ?? defaultTmuxAttachArgs)(terminalId, pane);
    } catch {
      return null;
    }
  };
  const attachCommandFor = (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    options?: { rexBinCommand?: string },
  ): string => {
    if (isHerdrCoreBackendId(terminalId)) {
      const args = safeHcArgsFor(terminalId);
      return args ? ["herdr-core", ...args.map(shellQuoteArg)].join(" ") : "";
    }
    if (isRexBackendId(terminalId)) {
      const args = safeRexArgsFor(terminalId, pane?.workspaceId);
      return args ? [options?.rexBinCommand ?? "rex", ...args.map(shellQuoteArg)].join(" ") : "";
    }
    if (isTmuxBackendId(terminalId)) {
      const args = safeTmuxArgsFor(terminalId, pane);
      return args ? ["tmux", ...args.map(shellQuoteArg)].join(" ") : "";
    }
    return "";
  };
  const resolveTerminalAttach = async (
    terminalId: string,
    pane: { workspaceId?: string; tabId?: string } | undefined,
    capabilities: BackendCapabilities | undefined,
    finders: {
      findHerdrCore: () => Promise<string | null>;
      findTmux: () => Promise<string | null>;
    },
  ): Promise<{ command: string; args: string[] } | null> => {
    if (capabilities && !capabilities.terminalAttach) return null;
    if (isHerdrCoreBackendId(terminalId)) {
      const args = safeHcArgsFor(terminalId);
      if (!args) return null;
      const hcPath = await finders.findHerdrCore();
      return hcPath ? { command: hcPath, args } : null;
    }
    if (isTmuxBackendId(terminalId)) {
      const args = safeTmuxArgsFor(terminalId, pane);
      if (!args) return null;
      const tmuxPath = await finders.findTmux();
      // `-u`: a Paseo terminal is always UTF-8, but it inherits the daemon's environment, which may name no UTF-8
      // locale; tmux would then draw non-ASCII text as `_`. The copyable command leaves this to the user's terminal.
      return tmuxPath ? { command: tmuxPath, args: ["-u", ...args] } : null;
    }
    return null;
  };
  const terminalAttachFor = (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    capabilities?: BackendCapabilities,
  ): Promise<{ command: string; args: string[] } | null> =>
    resolveTerminalAttach(terminalId, pane, capabilities, {
      findHerdrCore: findHerdrCoreBinary,
      findTmux: findTmuxBinary,
    });
  const createAttachResolver = (): AttachCommands["terminalAttachFor"] => {
    let hcPromise: Promise<string | null> | undefined;
    let tmuxPromise: Promise<string | null> | undefined;
    const finders = {
      findHerdrCore: () => {
        if (!hcPromise) hcPromise = findHerdrCoreBinary();
        return hcPromise;
      },
      findTmux: () => {
        if (!tmuxPromise) tmuxPromise = findTmuxBinary();
        return tmuxPromise;
      },
    };
    return (terminalId, pane, capabilities) => resolveTerminalAttach(terminalId, pane, capabilities, finders);
  };
  return {
    findTmuxBinary,
    findHerdrCoreBinary,
    findRexBinary,
    safeHcArgsFor,
    safeRexArgsFor,
    safeTmuxArgsFor,
    attachCommandFor,
    terminalAttachFor,
    createAttachResolver,
  };
}
