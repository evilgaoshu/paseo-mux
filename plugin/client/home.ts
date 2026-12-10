import type { PluginClientContext, PluginButtonBehavior, PluginButtonRegistration } from "@getpaseo/plugin/client";
import { muxChatReconnectRpc } from "../shared/rpc.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { errorMessage, OVERVIEW_SCREEN_ID } from "./helpers.js";
import { createCatalogFollower } from "./catalog.js";

function formatRuntimeModelBadge(runtimeInfo: { model?: string | null; thinkingOptionId?: string | null } | null | undefined): string | null {
  const rawModel = runtimeInfo?.model?.trim();
  if (!rawModel || rawModel === NATIVE_DEFAULT_MODEL) return null;
  const slash = rawModel.lastIndexOf("/");
  const shortModel = slash >= 0 ? rawModel.slice(slash + 1) : rawModel;
  if (!shortModel) return null;
  const thinking = runtimeInfo?.thinkingOptionId?.trim();
  if (!thinking || thinking === "off") return shortModel;
  // Avoid duplicating a thinking suffix already embedded in the model id (e.g. `gemini-4-neon-high`).
  if (shortModel.toLowerCase().endsWith(`-${thinking.toLowerCase()}`)) return shortModel;
  return `${shortModel} · ${thinking}`;
}

const doNothing = () => {};

/** Observing the chat list retries until dispose, backing off 1s, 2s, 4s, ... up to this cap. */
const OBSERVE_RETRY_BASE_MS = 1_000;
export const OBSERVE_RETRY_MAX_MS = 30_000;
const OLDER_PAGE_LIMIT = 50;

/**
 * The model pill is read-only: tapping it shows the full model id and thinking level instead of navigating away (the
 * Mux pill next to it already opens the home screen). The model itself is changed through Paseo's own model picker.
 */
function modelDetailsMenu(runtimeInfo: { model?: string | null; thinkingOptionId?: string | null } | null | undefined): PluginButtonBehavior {
  const model = runtimeInfo?.model?.trim() ?? "";
  const thinking = runtimeInfo?.thinkingOptionId?.trim();
  return {
    kind: "menu",
    items: [
      { kind: "item", id: "model", title: `Model: ${model}`, icon: "Cpu", disabled: true, behavior: { kind: "action", onPress: doNothing } },
      ...(thinking
        ? [{ kind: "item" as const, id: "thinking", title: `Thinking: ${thinking}`, icon: "Brain", disabled: true, behavior: { kind: "action" as const, onPress: doNothing } }]
        : []),
    ],
  };
}

