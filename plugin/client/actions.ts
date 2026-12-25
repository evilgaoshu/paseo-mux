import type { PluginClientContext } from "@getpaseo/plugin/client";
import { errorMessage, remoteHostOf } from "./helpers.js";
import { needsHomeExpansion, validateFolder } from "./helpers-place.js";
import { MUX_BACKEND_OPTION, MUX_BIND_OPTION, MUX_RESUME_OPTION, MUX_WORKSPACE_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import type { LaunchBackendWire, OverviewAgent } from "../shared/rpc.js";

/** A command a Paseo terminal runs without a shell. */
export interface AttachSpec { command: string; args: string[] }

type Paseo = PluginClientContext["paseo"];
export type BindPaseo = { readonly workspaces: Pick<Paseo["workspaces"], "open"> };
type Ready = (input: { terminalId?: string; agentId?: string }) => Promise<unknown>;

/** A pane with a detected agent the screen can bind a chat to. */
export type BindTarget = Pick<OverviewAgent, "terminalId" | "paneId" | "provider" | "cwd">;

/** A new pane the backend just opened (a plain shell), as `mux.pane.create` and `mux.workspace.create` report it. */
export interface NewPane {
  terminalId: string;
  paneId: string;
  cwd: string | null;
  /** The backend's attach argv for the pane (`herdr-core attach`, `tmux attach-session`); absent or null when the daemon can't offer it. */
  attach?: AttachSpec | null;
}

/** The Paseo workspace and terminal created by {@link openMuxTerminal}. */
export interface OpenedMuxTerminal {
  readonly workspaceId: string;
  readonly terminalId: string | null;
}

/**
 * What a create action did: `agentId` is a chat to open; `workspaceId` (+ optional `terminalId`) is the Paseo
 * workspace now holding a terminal attached to a new pane; a bare `note` means neither could be done and the user
 * needs to be told.
 */
export type NewAgentResult =
  | { agentId: string; note: null }
  | { agentId: null; workspaceId: string; terminalId?: string | null; note: null }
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
  // `-u` as in the daemon's own attach argv (`server/rpc-attach.ts`): draw UTF-8 whatever the daemon's locale.
  const args = ["-u", "attach-session", ...(rawWs ? ["-t", rawWs] : [])];
  args.push(";", "select-pane", "-t", rawPane);
  return { command: "tmux", args };
}

/** Safe argv to attach to a `herdr-core` terminal (`herdr-core attach <addr>`). Returns null on invalid addresses. */
export function herdrCoreClientAttachSpec(terminalId: string): AttachSpec | null {
  const raw = terminalId.startsWith("hc:") ? terminalId.slice(3) : terminalId;
  if (!raw || raw.includes("..") || !HC_ADDR_RE.test(raw)) return null;
  return { command: "herdr-core", args: ["attach", raw] };
}

/** Asks the daemon for the absolute form of a `~` path (the client can't know the daemon's home). */
export type ResolveHome = (folder: string) => Promise<string | null>;

/**
 * Open a herdr-core, Rex or tmux pane as a Paseo terminal in the workspace for `cwd`: a terminal running the attach
 * command without a shell. A remote herdr-core pane's folder is on the other machine, so its terminal opens in this
 * daemon's home folder instead (through `resolveHome`). Returns the Paseo workspace and terminal IDs to navigate to.
 */
