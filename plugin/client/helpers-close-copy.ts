/** Pure text of the pane sheet's close confirmation: what closing this pane stops and what it leaves behind. */
import type { OverviewAgent } from "../shared/rpc.js";
import { backendOf } from "./helpers-backend.js";
import { tabText } from "./helpers-place.js";

export interface PaneCloseCopy {
  title: string;
  /** Shown emphasised, first: an agent that is cut off or stopped mid-question. */
  warning: string | null;
  body: string[];
}

export function paneCloseCopy({ agent, label, tab, tabPanes, remoteMachine, hasRemoteChat, unverifiedReason }: {
  agent: Pick<OverviewAgent, "terminalId" | "backend" | "plain" | "status" | "harness" | "program" | "provider" | "closeIdentity" | "lastAssistantAt">;
  label: string;
  tab: { number: number; label: string };
  tabPanes: number;
  remoteMachine: string | null;
  hasRemoteChat: boolean;
  /** Set when the server could not check the pane and asks for a second confirmation. */
  unverifiedReason: string | null;
}): PaneCloseCopy {
  if (unverifiedReason !== null) {
    return {
      title: "Couldn't confirm what's running here",
      warning: null,
      body: [unverifiedReason, "Nothing was closed. Closing now stops whatever is running there."],
    };
  }

  const harness = agent.harness ?? "The agent";
  let warning: string | null = null;
  if (!agent.plain && agent.status === "working") warning = `${harness} is still working and will be cut off.`;
  if (!agent.plain && agent.status === "blocked") warning = `${harness} is waiting for your answer and will be stopped.`;

  const sentences: string[] = [];
  if (!warning) {
    if (!agent.plain) sentences.push(`${harness} will quit.`);
    else if (agent.program) sentences.push(`${agent.program} and anything still running in it will stop.`);
    else sentences.push("Everything running in this pane will stop.");
  }

  const name = tabText(tab);
  const id = name === `tab ${tab.number}` ? `${tab.number}` : `"${name}"`;
  if (tabPanes > 2) sentences.push(`The other ${tabPanes - 1} panes in tab ${id} stay open.`);
  else if (tabPanes === 2) sentences.push(`The other pane in tab ${id} stays open.`);
  // Only tmux lists every pane of a tab: herdr-core leaves out exited terminals and Rex non-terminal blocks.
  else if (backendOf(agent) === "tmux") sentences.push(`Tab ${id} closes too.`);
  else sentences.push("The tab closes too if this is its last pane.");

  // `lastAssistantAt` is the proof that a saved conversation exists to resume.
  if (!remoteMachine && !agent.plain && agent.provider && agent.closeIdentity?.sessionRef && agent.lastAssistantAt) {
    // Non-breaking space: the button's name must not wrap between "+" and "New".
    sentences.push("You can resume this conversation from +\u00a0New.");
  }
  if (remoteMachine && hasRemoteChat) sentences.push(`The linked chat on ${remoteMachine} is not archived.`);

  return {
    title: remoteMachine ? `Close ${label} on ${remoteMachine}?` : `Close ${label}?`,
    warning,
    body: [sentences.join(" ")],
  };
}
