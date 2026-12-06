import type { PluginClientContext, PluginButtonRegistration } from "@getpaseo/plugin/client";
import { herdrChatReconnectRpc, herdrQuotaRefreshAgyRpc } from "../shared/rpc.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { OVERVIEW_SCREEN_ID } from "./helpers.js";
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

/** Keep a way home in every Herdr chat, including chats restored after reconnect. */
export function registerHerdrHome(client: PluginClientContext): () => void {
  const lifetime = new AbortController();
  let generation = 0;
  let touched = new Set<string>();
  const pills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  const reconnectPills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  const modelPills = new Map<string, { workspaceId: string; label: string; button: PluginButtonRegistration }>();
  const quotaPills = new Map<string, { workspaceId: string; button: PluginButtonRegistration }>();
  let quotaRefreshing = false;
  const removeReconnect = (agentId: string) => {
    reconnectPills.get(agentId)?.button.remove();
    reconnectPills.delete(agentId);
  };
  const removeModel = (agentId: string) => {
    modelPills.get(agentId)?.button.remove();
    modelPills.delete(agentId);
  };
  const removeQuota = (agentId: string) => {
    quotaPills.get(agentId)?.button.remove();
    quotaPills.delete(agentId);
  };
  const remove = (agentId: string) => {
    pills.get(agentId)?.button.remove();
    pills.delete(agentId);
    removeReconnect(agentId);
    removeModel(agentId);
    removeQuota(agentId);
  };
  const clear = () => {
    for (const agentId of pills.keys()) remove(agentId);
    for (const agentId of reconnectPills.keys()) removeReconnect(agentId);
    for (const agentId of modelPills.keys()) removeModel(agentId);
    for (const agentId of quotaPills.keys()) removeQuota(agentId);
  };
  const triggerQuotaRefresh = async (): Promise<void> => {
    if (lifetime.signal.aborted || quotaRefreshing) return;
    if (typeof client.rpc !== "function") {
      throw new Error("Quota refresh RPC is unavailable on this client.");
    }
    quotaRefreshing = true;
    try {
      await client.rpc(herdrQuotaRefreshAgyRpc, {});
    } finally {
      quotaRefreshing = false;
    }
  };
  const triggerReconnect = (agentId?: string, force = false) => {
    if (lifetime.signal.aborted) return;
    if (typeof client.rpc === "function") {
      void client.rpc(herdrChatReconnectRpc, agentId ? { agentId, ...(force ? { force: true } : {}) } : (force ? { force: true } : {})).catch(() => undefined);
      return;
    }
    if (agentId && typeof client.paseo.agents?.ref === "function") {
      const ref = client.paseo.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> };
      if (typeof ref?.reload === "function") void ref.reload().catch(() => undefined);
    }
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
    if (!agent.provider.startsWith("herdr-") || !agent.workspaceId || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    if (pills.get(agent.id)?.workspaceId !== agent.workspaceId) {
      pills.get(agent.id)?.button.remove();
      pills.set(agent.id, {
        workspaceId: agent.workspaceId,
        button: client.addComposerPill({
          id: "herdr-home",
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
    if (agent.provider === "herdr-agy") {
      if (quotaPills.get(agent.id)?.workspaceId !== agent.workspaceId) {
        removeQuota(agent.id);
        quotaPills.set(agent.id, {
          workspaceId: agent.workspaceId,
          button: client.addComposerPill({
            id: "herdr-quota",
            workspaceId: agent.workspaceId,
            agentId: agent.id,
            button: {
              title: "Refresh Antigravity quota",
              icon: "Gauge",
              label: "Quota",
              behavior: { kind: "action", onPress: triggerQuotaRefresh },
            },
          }),
        });
      }
    } else {
      removeQuota(agent.id);
    }
    const modelLabel = formatRuntimeModelBadge(agent.runtimeInfo);
    if (modelLabel) {
      const existing = modelPills.get(agent.id);
      if (!existing || existing.workspaceId !== agent.workspaceId || existing.label !== modelLabel) {
        removeModel(agent.id);
        modelPills.set(agent.id, {
          workspaceId: agent.workspaceId,
          label: modelLabel,
          button: client.addComposerPill({
            id: "herdr-model",
            workspaceId: agent.workspaceId,
            agentId: agent.id,
            button: {
              title: `Active model: ${modelLabel}`,
              icon: "Cpu",
              label: modelLabel,
              behavior: { kind: "action", onPress: () => client.openScreen({ screenId: OVERVIEW_SCREEN_ID }) },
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
            id: "herdr-reconnect",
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
        clear();
        let hasLiveHerdrChat = false;
        for (const { agent } of entries) {
          register(agent);
          if (agent.provider.startsWith("herdr-") && !agent.archivedAt) hasLiveHerdrChat = true;
        }
        if (hasLiveHerdrChat) triggerReconnect();
        // The observed first page supplies live updates; fetch the remainder for older chats.
        void (async () => {
          let next = pageInfo;
          for (let page = 1; page < 50 && next.hasMore && next.nextCursor; page++) {
            if (lifetime.signal.aborted || generation !== snapshotGeneration) return;
            const result = await client.paseo.agents.list({
              page: { limit: 200, cursor: next.nextCursor }, signal: lifetime.signal,
            });
            if (lifetime.signal.aborted || generation !== snapshotGeneration) return;
            for (const { agent } of result.entries) if (!touched.has(agent.id)) register(agent);
            next = result.pageInfo;
          }
        })().catch(() => {
          if (!lifetime.signal.aborted) console.warn("[Herdr] Could not load older chat home buttons");
        });
      },
      update: (message) => {
        if (message.type !== "agent_update") return;
        touched.add(message.payload.kind === "upsert" ? message.payload.agent.id : message.payload.agentId);
        if (message.payload.kind === "upsert") {
          register(message.payload.agent);
          const updated = message.payload.agent;
          if (!updated.archivedAt && updated.provider.startsWith("herdr-") && needsReconnect(updated)) {
            triggerReconnect(updated.id);
          }
        } else {
          remove(message.payload.agentId);
        }
      },
      error: () => {
        if (!lifetime.signal.aborted) console.warn("[Herdr] Could not update chat home buttons");
      },
    });
  }).catch(() => {
    if (!lifetime.signal.aborted) console.warn("[Herdr] Could not observe chats for home buttons");
  });
  return () => {
    lifetime.abort();
    clear();
  };
}