/** Keep a way home in every backend chat, including chats restored after reconnect. */
export function registerMuxHome(client: PluginClientContext): () => void {
  const lifetime = new AbortController();
  let generation = 0;
  let touched = new Set<string>();
  const pills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  const reconnectPills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  const modelPills = new Map<string, { workspaceId: string; detail: string; button: PluginButtonRegistration }>();
  const removeReconnect = (agentId: string) => {
    reconnectPills.get(agentId)?.button.remove();
    reconnectPills.delete(agentId);
  };
  const removeModel = (agentId: string) => {
    modelPills.get(agentId)?.button.remove();
    modelPills.delete(agentId);
  };
  const remove = (agentId: string) => {
    pills.get(agentId)?.button.remove();
    pills.delete(agentId);
    removeReconnect(agentId);
    removeModel(agentId);
  };
  const clear = () => {
    for (const agentId of pills.keys()) remove(agentId);
    for (const agentId of reconnectPills.keys()) removeReconnect(agentId);
    for (const agentId of modelPills.keys()) removeModel(agentId);
  };
  const heldIds = () => new Set<string>([...pills.keys(), ...reconnectPills.keys(), ...modelPills.keys()]);
  const pruneMissing = (present: ReadonlySet<string>) => {
    for (const agentId of heldIds()) {
      if (!present.has(agentId) && !touched.has(agentId)) remove(agentId);
    }
  };
  /** Whether every chat we hold a pill for has fresh data: seen in this snapshot or updated since. */
  const accountedFor = (present: ReadonlySet<string>) => {
    for (const agentId of heldIds()) {
      if (!present.has(agentId) && !touched.has(agentId)) return false;
    }
    return true;
  };
  const triggerReconnect = (agentId?: string, force = false) => {
    if (lifetime.signal.aborted) return;
    const pill = force && agentId ? reconnectPills.get(agentId)?.button : undefined;
    pill?.update({ label: "Reconnecting…", title: "Reconnecting Mux chat…", disabled: true });
    let pending: Promise<unknown> | null = null;
    try {
      if (typeof client.rpc === "function") {
        pending = client.rpc(muxChatReconnectRpc, agentId ? { agentId, ...(force ? { force: true } : {}) } : (force ? { force: true } : {}));
      } else if (agentId && typeof client.paseo.agents?.ref === "function") {
        const ref = client.paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
        if (typeof ref?.reload === "function") pending = ref.reload();
      }
    } catch (error) {
      pending = Promise.reject(error);
    }
    const reportFailure = (reason: string) => {
      console.warn(`[mux] Reconnect failed${agentId ? ` for ${agentId}` : ""}: ${reason}`);
      if (pill && agentId && reconnectPills.get(agentId)?.button === pill) {
        pill.update({
          label: "Reconnect failed",
          title: `Reconnect failed: ${reason}. Tap to retry.`,
          disabled: false,
        });
      }
    };
    if (!pending) {
      if (pill) reportFailure("reconnect is unavailable");
      return;
    }
    void Promise.resolve(pending).then(
      (result) => {
        if (lifetime.signal.aborted || !pill) return;
        const payload = result && typeof result === "object"
          ? (result as { reconnected?: unknown; skipped?: unknown })
          : null;
        const reconnected = Boolean(agentId && Array.isArray(payload?.reconnected) && payload.reconnected.includes(agentId));
        const skipped = Boolean(agentId && Array.isArray(payload?.skipped) && payload.skipped.includes(agentId));
        if (skipped && !reconnected) {
          reportFailure("backend or pane is unavailable");
          return;
        }
        if (agentId && reconnectPills.get(agentId)?.button === pill) {
          pill.update({ label: "Reconnect", title: "Reconnect Mux chat", disabled: false });
        }
      },
      (error) => {
        if (lifetime.signal.aborted) return;
        reportFailure(errorMessage(error));
      },
    );
  };
  const needsReconnect = (agent: { status?: string | null; lastError?: string | null }): boolean =>
    agent.status === "error" || (agent.status === "closed" && Boolean(agent.lastError));
  const followCatalog = createCatalogFollower(client.paseo);
  const register = (agent: {
    id: string;
    provider: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    status?: string | null;
    lastError?: string | null;
    runtimeInfo?: { model?: string | null; thinkingOptionId?: string | null } | null;
  }) => {
    if (lifetime.signal.aborted) return;
    if (!agent.archivedAt) void followCatalog(agent);
    if (!agent.provider.startsWith("mux-") || !agent.workspaceId || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspaceId !== agent.workspaceId) {
      pills.get(agent.id)?.button.remove();
      pills.set(agent.id, {
        workspaceId: agent.workspaceId,
        button: client.addComposerPill({
          id: "mux-home",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          button: {
            title: "Open Mux home",
            icon: "House",
            label: "Mux",
            behavior: { kind: "action", onPress: () => client.openScreen({ screenId: OVERVIEW_SCREEN_ID }) },
          },
        }),
      });
    }
    const modelLabel = formatRuntimeModelBadge(agent.runtimeInfo);
    if (modelLabel) {
      // The menu shows the full id and thinking level, which can change while the compact label stays the same.
      const detail = JSON.stringify([agent.runtimeInfo?.model?.trim(), agent.runtimeInfo?.thinkingOptionId?.trim() ?? null]);
      const existing = modelPills.get(agent.id);
      if (!existing || existing.workspaceId !== agent.workspaceId || existing.detail !== detail) {
        removeModel(agent.id);
        modelPills.set(agent.id, {
          workspaceId: agent.workspaceId,
          detail,
          button: client.addComposerPill({
            id: "mux-model",
            workspaceId: agent.workspaceId,
            agentId: agent.id,
            button: {
              title: `Active model: ${modelLabel}`,
              icon: "Cpu",
              label: modelLabel,
              behavior: modelDetailsMenu(agent.runtimeInfo),
            },
          }),
        });
      }
    } else {
      removeModel(agent.id);
    }
    if (needsReconnect(agent)) {
      if (reconnectPills.get(agent.id)?.workspaceId !== agent.workspaceId) {
        removeReconnect(agent.id);
        reconnectPills.set(agent.id, {
          workspaceId: agent.workspaceId,
          button: client.addComposerPill({
            id: "mux-reconnect",
            workspaceId: agent.workspaceId,
            agentId: agent.id,
            button: {
              title: "Reconnect Mux chat",
              icon: "RefreshCw",
              label: "Reconnect",
              behavior: { kind: "action", onPress: () => triggerReconnect(agent.id, true) },
            },
          }),
        });
      }
    } else {
      removeReconnect(agent.id);
    }
  };
  /**
   * Whether a scan of the older pages has finished in this lifetime. Until one has, every snapshot pages the whole
   * directory. After it, a resync snapshot (reconnect) only pages until each pill already held is accounted for:
   * `agents.list` has no provider filter, so this is what keeps the reconnect re-fetch narrow.
   */
  let fullScanDone = false;
  // One observation at a time: an attempt in flight, a live subscription or a scheduled retry blocks another.
  let observing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  lifetime.signal.addEventListener("abort", () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  }, { once: true });
  const scheduleRetry = (warning: string) => {
    observing = false;
    if (lifetime.signal.aborted || retryTimer) return;
    // Warn once per failure streak; the next delivered snapshot reports the recovery.
    if (failures === 0) console.warn(`${warning}; retrying`);
    failures++;
    const delay = Math.min(OBSERVE_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 15), OBSERVE_RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      observe();
    }, delay);
  };
  const observe = () => {
    if (lifetime.signal.aborted || observing || retryTimer) return;
    observing = true;
    let failed = false;
    const fail = (warning: string) => {
      if (failed) return;
      failed = true;
      scheduleRetry(warning);
    };
    void client.paseo.agents.list({ page: { limit: 200 }, subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
      if (lifetime.signal.aborted) return;
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          // A delivered snapshot is a healthy observation: a later failure starts again from the shortest delay.
          if (failures > 0) console.info("[mux] Observing chats for home buttons again");
          failures = 0;
          const snapshotGeneration = ++generation;
          touched = new Set();
          const seen = new Set<string>();
          let hasLiveMuxChat = false;
          for (const { agent } of entries) {
            seen.add(agent.id);
            register(agent);
            if (agent.provider.startsWith("mux-") && !agent.archivedAt) hasLiveMuxChat = true;
          }
          if (hasLiveMuxChat) triggerReconnect();
          if (!pageInfo.hasMore || !pageInfo.nextCursor) {
            pruneMissing(seen);
            fullScanDone = true;
            return;
          }
          // A resync whose first page already covers every pill held has nothing older to refresh or prune.
          const resync = fullScanDone;
          if (resync && accountedFor(seen)) return;
          // The observed first page supplies live updates; fetch the remainder for older chats before pruning.
          void (async () => {
            let next = pageInfo;
            for (let page = 1; page < OLDER_PAGE_LIMIT && next.hasMore && next.nextCursor; page++) {
              if (lifetime.signal.aborted || generation !== snapshotGeneration) return;
              const result = await client.paseo.agents.list({
                page: { limit: 200, cursor: next.nextCursor }, signal: lifetime.signal,
              });
              if (lifetime.signal.aborted || generation !== snapshotGeneration) return;
              for (const { agent } of result.entries) {
                seen.add(agent.id);
                if (!touched.has(agent.id)) register(agent);
              }
              next = result.pageInfo;
              // Every held pill now has fresh data, so pruning would remove nothing: stop paging.
              if (resync && accountedFor(seen)) return;
            }
            if (lifetime.signal.aborted || generation !== snapshotGeneration) return;
            fullScanDone = true;
            if (!next.hasMore) pruneMissing(seen);
          })().catch(() => {
            if (!lifetime.signal.aborted) console.warn("[mux] Could not load older chat home buttons");
          });
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          touched.add(message.payload.kind === "upsert" ? message.payload.agent.id : message.payload.agentId);
          if (message.payload.kind === "upsert") {
            register(message.payload.agent);
            const updated = message.payload.agent;
            if (!updated.archivedAt && updated.provider.startsWith("mux-") && needsReconnect(updated)) {
              triggerReconnect(updated.id);
            }
          } else {
            remove(message.payload.agentId);
          }
        },
        error: () => {
          if (lifetime.signal.aborted) return;
          // A failed resync already released the subscription; release it anyway in case a host keeps it, then observe again.
          void Promise.resolve((subscription as { release?: () => Promise<void> }).release?.()).catch(() => {});
          fail("[mux] Could not update chat home buttons");
        },
      });
    }).catch(() => {
      if (lifetime.signal.aborted) return;
      fail("[mux] Could not observe chats for home buttons");
    });
  };
  observe();
  return () => {
    lifetime.abort();
    clear();
  };
}
