import type { getPaseoClient, PluginHostSummary } from "@getpaseo/plugin/client";
import { describe, expect, it } from "vitest";
import {
  configuredRemoteHostAlias,
  filterAliasTargetHosts,
  formatRemoteHostOptionLabel,
  localTerminalIdOnRemote,
  normalizeRemoteHostAliases,
  pickRemoteBoundChat,
  remoteBoundIndex,
  remoteHostOf,
  resolveRemoteHost,
  validateRemoteHostAlias,
  type RemoteAgentListEntry,
  type RemoteHostSummary,
} from "../client/helpers.js";
import { primaryRowAction, rowActions, type RemoteHostTargetState } from "../client/helpers-row-actions.js";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { MUX_PERSISTENCE_VERSION, summarizeRemoteMuxProviders, matchRemoteHost, remoteMuxProviders } from "../shared/remote.js";
import { muxSettings } from "../shared/settings.js";
import { PERSISTENCE_VERSION } from "../server/binding.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";
import { boundChats } from "./remote-fixtures.js";

function makePane(overrides: Partial<OverviewAgent> = {}): OverviewAgent {
  const terminalId = overrides.terminalId ?? "hc:homelab/t3";
  return overviewAgentSchema.parse({
    backend: "herdr-core",
    terminalId,
    paneId: overrides.paneId ?? terminalId,
    name: null,
    title: "Remote agent",
    kind: "agy",
    harness: "Antigravity",
    provider: "mux-agy",
    status: "idle",
    cwd: "/home/yue/repo/quipu",
    paseoAgentId: null,
    attachCommand: "herdr-core attach homelab/t3",
    attach: { command: "/usr/local/bin/herdr-core", args: ["attach", "homelab/t3"] },
    inputReady: null,
    canRestart: false,
    paneNumber: 1,
    ...overrides,
  });
}

function muxMeta(terminalId: string, extra: Record<string, unknown> = {}) {
  return {
    [MUX_METADATA_KEY]: {
      version: MUX_METADATA_VERSION,
      backend: "herdr-core",
      terminalId,
      paneId: terminalId,
      workspaceId: "hc:ws:quipu",
      harness: "agy",
      outcome: "active",
      sessionRef: { kind: "id", value: `sess-${terminalId}` },
      ...extra,
    },
  };
}

describe("localTerminalIdOnRemote", () => {
  it("restores remote herdr-core terminalId and paneId (hc:<machine>/<addr> -> hc:<addr>)", () => {
    expect(localTerminalIdOnRemote("hc:homelab/t3")).toBe("hc:t3");
    expect(localTerminalIdOnRemote("hc:homelab/t14")).toBe("hc:t14");
    expect(localTerminalIdOnRemote("hc:sgcc/t6")).toBe("hc:t6");
    expect(localTerminalIdOnRemote("hc:pi-4_box.lan/pane-02.a_1")).toBe("hc:pane-02.a_1");
  });

  it("restores remote Rex block terminalId and paneId (rex:<host>/block:<uuid> -> rex:block:<uuid>)", () => {
    expect(localTerminalIdOnRemote("rex:homelab/block:b-1")).toBe("rex:block:b-1");
    expect(localTerminalIdOnRemote("rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000")).toBe(
      "rex:block:550e8400-e29b-41d4-a716-446655440000",
    );
    expect(localTerminalIdOnRemote("rex:fixture-host-1.example/block:fixture-b1")).toBe("rex:block:fixture-b1");
    expect(localTerminalIdOnRemote("rex:user@host:2222/block:b_1.2")).toBe("rex:block:b_1.2");
  });

  it("returns null for local herdr-core/Rex, workspace/tab/session/window ids, tmux, and malformed ids", () => {
    // Local herdr-core and workspace/tab namespaces
    expect(localTerminalIdOnRemote("hc:t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:ws:quipu")).toBeNull();
    expect(localTerminalIdOnRemote("hc:ws:quipu/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/ws:quipu")).toBeNull();
    expect(localTerminalIdOnRemote("hc:tab:quipu:main")).toBeNull();
    expect(localTerminalIdOnRemote("hc:tab:quipu:main/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/tab:quipu:main")).toBeNull();

    // remoteHostOf extracts <machine> from remote workspace/tab IDs and returns null for local or malformed ws:/tab: IDs
    expect(remoteHostOf("hc:homelab/ws:default")).toBe("homelab");
    expect(remoteHostOf("hc:homelab/tab:default:main")).toBe("homelab");
    expect(remoteHostOf("hc:ws/ws:default")).toBe("ws");
    expect(remoteHostOf("hc:ws:default")).toBeNull();
    expect(remoteHostOf("hc:tab:default:main")).toBeNull();
    expect(remoteHostOf("hc:ws:quipu/t3")).toBeNull();
    expect(remoteHostOf("hc:tab:quipu:main/t3")).toBeNull();

    // Rex local, workspace/session, tab/window, untyped, and malformed ids
    expect(localTerminalIdOnRemote("rex:block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:session:s-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:window:w-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/session:s-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/window:w-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:")).toBeNull();
    expect(localTerminalIdOnRemote("rex:")).toBeNull();
    expect(localTerminalIdOnRemote("rex:/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/")).toBeNull();
    expect(localTerminalIdOnRemote("rex:a/b/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:b/1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:a..b/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:b..1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:-homelab/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:.homelab/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:-b1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:.b1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:home lab/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/block:b-1\n")).toBeNull();
    expect(localTerminalIdOnRemote(`rex:${"a".repeat(129)}/block:b-1`)).toBeNull();
    expect(localTerminalIdOnRemote(`rex:homelab/block:${"b".repeat(129)}`)).toBeNull();

    // tmux
    expect(localTerminalIdOnRemote("tmux:%1")).toBeNull();
    expect(localTerminalIdOnRemote("tmux:homelab/%1")).toBeNull();

    // Malformed / unsafe segments
    expect(localTerminalIdOnRemote("")).toBeNull();
    expect(localTerminalIdOnRemote("homelab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:")).toBeNull();
    expect(localTerminalIdOnRemote("hc:/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/")).toBeNull();
    expect(localTerminalIdOnRemote("hc:a/b/c")).toBeNull();
    expect(localTerminalIdOnRemote("hc:..a/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:a..b/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/t..3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:-homelab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/-t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:.homelab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/.t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:home lab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:homelab/t3\n")).toBeNull();
    expect(localTerminalIdOnRemote(`hc:${"a".repeat(65)}/t3`)).toBeNull();
    expect(localTerminalIdOnRemote(`hc:homelab/${"t".repeat(65)}`)).toBeNull();
  });
});

