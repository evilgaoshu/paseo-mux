import type { PluginClientContext } from "@getpaseo/plugin/client";
import { errorMessage, HERDR_SHELL_PROVIDER, needsHomeExpansion, SHELL_INPUT_SETTINGS_PATH, validateFolder } from "./helpers.js";
import { HERDR_BIND_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import type { OverviewAgent } from "../shared/rpc.js";

/** A command a Paseo terminal runs without a shell. */
export interface AttachSpec { command: string; args: string[] }

type Paseo = PluginClientContext["paseo"];
type Ready = (input: { terminalId: string }) => Promise<unknown>;

/** A pane the screen can bind a chat to. `plain` is a pane with no detected agent (a shell): it binds as shell input. */
export type BindTarget = Pick<OverviewAgent, "terminalId" | "paneId" | "provider" | "cwd"> & { plain?: boolean };

/** A new pane Herdr just opened (a plain shell), as `herdr.pane.create` and `herdr.workspace.create` report it. */
export interface NewPane {
  terminalId: string;
  paneId: string;
  cwd: string | null;
  /** The plugin setting that lets a chat type into a plain shell is on. */
  shellInput: boolean;
  /** The backend's attach argv for the pane (`herdr-core attach`, `tmux attach-session`); absent or null when the daemon can't offer it. */
  attach?: AttachSpec | null;
}

/**
 * What "New agent" did with the pane Herdr opened: `agentId` is a chat bound to it to open; `workspaceId` is the Paseo
 * workspace now holding a terminal attached to it (no chat is possible while shell input is off); a bare `note` means neither
 * could be done and the user needs to be told.
 */
export type NewAgentResult =
  | { agentId: string; note: null }
  | { agentId: null; workspaceId: string; note: null }
  | { agentId: null; note: string };

const TMUX_PANE_RE = /^%\d+$/;
const TMUX_SESSION_RE = /^(?:\$\d+|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const HC_ADDR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Safe argv to attach to a tmux pane when `terminalId` starts with `tmux:`. Returns null on invalid IDs. */
export function tmuxClientAttachSpec(terminalId: string, workspaceId?: string): AttachSpec | null {
  const rawPane = terminalId.startsWith("tmux:") ? terminalId.slice(5) : terminalId;
  if (!TMUX_PANE_RE.test(rawPane)) return null;
  const rawWsCandidate = workspaceId?.startsWith("tmux:ws:")
    ? workspaceId.slice(8)
    : workspaceId?.startsWith("tmux:")
      ? workspaceId.slice(5)
      : null;
  const rawWs = rawWsCandidate && TMUX_SESSION_RE.test(rawWsCandidate) ? rawWsCandidate : null;
  const args = rawWs ? ["attach-session", "-t", rawWs] : ["attach-session"];
  args.push(";", "select-pane", "-t", rawPane);
  return { command: "tmux", args };
}

/** Safe argv to attach to a `herdr-core` terminal (`herdr-core attach <addr>`). Returns null on invalid addresses. */
export function herdrCoreClientAttachSpec(terminalId: string): AttachSpec | null {
  const raw = terminalId.startsWith("hc:") ? terminalId.slice(3) : terminalId;
  if (!raw || raw.includes("..") || !HC_ADDR_RE.test(raw)) return null;
  return { command: "herdr-core", args: ["attach", raw] };
}

/**
 * Open a Herdr, herdr-core, or tmux pane as a Paseo terminal in the workspace for `cwd`: a terminal running the attach
 * command without a shell. Returns the Paseo workspace to navigate to.
 */
export async function openMuxTerminal(
  paseo: Paseo,
  target: { cwd: string | null; attach: AttachSpec | null | undefined; name: string; terminalId?: string; workspaceId?: string },
): Promise<string> {
  const isRex = Boolean(target.terminalId?.startsWith("rex:"));
  if (isRex) {
    throw new Error("Rex panes don't support interactive CLI terminal attach; open the pane in your Rex app or chat with the agent directly here.");
  }
  const isHc = Boolean(target.terminalId?.startsWith("hc:"));
  const isTmux = Boolean(target.terminalId?.startsWith("tmux:"));
  const attach =
    target.attach ??
    (isHc && target.terminalId
      ? herdrCoreClientAttachSpec(target.terminalId)
      : isTmux && target.terminalId
        ? tmuxClientAttachSpec(target.terminalId, target.workspaceId)
        : null);
  if (!attach || !target.cwd) {
    const cli = isHc ? "herdr-core" : isTmux ? "tmux" : "terminal";
    throw new Error(`This pane can't be opened as a terminal here: the daemon could not find the ${cli} command, or the pane has no folder`);
  }
  const workspace = await paseo.workspaces.open(target.cwd);
  await workspace.terminals.create({ name: target.name, command: attach.command, args: attach.args });
  return workspace.id;
}

/**
 * One-tap "open chat" for a running pane: create a chat in its folder's workspace that binds the existing pane (no process
 * is launched), then tell the server Paseo is listening so the earlier conversation arrives (IMPLEMENTATION.md C27). A
 * failed `ready` call is harmless: the server re-sends after a fallback delay. A pane with no agent binds as shell input,
 * which the server refuses unless the plugin setting allows it.
 */
export async function bindHerdrChat(paseo: Paseo, ready: Ready, agent: BindTarget, title: string): Promise<string> {
  if (!agent.provider || !agent.cwd) throw new Error("This agent can't be opened in Paseo");
  const workspace = await paseo.workspaces.open(agent.cwd);
  const chat = await workspace.agents.create({
    title,
    config: {
      provider: `${agent.provider}/${NATIVE_DEFAULT_MODEL}`,
      options: { [HERDR_BIND_OPTION]: { terminalId: agent.terminalId, paneId: agent.paneId, ...(agent.plain ? { allowShell: true } : {}) } },
    },
  });
  await ready({ terminalId: agent.terminalId }).catch(() => undefined);
  return chat.id;
}

/**
 * "New agent" for a pane Herdr just opened: bind a chat to it. Never starts a process: the pane stays an empty shell. Without
 * the shell setting a chat can't type into it, so the pane opens as a Paseo terminal instead (the user types in it there); only
 * when that is impossible does `note` say what to do.
 */
export async function bindNewPane(paseo: Paseo, ready: Ready, pane: NewPane, fallbackCwd: string | null, title: string): Promise<NewAgentResult> {
  const cwd = pane.cwd ?? fallbackCwd;
  if (!pane.shellInput || !cwd) {
    // No chat can type into the shell, so show the pane itself as a Paseo terminal the user can type in.
    const isHc = pane.terminalId.startsWith("hc:");
    const isTmux = pane.terminalId.startsWith("tmux:");
    if (cwd && (pane.attach || isHc || isTmux)) {
      const prefix = isHc ? "herdr-core" : isTmux ? "tmux" : "Herdr";
      try {
        return { agentId: null, workspaceId: await openMuxTerminal(paseo, { cwd, attach: pane.attach, name: `${prefix}: ${title}`, terminalId: pane.terminalId }), note: null };
      } catch (error) {
        throw new Error(`Opened a new terminal in ${title}, but couldn't open it here: ${errorMessage(error)}`);
      }
    }
    return {
      agentId: null,
      note: `Opened a new terminal in ${title}. Open it from the list below with "Open existing terminal". A chat can type into a plain shell only when "Allow shell input" is on (${SHELL_INPUT_SETTINGS_PATH}).`,
    };
  }
  try {
    const agentId = await bindHerdrChat(paseo, ready, { terminalId: pane.terminalId, paneId: pane.paneId, provider: HERDR_SHELL_PROVIDER, cwd, plain: true }, title);
    return { agentId, note: null };
  } catch (error) {
    throw new Error(`Opened a new terminal in ${title}, but couldn't attach a chat to it: ${errorMessage(error)}`);
  }
}

/**
 * Start a dedicated coding agent (`herdr-agy`, `herdr-claude`, `herdr-codex`, `herdr-pi`) in `folder`
 * through Paseo's native `agents.create` launch path, so the daemon spawns the agent on the active
 * backend (`herdr-core` / Rex / `tmux`) and binds a live chat to it.
 */
export async function launchMuxAgent(
  paseo: Paseo,
  folder: string,
  provider: string,
  options: {
    title?: string;
    /** Asks the daemon for the absolute form of a `~` path (the client can't know the daemon's home). */
    resolve?: (folder: string) => Promise<string | null>;
  } = {},
): Promise<NewAgentResult> {
  const invalid = validateFolder(folder);
  if (invalid) throw new Error(invalid);
  let cwd = folder.trim();
  if (needsHomeExpansion(cwd)) {
    const resolved = options.resolve ? await options.resolve(cwd) : null;
    if (!resolved) throw new Error("Enter an absolute folder path");
    cwd = resolved;
  }
  const baseName = cwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? cwd;
  const workspace = await paseo.workspaces.open(cwd);
  const chat = await workspace.agents.create({
    title: options.title?.trim() || baseName,
    config: {
      provider: `${provider}/${NATIVE_DEFAULT_MODEL}`,
    },
  });
  return { agentId: chat.id, note: null };
}

/**
 * "New agent" for a folder: open a new Herdr workspace there (`createWorkspace`) and bind a chat to its first pane.
 * Same limits as {@link bindNewPane}.
 */
export async function createHerdrChat(
  paseo: Paseo,
  ready: Ready,
  folder: string,
  createWorkspace: (cwd: string) => Promise<NewPane & { label: string }>,
  /** Asks the daemon for the absolute form of a `~` path (the client can't know the daemon's home). */
  resolve?: (folder: string) => Promise<string | null>,
): Promise<NewAgentResult> {
  const invalid = validateFolder(folder);
  if (invalid) throw new Error(invalid);
  let cwd = folder.trim();
  if (needsHomeExpansion(cwd)) {
    const resolved = resolve ? await resolve(cwd) : null;
    if (!resolved) throw new Error("Enter an absolute folder path");
    cwd = resolved;
  }
  const pane = await createWorkspace(cwd);
  return bindNewPane(paseo, ready, pane, cwd, pane.label);
}
