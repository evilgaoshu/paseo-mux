import type { ProviderInput, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter, PaneObservation } from "./harness/types.js";
import type { AdapterResolver } from "./harness/resolve.js";
import type { AgentInfo } from "./backend/protocol.js";
import { bindingOf, persistenceOf } from "./binding.js";
import { agentPlace, chatTitle, terminalTitleOf } from "../shared/labels.js";
import { remoteHostOf } from "../shared/remote.js";

export interface DiscoveryOptions {
  /** Adapter routing for new work: a pane is listed only when `resolver.select(agent)` picks this adapter. */
  resolver: AdapterResolver;
  /**
   * Pane-mode adapters only: builds the per-pane observation the transcript is read through.
   * `signal` is discovery-scoped; it is aborted once this pane's snapshot has been taken.
   */
  observe?: (agent: AgentInfo, signal: AbortSignal) => PaneObservation;
  /** Optional abort signal for canceling an in-flight discovery request. */
  signal?: AbortSignal;
}

/**
 * Build the Import-picker session list for one harness: filter `agent.list` by
 * resolver routing (and `cwd` when supplied), and read each summary's
 * `title`/`updatedAt` through the adapter's transcript reader when the ref is
 * readable. A ref the adapter cannot resolve gets a
 * "History unavailable" description and the observed timestamp.
 */
export async function discoverSessions(
  adapter: HarnessAdapter,
  agents: readonly AgentInfo[],
  input: Extract<ProviderInput, { type: "sessions" }>,
  options: DiscoveryOptions,
): Promise<ProviderSessionSummary[]> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const filtered = agents.filter(
    (agent) =>
      remoteHostOf(agent.terminal_id) === null &&
      remoteHostOf(agent.pane_id) === null &&
      options.resolver.select(agent.agent) === adapter &&
      (!input.cwd || agent.cwd === input.cwd || agent.foreground_cwd === input.cwd),
  );
  const observedAt = new Date().toISOString();
  const limited = filtered.slice(0, input.limit);
  const paneMode = adapter.binding === "pane";

  return Promise.all(
    limited.map(async (agent) => {
      signal?.throwIfAborted();
      const binding = bindingOf(agent, adapter);
      // A pane-mode adapter reads the pane itself, so it gets a discovery-scoped observation
      // whose signal dies with this snapshot; adapters must not persist the locator.
      const paneScope = paneMode ? new AbortController() : null;
      const onAbort = paneScope && signal ? () => paneScope.abort(signal.reason) : null;
      if (onAbort && signal) {
        if (signal.aborted) paneScope!.abort(signal.reason);
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        const locator = await adapter.resolveTranscript(binding.sessionRef, {
          cwd: binding.cwd,
          remote: remoteHostOf(binding.terminalId) !== null,
          ...(paneScope && options.observe ? { pane: options.observe(agent, paneScope.signal) } : {}),
        });
        signal?.throwIfAborted();
        let updatedAt = observedAt;
        let history = "history unavailable";
        let lastPrompt: string | undefined;
        let transcriptTitle: string | undefined;
        if (locator) {
          const reader = adapter.openTranscript(locator);
          try {
            const snapshot = await reader.snapshot(signal);
            signal?.throwIfAborted();
            updatedAt = snapshot.updatedAt ?? observedAt;
            transcriptTitle = snapshot.title;
            lastPrompt = [...snapshot.items].reverse().find((item) => item.type === "user_message")?.text;
            history = "";
          } catch (error) {
            if (signal?.aborted) throw error;
            // History stays unavailable; the summary still identifies the agent.
          } finally {
            reader.close();
          }
        }
        signal?.throwIfAborted();
        // Same naming as the plugin's Mux screen, so the user can match rows across the two.
        // Skip live terminal titles on plain shell panes so preexec commands are not exposed as chat titles.
        const title = chatTitle({ terminalTitle: agent.agent ? terminalTitleOf(agent) : undefined, transcriptTitle,
          agentName: agent.name, harnessLabel: adapter.label, paneId: agent.pane_id });
        const place = [`${agentPlace(`${adapter.label}`, agent.pane_id)}`, agent.agent_status, history].filter(Boolean).join(" · ");
        const prompt = lastPrompt?.replace(/\s+/g, " ").trim();
        return {
          persistence: persistenceOf(binding),
          cwd: binding.cwd || input.cwd || "",
          title,
          description: prompt ? `${place} — “${prompt.length > 100 ? `${prompt.slice(0, 99)}…` : prompt}”` : place,
          updatedAt,
        };
      } finally {
        if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        paneScope?.abort();
      }
    }),
  );
}
