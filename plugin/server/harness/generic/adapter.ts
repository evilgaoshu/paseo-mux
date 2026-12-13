import { createHash } from "node:crypto";
import type { HarnessAdapter, PromptDelivery, TranscriptLocator, TranscriptReader } from "../types.js";
import type { PaneProcessInfo } from "../../backend/protocol.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { looksLikeShell, programName } from "../../shell.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { findForegroundLeader } from "../kit/process-match.js";
import { GENERIC_AGENT_PROBES } from "./probes.js";
import { openScreenReader, recordSubmittedPrompt } from "./screen.js";

/**
 * Generic adapter: any backend-detected agent kind that has no dedicated adapter, bound by pane (no native session ref).
 * Timeline = the pane's screen (see screen.ts); turns end on the backend's status counters (`turnEvidence: "status"`);
 * prompts go through the backend's `agent.prompt`, which refuses an unknown agent, a blocked agent or a pane whose
 * foreground process is not the agent before writing anything. No launch, restart, model, fork or approval support.
 * Approvals stay in the terminal: the backend `blocked` raises the core's "needs approval in the terminal" notice.
 */
/** Programs that are never agents but must not be typed into either: a multiplexer forwards text to whatever runs inside it, `login` reads a user name and password. */
const NOT_AGENTS: Record<string, true> = Object.fromEntries(["login", "tmux", "screen", "zellij"].map((name) => [name, true]));

/** A shell, multiplexer or `login` in the foreground is not an agent and is never typed into. */
const isNotAgent = (process: { name: string; argv0?: string | null }): boolean =>
  looksLikeShell(process) || [process.name, process.argv0].some((value) => Object.hasOwn(NOT_AGENTS, programName(value)));

const GENERIC_CATALOG_CACHE_KEY = createHash("sha256").update("generic/1").digest("hex");

export const genericAdapter: HarnessAdapter = {
  id: "generic",
  label: "Generic",
  experimental: true,
  icon: "assets/generic-mux.svg",
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  nativeKinds: "any",
  processProbes: GENERIC_AGENT_PROBES,
  muxIntegration: null,
  binding: "pane",
  turnEvidence: "status",
  getCatalogCacheKey: () => GENERIC_CATALOG_CACHE_KEY,
  // No `launch`, `resumeArgs`, `readConfig`, `configure`, approvals or forks: import/bind only.
  /** Pane-bound: the locator needs the live pane. Without one the pane can't be read and the chat opens read-only. */
  resolveTranscript: async (_ref, ctx) => ctx.pane
    ? { path: `mux-pane:${ctx.pane.terminalId}`, nativeSessionKey: ctx.pane.terminalId, pane: ctx.pane }
    : null,
  nativeSessionKey: (ref) => ref.value,
  openTranscript: (locator: TranscriptLocator): TranscriptReader => {
    if (!locator.pane) throw new Error("The generic adapter reads a pane; the locator carries none.");
    return openScreenReader(locator.pane);
  },
  /**
   * Identity is pid + process start time. A `ps` failure throws and means "cannot validate": the core rejects the
   * prompt (or disconnects), it never reads the failure as "the process was replaced".
   */
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  submitPrompt: async (target, text, { signal, request, clientMessageId }): Promise<PromptDelivery> => {
    // Only the agent kind seen at validation counts: a reply naming another kind is not this pane's agent.
    const expectation = { terminalId: target.terminalId, sessionRef: null, accepts: (kind: string | null | undefined) => (kind ?? null) === (target.agentKind ?? null) };
    let delivery: PromptDelivery;
    try {
      delivery = classifyPromptDelivery(
        await request(
          "agent.prompt",
          {
            target: target.paneId,
            text,
            ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
          },
          { signal },
        ),
        undefined,
        expectation,
      );
    } catch (error) {
      // A timeout or any error not proven to precede the write is `uncertain` and is never resent.
      delivery = classifyPromptDelivery(undefined, error, expectation);
    }
    if (delivery.type === "accepted") recordSubmittedPrompt(request, target.terminalId, text, new Date(), clientMessageId);
    return delivery;
  },
  interruptKeys: ["esc"],
  // Esc interrupts the agents The terminal backend detects; with no detected kind nothing says what Esc would do, so no key is sent.
  interruptKeysFor: (kind) => kind ? ["esc"] : [],
  promptWhileWorking: "reject",
  isOccupant: (proc: PaneProcessInfo): boolean => {
    const leader = findForegroundLeader(proc);
    return !!leader && !isNotAgent(leader);
  },
  blockedHint: "The agent needs approval in the terminal — run: <attach command>",
};