describe("resolveRemoteHost and matchRemoteHost", () => {
  const hostA: RemoteHostSummary = { serverId: "srv_A", label: "MacBook Pro", status: "online" };
  const hostB: RemoteHostSummary = { serverId: "srv_ft6-PbXAv8H7", label: "homelab", status: "online" };
  const hostC: RemoteHostSummary = { serverId: "srv_sgcc", label: "sgcc", status: "offline" };

  it("matches an online non-self host by exact label or by exact serverId", () => {
    expect(resolveRemoteHost("homelab", [hostA, hostB, hostC], "srv_A")).toEqual({
      status: "matched",
      host: hostB,
    });
    expect(matchRemoteHost("homelab", [hostA, hostB, hostC], "srv_A")).toBe(hostB);

    expect(resolveRemoteHost("srv_ft6-PbXAv8H7", [hostA, hostB, hostC], "srv_A")).toEqual({
      status: "matched",
      host: hostB,
    });
    expect(matchRemoteHost("srv_ft6-PbXAv8H7", [hostA, hostB, hostC], "srv_A")).toBe(hostB);
  });

  it("excludes currentServerId and avoids false ambiguity when self shares a label with a remote host", () => {
    expect(resolveRemoteHost("MacBook Pro", [hostA, hostB], "srv_A")).toEqual({ status: "unmatched" });
    expect(matchRemoteHost("MacBook Pro", [hostA, hostB], "srv_A")).toBeNull();
    expect(matchRemoteHost("srv_A", [hostA, hostB], "srv_A")).toBeNull();

    const selfSameLabel: RemoteHostSummary = { serverId: "srv_self", label: "homelab", status: "online" };
    expect(resolveRemoteHost("homelab", [selfSameLabel, hostB], "srv_self")).toEqual({
      status: "matched",
      host: hostB,
    });
    expect(matchRemoteHost("homelab", [selfSameLabel, hostB], "srv_self")).toBe(hostB);
  });

  it("reports ambiguous when one host's label collides with another host's serverId, in either host order", () => {
    const labelHost: RemoteHostSummary = { serverId: "srv_1", label: "homelab", status: "online" };
    const serverIdHost: RemoteHostSummary = { serverId: "homelab", label: "other", status: "online" };

    // Neither the label match nor the serverId match wins, whichever host is listed first.
    expect(resolveRemoteHost("homelab", [labelHost, serverIdHost], "srv_A")).toEqual({ status: "ambiguous" });
    expect(resolveRemoteHost("homelab", [serverIdHost, labelHost], "srv_A")).toEqual({ status: "ambiguous" });
    expect(matchRemoteHost("homelab", [labelHost, serverIdHost], "srv_A")).toBeNull();
    expect(matchRemoteHost("homelab", [serverIdHost, labelHost], "srv_A")).toBeNull();

    // An offline side of the collision still blocks routing to the online side (no silent fall-through).
    const offlineLabel: RemoteHostSummary = { ...labelHost, status: "offline" };
    const offlineServerId: RemoteHostSummary = { ...serverIdHost, status: "offline" };
    expect(resolveRemoteHost("homelab", [offlineLabel, serverIdHost], "srv_A")).toEqual({ status: "ambiguous" });
    expect(resolveRemoteHost("homelab", [labelHost, offlineServerId], "srv_A")).toEqual({ status: "ambiguous" });
    expect(matchRemoteHost("homelab", [offlineLabel, serverIdHost], "srv_A")).toBeNull();
    expect(matchRemoteHost("homelab", [labelHost, offlineServerId], "srv_A")).toBeNull();
  });

  it("resolves a label/serverId collision when the colliding host is the current host", () => {
    const labelHost: RemoteHostSummary = { serverId: "srv_1", label: "homelab", status: "online" };
    const serverIdHost: RemoteHostSummary = { serverId: "homelab", label: "other", status: "online" };

    // Self is excluded before matching, so its label or serverId never makes a remote match ambiguous.
    expect(resolveRemoteHost("homelab", [labelHost, serverIdHost], "homelab")).toEqual({ status: "matched", host: labelHost });
    expect(resolveRemoteHost("homelab", [labelHost, serverIdHost], "srv_1")).toEqual({ status: "matched", host: serverIdHost });
  });

  it("counts a host whose label equals its own serverId as one exact match, not an ambiguity", () => {
    const sameNameHost: RemoteHostSummary = { serverId: "homelab", label: "homelab", status: "online" };
    expect(resolveRemoteHost("homelab", [hostA, sameNameHost], "srv_A")).toEqual({ status: "matched", host: sameNameHost });
    expect(matchRemoteHost("homelab", [hostA, sameNameHost], "srv_A")).toBe(sameNameHost);

    // ...but it still collides with a different host carrying the same name.
    const otherLabel: RemoteHostSummary = { serverId: "srv_2", label: "homelab", status: "online" };
    expect(resolveRemoteHost("homelab", [sameNameHost, otherLabel], "srv_A")).toEqual({ status: "ambiguous" });
  });

  it("reports ambiguous when >1 non-self hosts match label (even if only one is online) and returns null", () => {
    const dupOnline: RemoteHostSummary = { serverId: "srv_B1", label: "homelab", status: "online" };
    const dupOffline: RemoteHostSummary = { serverId: "srv_B2", label: "homelab", status: "offline" };

    expect(resolveRemoteHost("homelab", [hostA, dupOnline, dupOffline], "srv_A")).toEqual({ status: "ambiguous" });
    expect(matchRemoteHost("homelab", [hostA, dupOnline, dupOffline], "srv_A")).toBeNull();
  });

  it("reports offline for every non-online status (offline, connecting, idle, error)", () => {
    for (const status of ["offline", "connecting", "idle", "error"] as const) {
      const target: RemoteHostSummary = { serverId: "srv_B", label: "homelab", status };
      expect(resolveRemoteHost("homelab", [hostA, target], "srv_A")).toEqual({ status: "offline", host: target });
      expect(matchRemoteHost("homelab", [hostA, target], "srv_A")).toBeNull();
    }
  });

  it("reports unmatched for unknown names, case differences, or empty machine strings", () => {
    expect(resolveRemoteHost("unknown", [hostA, hostB], "srv_A")).toEqual({ status: "unmatched" });
    expect(resolveRemoteHost("Homelab", [hostA, hostB], "srv_A")).toEqual({ status: "unmatched" });
    expect(resolveRemoteHost("", [{ serverId: "srv_empty", label: "", status: "online" }], "srv_A")).toEqual({
      status: "unmatched",
    });
    expect(matchRemoteHost("unknown", [hostA, hostB], "srv_A")).toBeNull();
  });
});

