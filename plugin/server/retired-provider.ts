import {
  negotiateProviderCapabilities,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPersistence,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { RETIRED_PROVIDER_ID } from "../shared/persisted-names.js";
import { ModelCache } from "./config.js";

const LABEL = "Other terminal agents (retired)";
const TITLE = "This chat is read-only";
const EXPLANATION =
  "Mux no longer chats with this kind of agent. Nothing you send here reaches the pane; open the pane from the Mux screen with Terminal.";
/** Set in the chat's persistence once its notice was sent, so later opens do not add another copy to the timeline. */
const NOTIFIED_KEY = "retiredNotice";
/** Paseo drops the notices of an existing chat's opening, so wait until it follows the live session. */
const NOTICE_DELAY_MS = 2000;
const CAPABILITIES = ["prompt.message", "prompt.image", "session.can_stop_runtime", "session.persistence"];

/**
 * Keeps chats of the removed `mux-generic` provider openable: Paseo refuses to open a chat whose provider is not registered
 * or not available. Paseo stores their rows itself, so this adds one notice and refuses every prompt. It is given no
 * backend, adapter or settings on purpose: it has no way to read or write a terminal.
 */
export function createRetiredProvider(options: { noticeDelayMs?: number } = {}): ProviderRegistration {
  return {
    id: RETIRED_PROVIDER_ID,
    label: LABEL,
    description: "Keeps old chats readable. It cannot start, attach or type into anything.",
    // Always available: an unavailable provider would make its chats unopenable.
    status: async () => ({ available: true }),
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      const capabilities = negotiateProviderCapabilities(request.capabilities, CAPABILITIES);
      const listeners = new Set<(event: ProviderEvent) => void>();
      const notices = new Map<string, NodeJS.Timeout>();
      const emit = (event: ProviderEvent) => { for (const listener of [...listeners]) listener(event); };

      const cancelNotice = (sessionId: string) => {
        clearTimeout(notices.get(sessionId));
        notices.delete(sessionId);
      };
      const scheduleNotice = (sessionId: string, persistence: ProviderPersistence) => {
        const data = persistence.data;
        if (data === null || typeof data !== "object" || Array.isArray(data) || data[NOTIFIED_KEY] === true) return;
        cancelNotice(sessionId);
        const timer = setTimeout(() => {
          notices.delete(sessionId);
          emit({ type: "session.notice", sessionId, notice: { id: "retired-provider", severity: "warning", title: TITLE, description: EXPLANATION } });
          emit({ type: "session.persistence", sessionId, persistence: { ...persistence, data: { ...data, [NOTIFIED_KEY]: true } } });
        }, options.noticeDelayMs ?? NOTICE_DELAY_MS);
        timer.unref();
        notices.set(sessionId, timer);
      };

      const handle = (input: ProviderInput): void => {
        switch (input.type) {
          case "request.cancel":
            return;
          case "catalog":
            emit({ type: "catalog", requestId: input.requestId, catalog: new ModelCache({ canLaunch: false }).catalog() });
            return;
          case "session.open": {
            const { requestId, sessionId, persistence, config } = input;
            // Paseo's draft composer probes a provider's controls without an agent id; a real new chat has one.
            if (!persistence && config.env?.PASEO_AGENT_ID) {
              emit({ type: "request.failed", requestId, error: { message: "Mux no longer chats with this kind of agent. Open its pane from the Mux screen with Terminal." } });
              return;
            }
            emit({ type: "session.opened", requestId, sessionId, restoration: "core", capabilities, cwd: config.cwd,
              ...(persistence ? { persistence } : {}), ...(config.title ? { title: config.title } : {}) });
            emit({ type: "session.ready", requestId, sessionId });
            if (persistence) scheduleNotice(sessionId, persistence);
            return;
          }
          case "session.prompt":
            emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
              result: { type: "failed", error: { message: `${TITLE}. ${EXPLANATION}`, code: "not_written" } } });
            return;
          case "session.can_stop_runtime":
            emit({ type: "session.can_stop_runtime", requestId: input.requestId, sessionId: input.sessionId, canStop: true });
            return;
          case "session.interrupt":
            // No turn can be running, so there is nothing to stop.
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          case "session.close":
            cancelNotice(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          default:
            if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message: TITLE } });
        }
      };
      return {
        version: 1,
        capabilities,
        async send(input) { queueMicrotask(() => handle(input)); },
        onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async close() {
          for (const sessionId of [...notices.keys()]) cancelNotice(sessionId);
          listeners.clear();
        },
      };
    },
  };
}
