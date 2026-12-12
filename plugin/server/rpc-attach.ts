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
  tmuxArgsFor(terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[];
  /**
   * Runs `herdr-core attach <addr>` or `tmux attach-session ...` without a shell, for a Paseo terminal. Rex blocks
   * have no attach command (`BackendCapabilities.terminalAttach === false`).
   */
  terminalAttachFor(
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    capabilities?: BackendCapabilities,
  ): Promise<{ command: string; args: string[] } | null>;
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
  const tmuxArgsFor = (terminalId: string, pane?: { workspaceId?: string; tabId?: string }): string[] =>
    (deps.tmuxAttachArgs ?? defaultTmuxAttachArgs)(terminalId, pane);
  const hcAttachSpec = async (terminalId: string): Promise<{ command: string; args: string[] } | null> => {
    const hcPath = await findHerdrCoreBinary();
    const args = safeHcArgsFor(terminalId);
    if (!hcPath || !args) return null;
    return { command: hcPath, args };
  };
  const tmuxAttachSpec = async (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
  ): Promise<{ command: string; args: string[] } | null> => {
    const tmuxPath = await findTmuxBinary();
    if (!tmuxPath) return null;
    const args = tmuxArgsFor(terminalId, pane);
    return { command: tmuxPath, args };
  };
  const terminalAttachFor = async (
    terminalId: string,
    pane?: { workspaceId?: string; tabId?: string },
    capabilities?: BackendCapabilities,
  ): Promise<{ command: string; args: string[] } | null> => {
    if (capabilities && !capabilities.terminalAttach) return null;
    if (isHerdrCoreBackendId(terminalId)) return hcAttachSpec(terminalId);
    if (isRexBackendId(terminalId)) return null;
    if (isTmuxBackendId(terminalId)) return tmuxAttachSpec(terminalId, pane);
    return null;
  };
  return { findTmuxBinary, findHerdrCoreBinary, findRexBinary, safeHcArgsFor, safeRexArgsFor, tmuxArgsFor, terminalAttachFor };
}