export async function openMuxTerminal(
  paseo: Paseo,
  target: { cwd: string | null; attach: AttachSpec | null | undefined; name: string; terminalId?: string; workspaceId?: string },
  resolveHome?: ResolveHome,
): Promise<OpenedMuxTerminal> {
  const isRex = Boolean(target.terminalId?.startsWith("rex:"));
  if (isRex) {
    throw new Error("Rex panes don't support interactive CLI terminal attach; open the pane in your Rex app or chat with the agent directly here.");
  }
  const isHc = Boolean(target.terminalId?.startsWith("hc:"));
  const isRemoteHc = Boolean(target.terminalId && remoteHostOf(target.terminalId));
  const isTmux = Boolean(target.terminalId?.startsWith("tmux:"));
  const attach =
    target.attach ??
    (isHc && target.terminalId
      ? herdrCoreClientAttachSpec(target.terminalId)
      : isTmux && target.terminalId
        ? tmuxClientAttachSpec(target.terminalId, target.workspaceId)
        : null);
  const cli = isHc ? "herdr-core" : isTmux ? "tmux" : "terminal";
  if (!attach) throw new Error(`This pane can't be opened as a terminal here: the daemon could not find the ${cli} command`);
  const localCwd = isRemoteHc ? (resolveHome ? await resolveHome("~") : null) : target.cwd;
  if (!localCwd) {
    throw new Error(isRemoteHc
      ? "This pane runs on another machine, and the daemon couldn't tell which local folder to open its terminal in"
      : "This pane can't be opened as a terminal here: the pane has no folder");
  }
  const workspace = await paseo.workspaces.open(localCwd);
  // A second "Terminal" press on the same pane reuses the terminal this client already attached (its tab is then
  // focused, not duplicated). A different attach command, or a terminal Paseo no longer lists, creates a new one.
  // Only for an attach that is tied to its one pane: a command chain (`tmux attach-session … ; select-pane …`)
  // joins a session whose current window and pane are shared by every client, so an old terminal may show another
  // pane by now and a new attach is what selects the pane again.
  const reuseKey = target.terminalId && attachIsPaneBound(attach) ? `${workspace.id}\0${target.terminalId}` : null;
  const attachKey = JSON.stringify([attach.command, attach.args]);
  const known = reuseKey ? openedTerminals.get(reuseKey) : undefined;
  if (reuseKey && known) {
    if (known.attachKey === attachKey && (await isTerminalListed(workspace, known.terminalId))) {
      return { workspaceId: workspace.id, terminalId: known.terminalId };
    }
    openedTerminals.delete(reuseKey);
  }
  const created = await workspace.terminals.create({ name: target.name, command: attach.command, args: attach.args });
  const terminalId = typeof created?.id === "string" && created.id.trim().length > 0 ? created.id : null;
  if (reuseKey && terminalId) {
    openedTerminals.set(reuseKey, { terminalId, attachKey });
    // Bounded: drop the oldest entry once a long session has opened many panes.
    if (openedTerminals.size > MAX_OPENED_TERMINALS) openedTerminals.delete(openedTerminals.keys().next().value!);
  }
  return { workspaceId: workspace.id, terminalId };
}

/** True when the attach argv is one plain command for one pane (`herdr-core attach <addr>`), not a `;`-chained selection. */
export function attachIsPaneBound(attach: AttachSpec): boolean {
  return !attach.args.includes(";");
}

const MAX_OPENED_TERMINALS = 128;
/** `workspace id + pane terminal id` -> the Paseo terminal this client attached to it, and the attach command it runs. */
const openedTerminals = new Map<string, { readonly terminalId: string; readonly attachKey: string }>();

/** True only when Paseo lists the terminal; a failed or unusable listing means "not known", so a fresh terminal is created. */
async function isTerminalListed(
  workspace: { readonly terminals: { list(): Promise<{ entries: readonly { id: string }[] }> } },
  terminalId: string,
): Promise<boolean> {
  try {
    return (await workspace.terminals.list()).entries.some((entry) => entry.id === terminalId);
  } catch {
    return false;
  }
}

/** Forgets every remembered pane terminal (tests). */
export function resetOpenedTerminals(): void {
  openedTerminals.clear();
}

/**
 * One-tap "open chat" for a running pane: create a chat in its folder's workspace that binds the existing pane (no process
 * is launched), then tell the server Paseo is listening so the earlier conversation arrives (IMPLEMENTATION.md C27). A
 * failed `ready` call is harmless: the server re-sends after a fallback delay.
 */
export async function bindMuxChat(paseo: BindPaseo, ready: Ready, agent: BindTarget, title: string): Promise<string> {
  if (!agent.provider || !agent.cwd) throw new Error("This agent can't be opened in Paseo");
  const workspace = await paseo.workspaces.open(agent.cwd);
  const chat = await workspace.agents.create({
    title,
    config: {
      provider: `${agent.provider}/${NATIVE_DEFAULT_MODEL}`,
      options: { [MUX_BIND_OPTION]: { terminalId: agent.terminalId, paneId: agent.paneId } },
    },
  });
  await ready({ terminalId: agent.terminalId }).catch(() => undefined);
  return chat.id;
}

