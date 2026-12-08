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
  const pruneMissing = (present: ReadonlySet<string>) => {
    const existingIds = new Set<string>([
      ...pills.keys(),
      ...reconnectPills.keys(),
      ...modelPills.keys(),
    ]);
    for (const agentId of existingIds) {
      if (!present.has(agentId) && !touched.has(agentId)) remove(agentId);
    }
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
  void client.paseo.agents.list({ page: { limit: 200 }, subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    if (lifetime.signal.aborted) return;
    subscription.subscribe({
      snapshot: ({ entries, pageInfo }) => {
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
          return;
        }
        // The observed first page supplies live updates; fetch the remainder for older chats before pruning.
        void (async () => {
          let next = pageInfo;
          for (let page = 1; page < 50 && next.hasMore && next.nextCursor; page++) {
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
          }
          if (!lifetime.signal.aborted && generation === snapshotGeneration && !next.hasMore) {
            pruneMissing(seen);
          }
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
        if (!lifetime.signal.aborted) console.warn("[mux] Could not update chat home buttons");
      },
    });
  }).catch(() => {
    if (!lifetime.signal.aborted) console.warn("[mux] Could not observe chats for home buttons");
  });
  return () => {
    lifetime.abort();
    clear();
  };
}