describe("remoteBoundIndex and remoteMuxProviders", () => {
  it("indexes unarchived chats by metadata.mux.terminalId, drops archived ones, and ranks frozen chats after active ones", () => {
    const entries: RemoteAgentListEntry[] = [
      {
        agent: {
          id: "chat-active",
          updatedAt: "2026-12-10T04:00:00Z",
          lastUserMessageAt: null,
          archivedAt: null,
          metadata: muxMeta("hc:t3"),
        },
      },
      {
        // Archived chat with a newer timestamp must NEVER override the unarchived chat or appear on its own.
        agent: {
          id: "chat-archived-newer",
          updatedAt: "2026-12-10T05:00:00Z",
          lastUserMessageAt: "2026-12-10T05:00:00Z",
          archivedAt: "2026-12-10T05:01:00Z",
          metadata: muxMeta("hc:t3"),
        },
      },
      {
        agent: {
          id: "chat-archived-only",
          updatedAt: "2026-12-10T05:00:00Z",
          archivedAt: "2026-12-10T05:02:00Z",
          metadata: muxMeta("hc:t9"),
        },
      },
      {
        // Frozen chat (e.g. companion unavailable) stays indexed, ranked after the active chat even though it is newer.
        agent: {
          id: "chat-frozen",
          updatedAt: "2026-12-10T06:00:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t3", { outcome: "readonly" }),
        },
      },
      {
        // Unrelated non-mux Paseo agent (no metadata.mux) + malformed metadata entries.
        agent: {
          id: "chat-native",
          updatedAt: "2026-12-10T06:00:00Z",
          archivedAt: null,
          metadata: { otherPlugin: { ok: true } },
        },
      },
      {
        agent: {
          id: "chat-future-version",
          updatedAt: "2026-12-10T06:00:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t11", { version: 99 }),
        },
      },
      {
        // Flat snapshot form with minimal metadata.mux.terminalId also works; the harness comes from the provider.
        id: "chat-flat",
        provider: "mux-agy",
        updatedAt: "2026-12-10T04:30:00Z",
        archivedAt: undefined,
        metadata: { mux: { terminalId: "hc:t14" } },
      },
    ];

    const index = remoteBoundIndex(entries);
    expect([...index.entries()].map(([terminalId, chats]) => [terminalId, chats.map((chat) => [chat.agentId, chat.outcome])])).toEqual([
      ["hc:t3", [["chat-active", "active"], ["chat-frozen", "readonly"]]],
      ["hc:t14", [["chat-flat", null]]],
    ]);
  });

  it("matches server primary-chat selection (max(lastUserMessageAt, updatedAt), then agentId localeCompare)", () => {
    const entries: RemoteAgentListEntry[] = [
      {
        agent: {
          id: "chat-older",
          updatedAt: "2026-12-10T04:00:00Z",
          lastUserMessageAt: "2026-12-10T04:05:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t3"),
        },
      },
      {
        // Older updatedAt, newer lastUserMessageAt -> wins via activityTime.
        agent: {
          id: "chat-newer-user-msg",
          updatedAt: "2026-12-10T04:01:00Z",
          lastUserMessageAt: "2026-12-10T04:10:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t3"),
        },
      },
      // Exact timestamp tie on hc:t6 -> "chat-a" beats "chat-b" regardless of insertion order.
      {
        agent: {
          id: "chat-b",
          updatedAt: "2026-12-10T05:00:00Z",
          lastUserMessageAt: null,
          archivedAt: null,
          metadata: muxMeta("hc:t6"),
        },
      },
      {
        agent: {
          id: "chat-a",
          updatedAt: "2026-12-10T05:00:00Z",
          lastUserMessageAt: null,
          archivedAt: null,
          metadata: muxMeta("hc:t6"),
        },
      },
    ];

    const index = remoteBoundIndex(entries);
    expect(index.get("hc:t3")?.map((chat) => chat.agentId)).toEqual(["chat-newer-user-msg", "chat-older"]);
    expect(index.get("hc:t6")?.map((chat) => chat.agentId)).toEqual(["chat-a", "chat-b"]);
  });

  it("deduplicates repeated agent ids across paginated entries so a newer archived/readonly snapshot wins", () => {
    const entries: RemoteAgentListEntry[] = [
      {
        agent: {
          id: "chat-1",
          updatedAt: "2026-12-10T04:00:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t3"),
        },
      },
      {
        agent: {
          id: "chat-1",
          updatedAt: "2026-12-10T04:05:00Z",
          archivedAt: "2026-12-10T04:05:00Z",
          metadata: muxMeta("hc:t3"),
        },
      },
    ];
    expect(remoteBoundIndex(entries).size).toBe(0);
  });

  it("reads the binding from plugin persistence when the remote host never mirrored metadata.mux", () => {
    const persistence = (terminalId: string, harness: string, sessionRef: unknown = null) => ({
      provider: `mux-${harness}`,
      sessionId: "plugin:x",
      metadata: { pluginProviderPersistence: { version: MUX_PERSISTENCE_VERSION, data: { harness, terminalId, sessionRef } } },
    });
    const entries: RemoteAgentListEntry[] = [
      // No metadata at all (host without entity metadata, or the mirror write failed).
      { agent: { id: "chat-persisted", provider: "mux-claude", updatedAt: "2026-12-10T04:00:00Z", metadata: {}, persistence: persistence("hc:t3", "claude", { kind: "id", value: "s1" }) } },
      // Legacy handle: the persistence is JSON in the session id.
      {
        agent: {
          id: "chat-legacy",
          provider: "mux-pi",
          updatedAt: "2026-12-10T04:00:00Z",
          persistence: { sessionId: `plugin:${JSON.stringify({ version: MUX_PERSISTENCE_VERSION, data: { harness: "pi", terminalId: "hc:t4", sessionRef: null } })}` },
        },
      },
      // A persisted harness that disagrees with the provider is foreign: ignored.
      { agent: { id: "chat-foreign", provider: "mux-codex", updatedAt: "2026-12-10T04:00:00Z", persistence: persistence("hc:t5", "claude") } },
      // Persistence is authoritative over a stale metadata mirror (pane moved from hc:t8 to hc:t9).
      { agent: { id: "chat-moved", provider: "mux-agy", updatedAt: "2026-12-10T04:00:00Z", metadata: muxMeta("hc:t8"), persistence: persistence("hc:t9", "agy") } },
    ];
    const index = remoteBoundIndex(entries);
    expect(index.get("hc:t3")).toEqual([
      { agentId: "chat-persisted", harness: "claude", sessionRef: { kind: "id", value: "s1" }, outcome: null, activityMs: Date.parse("2026-12-10T04:00:00Z") },
    ]);
    expect(index.get("hc:t4")?.map((chat) => [chat.agentId, chat.harness])).toEqual([["chat-legacy", "pi"]]);
    expect(index.has("hc:t5")).toBe(false);
    expect(index.has("hc:t8")).toBe(false);
    expect(index.get("hc:t9")?.map((chat) => [chat.agentId, chat.outcome])).toEqual([["chat-moved", null]]);
  });

  it("keeps the shared persistence version in step with the server's", () => {
    expect(MUX_PERSISTENCE_VERSION).toBe(PERSISTENCE_VERSION);
  });

  it("picks only a chat that belongs to the agent now in the pane (harness, session, not a plain shell)", () => {
    const chat = (agentId: string, harness: string, sessionRef: { kind: string; value: string } | null, outcome: "active" | "readonly" | null = "active") =>
      ({ agentId, harness, sessionRef, outcome, activityMs: 0 });
    const chats = [chat("claude-old", "claude", { kind: "id", value: "s-old" }), chat("claude-pane", "claude", null), chat("codex-1", "codex", null)];

    expect(pickRemoteBoundChat(chats, { plain: false, provider: "mux-codex" })?.agentId).toBe("codex-1");
    // Same harness, both sessions known and different: an earlier conversation, skipped.
    expect(pickRemoteBoundChat(chats, { plain: false, provider: "mux-claude", sessionRef: { kind: "id", value: "s-new" } })?.agentId).toBe("claude-pane");
    expect(pickRemoteBoundChat(chats, { plain: false, provider: "mux-claude", sessionRef: { kind: "id", value: "s-old" } })?.agentId).toBe("claude-old");
    // Pane session unknown (older daemon): the best same-harness chat.
    expect(pickRemoteBoundChat(chats, { plain: false, provider: "mux-claude" })?.agentId).toBe("claude-old");
    expect(pickRemoteBoundChat(chats, { plain: false, provider: "mux-pi" })).toBeNull();
    expect(pickRemoteBoundChat(chats, { plain: true, provider: "mux-claude" })).toBeNull();
    expect(pickRemoteBoundChat(chats, { plain: false, provider: null })).toBeNull();
    // A frozen chat is read-only history and is skipped so the row offers a fresh bind (or opens a newer active chat).
    expect(pickRemoteBoundChat([chat("pi-frozen", "pi", { kind: "id", value: "p" }, "readonly")], { plain: false, provider: "mux-pi", sessionRef: { kind: "id", value: "p" } })).toBeNull();
    expect(
      pickRemoteBoundChat(
        [chat("pi-frozen", "pi", { kind: "id", value: "p" }, "readonly"), chat("pi-active", "pi", { kind: "id", value: "p" }, "active")],
        { plain: false, provider: "mux-pi", sessionRef: { kind: "id", value: "p" } },
      )?.agentId,
    ).toBe("pi-active");
  });

  it("extracts usable mux-* providers from providers.listAvailable entries, dropping ones reported unavailable", () => {
    const set = remoteMuxProviders([
      { provider: "claude", available: true },
      { provider: "mux-agy", available: true },
      { provider: "mux-pi", available: false },
      { provider: "mux-claude" },
      { provider: "codex", available: true },
    ]);
    // `available: false` is dropped; an entry that doesn't say is kept.
    expect([...set]).toEqual(["mux-agy", "mux-claude"]);

    // Every mux-* provider unavailable leaves no usable provider (the host can't take a bind).
    expect(remoteMuxProviders([{ provider: "mux-pi", available: false }, { provider: "mux-agy", available: false }]).size).toBe(0);
  });

  it("tells a host without paseo-mux from one whose mux providers are all unavailable, keeping the first reason given", () => {
    // Nothing mux-* listed: paseo-mux isn't installed.
    expect(summarizeRemoteMuxProviders([{ provider: "claude", available: true }])).toEqual({
      available: new Set(),
      listed: false,
      unavailableReason: null,
    });
    expect(summarizeRemoteMuxProviders([])).toEqual({ available: new Set(), listed: false, unavailableReason: null });

    // Listed but all unavailable: installed, no backend. Blank reasons are skipped; the first real one is kept, trimmed.
    expect(
      summarizeRemoteMuxProviders([
        { provider: "mux-agy", available: false, error: null },
        { provider: "mux-claude", available: false, error: "   " },
        { provider: "mux-pi", available: false, error: " No terminal backend is reachable " },
        { provider: "mux-codex", available: false, error: "something else" },
      ]),
    ).toEqual({ available: new Set(), listed: true, unavailableReason: "No terminal backend is reachable" });

    // The retired provider always reports itself available so its old chats open; it never makes a host usable.
    expect(
      summarizeRemoteMuxProviders([
        { provider: "mux-generic", available: true },
        { provider: "mux-claude", available: false, error: "No terminal backend is reachable" },
      ]),
    ).toEqual({ available: new Set(), listed: true, unavailableReason: "No terminal backend is reachable" });

    // Partly available: usable providers are kept (the host is ready); the reason is informational only.
    const partial = summarizeRemoteMuxProviders([
      { provider: "mux-agy", available: true },
      { provider: "mux-pi", available: false, error: "Pi not set up" },
    ]);
    expect([...partial.available]).toEqual(["mux-agy"]);
    expect(partial.listed).toBe(true);
  });
});