/**
 * A pane the backend just opened (an empty shell): show it as a Paseo terminal so the user can start whatever they want in
 * it. Only when that is impossible does `note` say where to find it.
 */
export async function openNewPane(
  paseo: Paseo,
  pane: NewPane,
  fallbackCwd: string | null,
  title: string,
  resolveHome?: ResolveHome,
): Promise<NewAgentResult> {
  const cwd = pane.cwd ?? fallbackCwd;
  const isHc = pane.terminalId.startsWith("hc:");
  const isTmux = pane.terminalId.startsWith("tmux:");
  // A remote herdr-core pane opens in this daemon's home folder (see openMuxTerminal), so it needs no folder of its own.
  const remote = remoteHostOf(pane.terminalId) !== null;
  if ((cwd || remote) && (pane.attach || isHc || isTmux)) {
    const prefix = isHc ? "herdr-core" : isTmux ? "tmux" : "Terminal";
    try {
      const target = { cwd, attach: pane.attach, name: `${prefix}: ${title}`, terminalId: pane.terminalId };
      const opened = await openMuxTerminal(paseo, target, resolveHome);
      return { agentId: null, workspaceId: opened.workspaceId, terminalId: opened.terminalId, note: null };
    } catch (error) {
      throw new Error(`Opened a new terminal in ${title}, but couldn't open it here: ${errorMessage(error)}`);
    }
  }
  if (pane.terminalId.startsWith("rex:")) {
    return {
      agentId: null,
      note: `Created a new pane in ${title}. Rex panes can't be attached in Paseo — open it in the Rex app.`,
    };
  }
  return { agentId: null, note: `Opened a new terminal in ${title}. Open it from the list below.` };
}

/**
 * Start a dedicated coding agent (`mux-agy`, `mux-claude`, `mux-codex`, `mux-pi`) in `folder`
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
    /** Existing backend workspace id to open the new agent tab in directly (skips cwd reverse lookup). */
    workspaceId?: string;
    /** Target backend for launching in a new folder (`"auto"` overrides `defaultLaunchBackend` with automatic priority). */
    backend?: LaunchBackendWire;
    /** Model the user picked; omitted means `native-default`, the agent's own configuration. */
    model?: string;
    /** Thinking level the user picked; omitted means none is sent. */
    thinkingOptionId?: string;
    /** Permission mode the user picked; omitted means none is sent, so the agent's configured mode applies. */
    modeId?: string;
    /** Saved session to resume, as `mux.sessions.list` reported it; `ready` then asks for its earlier conversation. */
    resume?: { id: string; ready: Ready };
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
  const providerOptions: Record<string, unknown> = {};
  if (options.workspaceId) providerOptions[MUX_WORKSPACE_OPTION] = options.workspaceId;
  else if (options.backend) providerOptions[MUX_BACKEND_OPTION] = options.backend;
  if (options.resume) providerOptions[MUX_RESUME_OPTION] = options.resume.id;
  const model = options.model?.trim() || NATIVE_DEFAULT_MODEL;
  const thinkingOptionId = options.thinkingOptionId?.trim() || undefined;
  const modeId = options.modeId?.trim() || undefined;
  const chat = await workspace.agents.create({
    title: options.title?.trim() || baseName,
    config: {
      provider: `${provider}/${model}`,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(modeId ? { modeId } : {}),
      ...(Object.keys(providerOptions).length > 0 ? { options: providerOptions } : {}),
    },
  });
  // As in bindMuxChat: harmless when it fails, because the server sends the history after a delay anyway.
  await options.resume?.ready({ agentId: chat.id }).catch(() => undefined);
  return { agentId: chat.id, note: null };
}

/** Open a new backend workspace in `folder` and show its first pane as a Paseo terminal (see {@link openNewPane}). */
export async function createMuxTerminal(
  paseo: Paseo,
  folder: string,
  createWorkspace: (cwd: string) => Promise<NewPane & { label: string }>,
  resolve?: ResolveHome,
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
  return openNewPane(paseo, pane, cwd, pane.label, resolve);
}