describe("rowActions with cross-host herdr-core targets", () => {
  const hostA: RemoteHostSummary = { serverId: "srv_A", label: "MacBook Pro", status: "online" };
  const hostB: RemoteHostSummary = { serverId: "srv_B", label: "homelab", status: "online" };

  it("preserves exact 2-arg backward compatibility (no extra properties when no remote target applies)", () => {
    const localUnbound = makePane({ terminalId: "hc:t1", paneId: "hc:t1", canRestart: true });
    expect(rowActions(localUnbound, { canNavigate: true })).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: true,
      closePane: true,
    });

    const localBound = makePane({ terminalId: "hc:t1", paneId: "hc:t1", paseoAgentId: "local-chat" });
    expect(rowActions(localBound, { canNavigate: true })).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
      closePane: true,
    });

    const remoteNoHosts = makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", canRestart: true });
    expect(rowActions(remoteNoHosts, { canNavigate: true })).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });
  });

  it("leaves local herdr-core, local Rex, and tmux panes unchanged while routing remote Rex panes to matched hosts", () => {
    const remoteTargets = new Map<string, RemoteHostTargetState>([
      ["srv_B", { muxCapable: true, boundAgents: boundChats([["hc:t3", "remote-chat"]], "agy") }],
      ["srv_rex", { muxCapable: true, boundAgents: boundChats([["rex:block:b-1", "rex-chat"]], "agy") }],
    ]);
    const hosts: RemoteHostSummary[] = [
      hostA,
      hostB,
      { serverId: "srv_rex", label: "yue@100.112.26.64", status: "online" },
    ];
    const opts = { canNavigate: true, hosts, currentServerId: "srv_A", remoteTargets };

    const localHc = makePane({ terminalId: "hc:t3", paneId: "hc:t3", canRestart: true });
    expect(rowActions(localHc, opts)).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: true,
      closePane: true,
    });

    const localRex = makePane({
      backend: "rex",
      terminalId: "rex:block:b-1",
      paneId: "rex:block:b-1",
      attach: null,
      canRestart: true,
    });
    expect(rowActions(localRex, opts)).toEqual({
      openAgent: "bind",
      openTerminal: false,
      restart: true,
      closePane: true,
    });

    const tmuxPane = makePane({
      backend: "tmux",
      terminalId: "tmux:%1",
      paneId: "tmux:%1",
      canRestart: true,
    });
    expect(rowActions(tmuxPane, opts)).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: true,
      closePane: true,
    });

    const rexRemoteBound = makePane({
      backend: "rex",
      terminalId: "rex:yue@100.112.26.64/block:b-1",
      paneId: "rex:yue@100.112.26.64/block:b-1",
      attach: null,
      canRestart: true,
    });
    expect(remoteHostOf(rexRemoteBound.terminalId)).toBe("yue@100.112.26.64");
    expect(rowActions(rexRemoteBound, opts)).toEqual({
      openAgent: "open",
      openTerminal: false,
      restart: false,
      closePane: true,
      serverId: "srv_rex",
      remoteAgentId: "rex-chat",
    });

    const rexRemoteUnbound = makePane({
      backend: "rex",
      terminalId: "rex:yue@100.112.26.64/block:b-2",
      paneId: "rex:yue@100.112.26.64/block:b-2",
      attach: null,
      canRestart: true,
    });
    expect(rowActions(rexRemoteUnbound, opts)).toEqual({
      openAgent: "bind",
      openTerminal: false,
      restart: false,
      closePane: true,
      serverId: "srv_rex",
      remoteAgentId: null,
    });

    // Edge cases: workspace/session id, malformed block id, host mismatch, local paneId, and cross-backend mismatch.
    expect(
      rowActions(
        makePane({ backend: "rex", terminalId: "rex:yue@100.112.26.64/session:s-1", paneId: "rex:yue@100.112.26.64/session:s-1", attach: null }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(
      rowActions(
        makePane({ backend: "rex", terminalId: "rex:yue@100.112.26.64/block:..bad", paneId: "rex:yue@100.112.26.64/block:..bad", attach: null }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(
      rowActions(
        makePane({ backend: "rex", terminalId: "rex:yue@100.112.26.64/block:b-1", paneId: "rex:homelab/block:b-1", attach: null }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(
      rowActions(
        makePane({ backend: "rex", terminalId: "rex:yue@100.112.26.64/block:b-1", paneId: "rex:block:b-1", attach: null }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(
      rowActions(
        makePane({ backend: "rex", terminalId: "rex:homelab/block:b-1", paneId: "hc:homelab/t3", attach: null }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(
      rowActions(
        makePane({ backend: "herdr-core", terminalId: "hc:homelab/t3", paneId: "rex:homelab/block:b-1" }),
        opts,
      ),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
  });

  it("offers openAgent: 'open' with target serverId and remoteAgentId when bound on target host", () => {
    const boundAgents = remoteBoundIndex([
      {
        agent: {
          id: "c7b11adc-ab88-4a84-a3ec-921df8038c1c",
          updatedAt: "2026-12-10T05:00:00Z",
          archivedAt: null,
          metadata: muxMeta("hc:t3"),
        },
      },
    ]);
    const actions = rowActions(makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" }), {
      canNavigate: true,
      hosts: [hostA, hostB],
      currentServerId: "srv_A",
      remoteTargets: new Map([["srv_B", { muxCapable: true, boundAgents }]]),
    });

    expect(actions).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
      closePane: true,
      serverId: "srv_B",
      remoteAgentId: "c7b11adc-ab88-4a84-a3ec-921df8038c1c",
    });
    expect(primaryRowAction(actions)).toBe("openAgent");
  });

  it("doesn't open a remote chat left over from another agent or a plain shell in the same pane", () => {
    const opts = (boundAgents: ReturnType<typeof boundChats>) => ({
      canNavigate: true,
      hosts: [hostA, hostB],
      currentServerId: "srv_A",
      remoteTargets: { srv_B: { muxProviders: new Set(["mux-agy", "mux-claude"]), boundAgents } },
    });
    // A Claude chat was bound to hc:t3; the pane now runs agy -> attach a new agy chat instead of opening the Claude one.
    expect(rowActions(makePane(), opts(boundChats([["hc:t3", "claude-chat"]], "claude")))).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: false,
      closePane: true,
      serverId: "srv_B",
      remoteAgentId: null,
    });
    // The pane is a plain shell now: no chat at all.
    expect(
      rowActions(makePane({ plain: true, kind: null, harness: null, provider: null }), opts(boundChats([["hc:t3", "agy-chat"]], "agy"))),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
    // Same harness, but the pane reports a different native session than the chat was bound to -> attach.
    const stale = new Map([["hc:t3", [{ agentId: "agy-old", harness: "agy", sessionRef: { kind: "id", value: "old" }, outcome: "active" as const, activityMs: 0 }]]]);
    expect(rowActions(makePane({ sessionRef: { kind: "id", value: "new" } }), opts(stale)).openAgent).toBe("bind");
    expect(rowActions(makePane({ sessionRef: { kind: "id", value: "old" } }), opts(stale))).toMatchObject({ openAgent: "open", remoteAgentId: "agy-old" });
  });

  it("offers openAgent: 'bind' with target serverId and remoteAgentId: null when unbound on online mux-capable target host", () => {
    const actions = rowActions(makePane({ terminalId: "hc:homelab/t6", paneId: "hc:homelab/t6" }), {
      canNavigate: true,
      hosts: [hostA, hostB],
      currentServerId: "srv_A",
      remoteTargets: {
        srv_B: {
          muxProviders: remoteMuxProviders([{ provider: "mux-agy", available: true }]),
          boundAgents: boundChats([["hc:t3", "other-chat"]], "agy"),
        },
      },
    });

    expect(actions).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: false,
      closePane: true,
      serverId: "srv_B",
      remoteAgentId: null,
    });
    expect(primaryRowAction(actions)).toBe("openAgent");
  });

  it("falls back cleanly when plain, missing provider/cwd, provider absent on target, or local ID restoration fails", () => {
    const baseOpts = {
      canNavigate: true,
      hosts: [hostA, hostB],
      currentServerId: "srv_A",
      remoteTargets: {
        srv_B: {
          muxProviders: new Set(["mux-pi"]),
          boundAgents: boundChats([]),
        },
      },
    };

    // Target has mux-pi, not mux-agy -> cannot bind mux-agy, falls back cleanly
    expect(rowActions(makePane({ provider: "mux-agy" }), baseOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });

    const muxCapableOpts = {
      ...baseOpts,
      remoteTargets: { srv_B: { muxCapable: true, boundAgents: boundChats([]) } },
    };

    // Plain shell pane on online mux-capable remote host
    expect(
      rowActions(makePane({ plain: true, kind: null, harness: null, provider: null }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });

    // Missing provider or cwd
    expect(rowActions(makePane({ provider: null }), muxCapableOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });
    expect(rowActions(makePane({ cwd: null }), muxCapableOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });

    // Malformed / mismatched remote hc IDs fail local ID restoration
    expect(
      rowActions(makePane({ terminalId: "hc:homelab/..bad", paneId: "hc:homelab/..bad" }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });
    expect(
      rowActions(makePane({ terminalId: "hc:homelab/t3", paneId: "hc:sgcc/t3" }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
      closePane: true,
    });

    // Local paseoAgentId present while unbound on target host opens local chat without misrouting to srv_B
    expect(rowActions(makePane({ paseoAgentId: "local-chat-id" }), muxCapableOpts)).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
      closePane: true,
    });
  });

  it("falls back to openAgent: null for offline, ambiguous, unmatched, self-excluded, missing-mux-plugin, or !canNavigate", () => {
    const pane = makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", canRestart: true });
    const muxTargets = new Map<string, RemoteHostTargetState>([
      ["srv_B", { muxCapable: true, boundAgents: boundChats([["hc:t3", "remote-chat"]], "agy") }],
      ["srv_B2", { muxCapable: true, boundAgents: boundChats([["hc:t3", "remote-chat-2"]], "agy") }],
      ["srv_A", { muxCapable: true, boundAgents: boundChats([["hc:t3", "self-chat"]], "agy") }],
    ]);

    // 1. Offline
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, { ...hostB, status: "offline" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });

    // 2. Ambiguous (>1 non-self hosts match "homelab")
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB, { serverId: "srv_B2", label: "homelab", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });

    // 3. Unmatched
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, { serverId: "srv_other", label: "sgcc", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });

    // 4. Self-excluded (via hosts and via pre-resolved remoteTarget)
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [{ serverId: "srv_A", label: "homelab", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
    expect(
      rowActions(pane, {
        canNavigate: true,
        currentServerId: "srv_A",
        remoteTarget: { serverId: "srv_A", muxCapable: true, boundAgents: boundChats([["hc:t3", "self-chat"]], "agy") },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });

    // 5. Missing mux plugin on target host (muxCapable: false, empty muxProviders, or unprobed target)
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: { srv_B: { muxCapable: false, boundAgents: boundChats([["hc:t3", "remote-chat"]], "agy") } },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: { srv_B: { muxProviders: new Set(), boundAgents: boundChats([["hc:t3", "remote-chat"]], "agy") } },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: {},
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true });

    // 6. Navigation unavailable
    expect(
      rowActions(pane, {
        canNavigate: false,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
  });

  it("waits instead of falling back to Open terminal while the remote target host is still loading (#109)", () => {
    const loading = { canNavigate: true, currentServerId: "srv_A", remoteTarget: null, remoteLoading: true };

    // Bindable and plain remote panes: no chat known yet, so the row waits rather than opening the terminal.
    const unbound = rowActions(makePane(), loading);
    expect(unbound).toEqual({ openAgent: null, openTerminal: true, restart: false, closePane: true, remoteLoading: true });
    expect(primaryRowAction(unbound)).toBe("remoteLoading");
    const plain = rowActions(makePane({ plain: true, kind: null, harness: null, provider: null }), loading);
    expect(primaryRowAction(plain)).toBe("remoteLoading");
    // Even without an attach command the row waits: a chat may still turn up once the host loads.
    expect(primaryRowAction(rowActions(makePane({ attach: null }), loading))).toBe("remoteLoading");

    // A pane that already has a chat on this host still opens it.
    expect(rowActions(makePane({ paseoAgentId: "local-chat" }), loading)).toEqual({ openAgent: "open", openTerminal: true, restart: false, closePane: true });

    // Once the host is resolved, its target wins over a stale loading flag.
    const ready = rowActions(makePane(), {
      ...loading,
      remoteTarget: { serverId: "srv_B", muxCapable: true, boundAgents: boundChats([["hc:t3", "remote-chat"]], "agy") },
    });
    expect(ready).toEqual({ openAgent: "open", openTerminal: true, restart: false, closePane: true, serverId: "srv_B", remoteAgentId: "remote-chat" });
    const readyNoPlugin = rowActions(makePane(), { ...loading, remoteTarget: { serverId: "srv_B", muxCapable: false } });
    expect(primaryRowAction(readyNoPlugin)).toBe("openTerminal");

    // IDs that can't map to the target host never get a chat there, so they keep the terminal fallback.
    expect(primaryRowAction(rowActions(makePane({ terminalId: "hc:homelab/..bad", paneId: "hc:homelab/..bad" }), loading))).toBe("openTerminal");
    expect(primaryRowAction(rowActions(makePane({ terminalId: "hc:homelab/t3", paneId: "hc:sgcc/t3" }), loading))).toBe("openTerminal");

    // Remote Rex panes also wait while their target host loads (and reject unmappable session/malformed ids).
    const rex = makePane({ backend: "rex", terminalId: "rex:homelab/block:b-1", paneId: "rex:homelab/block:b-1", attach: null });
    expect(rowActions(rex, loading)).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true, remoteLoading: true });
    expect(primaryRowAction(rowActions(rex, loading))).toBe("remoteLoading");
    const rexSessionId = makePane({ backend: "rex", terminalId: "rex:homelab/session:s-1", paneId: "rex:homelab/session:s-1", attach: null });
    expect(primaryRowAction(rowActions(rexSessionId, loading))).toBeNull();

    // Local and no-navigation rows are unaffected.
    expect(rowActions(makePane({ terminalId: "hc:t3", paneId: "hc:t3" }), loading)).toEqual({ openAgent: "bind", openTerminal: true, restart: false, closePane: true });
    expect(rowActions(makePane({ backend: "rex", terminalId: "rex:block:b-1", paneId: "rex:block:b-1", attach: null }), loading)).toEqual({
      openAgent: "bind",
      openTerminal: false,
      restart: false,
      closePane: true,
    });
    expect(rowActions(makePane(), { ...loading, canNavigate: false })).toEqual({ openAgent: null, openTerminal: false, restart: false, closePane: true });
    expect(primaryRowAction(rowActions(makePane(), { ...loading, canNavigate: false }))).toBeNull();
  });

  it("type-checks directly against @getpaseo/plugin@0.20.0 PluginHostSummary and getPaseoClient types", () => {
    type SdkClient = ReturnType<typeof getPaseoClient>;
    type SdkEntries = Awaited<ReturnType<SdkClient["agents"]["list"]>>["entries"];
    type SdkProviders = Awaited<ReturnType<SdkClient["providers"]["listAvailable"]>>["providers"];

    const acceptHosts = (sdkHosts: readonly PluginHostSummary[]) => matchRemoteHost("homelab", sdkHosts, "srv_A");
    const acceptEntries = (sdkEntries: SdkEntries) => remoteBoundIndex(sdkEntries);
    const acceptProviders = (sdkProviders: SdkProviders) => remoteMuxProviders(sdkProviders);

    expect(typeof acceptHosts).toBe("function");
    expect(typeof acceptEntries).toBe("function");
    expect(typeof acceptProviders).toBe("function");
  });
});

describe("remoteHostAliases matching, validation, and settings persistence (#248)", () => {
  const hostLocal: RemoteHostSummary = { serverId: "srv_local", label: "MacBook Pro", status: "online" };
  const hostBox: RemoteHostSummary = { serverId: "srv_box", label: "My Home Server", status: "online" };
  const hostOther: RemoteHostSummary = { serverId: "srv_other", label: "homelab", status: "online" };
  const hostOffline: RemoteHostSummary = { serverId: "srv_off", label: "Sleeping Box", status: "offline" };

  it("gives user-configured aliases precedence over exact label/serverId matches and resolves ambiguity", () => {
    // Alias overrides exact label match (`hostOther` has label "homelab", alias points to `srv_box`).
    const aliases = { homelab: "srv_box" };
    expect(resolveRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", aliases)).toEqual({
      status: "matched",
      host: hostBox,
    });
    expect(matchRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", aliases)).toBe(hostBox);

    // Alias resolves an otherwise ambiguous duplicate-label collision deterministically by serverId.
    const dup1: RemoteHostSummary = { serverId: "srv_dup_1", label: "homelab", status: "online" };
    const dup2: RemoteHostSummary = { serverId: "srv_dup_2", label: "homelab", status: "online" };
    expect(resolveRemoteHost("homelab", [hostLocal, dup1, dup2], "srv_local")).toEqual({ status: "ambiguous" });
    expect(resolveRemoteHost("homelab", [hostLocal, dup1, dup2], "srv_local", { homelab: "srv_dup_2" })).toEqual({
      status: "matched",
      host: dup2,
    });

    // Alias survives Paseo host label rename because it stores immutable serverId.
    const renamedBox: RemoteHostSummary = { ...hostBox, label: "Renamed Lab Box" };
    expect(resolveRemoteHost("homelab", [hostLocal, renamedBox], "srv_local", aliases)).toEqual({
      status: "matched",
      host: renamedBox,
    });
  });

  it("allows herdr-core and Rex to match the same Paseo host under different machine names while keeping remote IDs untouched", () => {
    const aliases = {
      homelab: "srv_box",
      "yue@100.112.26.64": "srv_box",
    };
    expect(resolveRemoteHost("homelab", [hostLocal, hostBox], "srv_local", aliases)).toEqual({
      status: "matched",
      host: hostBox,
    });
    expect(resolveRemoteHost("yue@100.112.26.64", [hostLocal, hostBox], "srv_local", aliases)).toEqual({
      status: "matched",
      host: hostBox,
    });

    const hcPane = makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3" });
    const rexPane = makePane({
      backend: "rex",
      terminalId: "rex:yue@100.112.26.64/block:b-1",
      paneId: "rex:yue@100.112.26.64/block:b-1",
      attach: null,
    });
    const remoteTargets: Record<string, RemoteHostTargetState> = {
      srv_box: {
        muxCapable: true,
        muxProviders: new Set(["mux-agy"]),
        boundAgents: boundChats([["hc:t3", "remote-hc-chat"]], "agy"),
      },
    };

    expect(
      rowActions(hcPane, {
        canNavigate: true,
        hosts: [hostLocal, hostBox],
        currentServerId: "srv_local",
        remoteHostAliases: aliases,
        remoteTargets,
      }),
    ).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
      closePane: true,
      serverId: "srv_box",
      remoteAgentId: "remote-hc-chat",
    });

    expect(
      rowActions(rexPane, {
        canNavigate: true,
        hosts: [hostLocal, hostBox],
        currentServerId: "srv_local",
        remoteHostAliases: aliases,
        remoteTargets,
      }),
    ).toEqual({
      openAgent: "bind",
      openTerminal: false,
      restart: false,
      closePane: true,
      serverId: "srv_box",
      remoteAgentId: null,
    });

    // Machine names inside remote IDs are untouched.
    expect(remoteHostOf(hcPane.terminalId)).toBe("homelab");
    expect(remoteHostOf(rexPane.terminalId)).toBe("yue@100.112.26.64");
    expect(localTerminalIdOnRemote(hcPane.terminalId)).toBe("hc:t3");
    expect(localTerminalIdOnRemote(rexPane.terminalId)).toBe("rex:block:b-1");
  });

  it("treats an alias pointing to a missing host or to the current host as unmatched without falling back to exact match", () => {
    // Missing host: even though `hostOther` has label === "homelab", must NOT fall back!
    expect(
      resolveRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", { homelab: "srv_deleted" }),
    ).toEqual({ status: "unmatched" });
    expect(
      matchRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", { homelab: "srv_deleted" }),
    ).toBeNull();

    // Alias pointing to currentServerId: rejected as unmatched, must NOT map remote pane onto local host or fall back.
    expect(
      resolveRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", { homelab: "srv_local" }),
    ).toEqual({ status: "unmatched" });
    expect(
      matchRemoteHost("homelab", [hostLocal, hostOther, hostBox], "srv_local", { homelab: "srv_local" }),
    ).toBeNull();
  });

  it("keeps alias lookup strictly case-sensitive, handles offline aliased hosts, and ignores prototype keys", () => {
    const aliases = { homelab: "srv_box", sleepy: "srv_off" };
    // Case mismatch: no fuzzy matching.
    expect(resolveRemoteHost("Homelab", [hostLocal, hostBox], "srv_local", aliases)).toEqual({ status: "unmatched" });
    expect(resolveRemoteHost("HOMELAB", [hostLocal, hostBox], "srv_local", aliases)).toEqual({ status: "unmatched" });

    // Offline aliased host reports offline with the aliased host summary.
    expect(resolveRemoteHost("sleepy", [hostLocal, hostOffline], "srv_local", aliases)).toEqual({
      status: "offline",
      host: hostOffline,
    });
    expect(matchRemoteHost("sleepy", [hostLocal, hostOffline], "srv_local", aliases)).toBeNull();

    // Prototype keys never resolve as aliases.
    expect(configuredRemoteHostAlias("toString", aliases)).toBeNull();
    expect(configuredRemoteHostAlias("constructor", aliases)).toBeNull();
    expect(resolveRemoteHost("toString", [hostLocal, hostBox], "srv_local", aliases)).toEqual({ status: "unmatched" });
  });

  it("validates alias edits, excludes current host from candidate targets, and parses legacy muxSettings cleanly", () => {
    expect(filterAliasTargetHosts([hostLocal, hostBox, hostOffline, hostBox], "srv_local")).toEqual([
      hostBox,
      hostOffline,
    ]);
    expect(validateRemoteHostAlias("homelab", "srv_local", [hostLocal, hostBox], "srv_local")).toEqual({
      ok: false,
      error: "Cannot map a remote machine to the current host.",
    });
    expect(validateRemoteHostAlias("homelab", "srv_missing", [hostLocal, hostBox], "srv_local")).toEqual({
      ok: false,
      error: "Selected Paseo host is not configured.",
    });
    expect(validateRemoteHostAlias("  ", "srv_box", [hostLocal, hostBox], "srv_local").ok).toBe(false);
    expect(validateRemoteHostAlias("  homelab ", " srv_box ", [hostLocal, hostBox], "srv_local")).toEqual({
      ok: true,
      machine: "homelab",
      serverId: "srv_box",
    });

    expect(formatRemoteHostOptionLabel(hostBox, [hostBox, hostOffline])).toBe("My Home Server (srv_box)");
    expect(formatRemoteHostOptionLabel(hostOffline, [hostBox, hostOffline])).toBe("Sleeping Box (srv_off) · offline");

    // Existing persisted settings metadata stays untouched.
    expect(muxSettings.id).toBe("mux-connection");
    expect(muxSettings.scope).toBe("host");
    expect(muxSettings.version).toBe(1);

    // Old persisted data without `remoteHostAliases` reads cleanly with empty default.
    const legacyParsed = muxSettings.schema.parse({
      backendMode: "auto",
      enableClaude: true,
    });
    expect(legacyParsed.remoteHostAliases).toEqual({});

    // Valid alias map normalizes deterministically (sorted keys, trimmed, case preserved, empty/proto keys dropped).
    const parsed = muxSettings.schema.parse({
      remoteHostAliases: {
        "yue@100.112.26.64": " srv_box ",
        Homelab: "srv_upper",
        homelab: "srv_lower",
        emptyVal: "   ",
        "   ": "srv_ignored",
      },
    });
    expect(Object.keys(parsed.remoteHostAliases)).toEqual(["Homelab", "homelab", "yue@100.112.26.64"]);
    expect(parsed.remoteHostAliases).toEqual({
      Homelab: "srv_upper",
      homelab: "srv_lower",
      "yue@100.112.26.64": "srv_box",
    });
    expect(normalizeRemoteHostAliases({ constructor: "srv_x", valid: "srv_ok" })).toEqual({ valid: "srv_ok" });
  });
});
