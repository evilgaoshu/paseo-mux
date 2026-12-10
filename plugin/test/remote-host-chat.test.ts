import type { getPaseoClient, PluginHostSummary } from "@getpaseo/plugin/client";
import { describe, expect, it } from "vitest";
import {
  localTerminalIdOnRemote,
  matchRemoteHost,
  primaryRowAction,
  remoteBoundIndex,
  remoteHostOf,
  remoteMuxProviders,
  resolveRemoteHost,
  rowActions,
  type RemoteAgentListEntry,
  type RemoteHostSummary,
  type RemoteHostTargetState,
} from "../client/helpers.js";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { overviewAgentSchema, type OverviewAgent } from "../shared/rpc.js";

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

  it("returns null for local herdr-core, workspace/tab ids, Rex, tmux, and malformed ids", () => {
    // Local herdr-core and workspace/tab namespaces
    expect(localTerminalIdOnRemote("hc:t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:ws:quipu")).toBeNull();
    expect(localTerminalIdOnRemote("hc:ws:quipu/t3")).toBeNull();
    expect(localTerminalIdOnRemote("hc:tab:quipu:main")).toBeNull();
    expect(localTerminalIdOnRemote("hc:tab:quipu:main/t3")).toBeNull();

    // Rex (both remote and local) and tmux
    expect(localTerminalIdOnRemote("rex:yue@100.112.26.64/block:b-1")).toBeNull();
    expect(localTerminalIdOnRemote("rex:homelab/t3")).toBeNull();
    expect(localTerminalIdOnRemote("rex:block:b-1")).toBeNull();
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

  it("matches an online non-self host by exact label first, then exact serverId when 0 non-self hosts match label", () => {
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

  it("never falls through from an offline label match to another host's serverId", () => {
    const offlineLabel: RemoteHostSummary = { serverId: "srv_1", label: "homelab", status: "offline" };
    const onlineServerIdCollision: RemoteHostSummary = { serverId: "homelab", label: "other", status: "online" };

    expect(resolveRemoteHost("homelab", [offlineLabel, onlineServerIdCollision], "srv_A")).toEqual({
      status: "offline",
      host: offlineLabel,
    });
    expect(matchRemoteHost("homelab", [offlineLabel, onlineServerIdCollision], "srv_A")).toBeNull();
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
  it("indexes active unarchived chats by metadata.mux.terminalId and filters out archived and readonly chats", () => {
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
        // Frozen chat (e.g. after /new or in-place restart) has outcome: "readonly" and must be skipped.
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
        // Flat snapshot form with minimal metadata.mux.terminalId also works.
        id: "chat-flat",
        updatedAt: "2026-12-10T04:30:00Z",
        archivedAt: undefined,
        metadata: { mux: { terminalId: "hc:t14" } },
      },
    ];

    const index = remoteBoundIndex(entries);
    expect([...index.entries()]).toEqual([
      ["hc:t3", "chat-active"],
      ["hc:t14", "chat-flat"],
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
    expect(index.get("hc:t3")).toBe("chat-newer-user-msg");
    expect(index.get("hc:t6")).toBe("chat-a");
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

  it("extracts installed mux-* providers from providers.listAvailable entries", () => {
    const set = remoteMuxProviders([
      { provider: "claude", available: true },
      { provider: "mux-agy", available: true },
      { provider: "mux-pi", available: false },
      { provider: "codex", available: true },
    ]);
    expect([...set]).toEqual(["mux-agy", "mux-pi"]);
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
    });

    const localBound = makePane({ terminalId: "hc:t1", paneId: "hc:t1", paseoAgentId: "local-chat" });
    expect(rowActions(localBound, { canNavigate: true })).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
    });

    const remoteNoHosts = makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", canRestart: true });
    expect(rowActions(remoteNoHosts, { canNavigate: true })).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });
  });

  it("leaves local herdr-core, tmux, and Rex remote panes unchanged even when remote hosts are configured", () => {
    const remoteTargets = new Map<string, RemoteHostTargetState>([
      ["srv_B", { muxCapable: true, boundAgents: new Map([["hc:t3", "remote-chat"]]) }],
      ["srv_rex", { muxCapable: true, boundAgents: new Map([["block:b-1", "rex-chat"]]) }],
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
    });

    const rexRemote = makePane({
      backend: "rex",
      terminalId: "rex:yue@100.112.26.64/block:b-1",
      paneId: "rex:yue@100.112.26.64/block:b-1",
      attach: null,
      canRestart: true,
    });
    expect(remoteHostOf(rexRemote.terminalId)).toBe("yue@100.112.26.64");
    expect(rowActions(rexRemote, opts)).toEqual({
      openAgent: null,
      openTerminal: false,
      restart: false,
    });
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
      serverId: "srv_B",
      remoteAgentId: "c7b11adc-ab88-4a84-a3ec-921df8038c1c",
    });
    expect(primaryRowAction(actions)).toBe("openAgent");
  });

  it("offers openAgent: 'bind' with target serverId and remoteAgentId: null when unbound on online mux-capable target host", () => {
    const actions = rowActions(makePane({ terminalId: "hc:homelab/t6", paneId: "hc:homelab/t6" }), {
      canNavigate: true,
      hosts: [hostA, hostB],
      currentServerId: "srv_A",
      remoteTargets: {
        srv_B: {
          muxProviders: remoteMuxProviders([{ provider: "mux-agy", available: true }]),
          boundAgents: new Map([["hc:t3", "other-chat"]]),
        },
      },
    });

    expect(actions).toEqual({
      openAgent: "bind",
      openTerminal: true,
      restart: false,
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
          boundAgents: new Map<string, string>(),
        },
      },
    };

    // Target has mux-pi, not mux-agy -> cannot bind mux-agy, falls back cleanly
    expect(rowActions(makePane({ provider: "mux-agy" }), baseOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });

    const muxCapableOpts = {
      ...baseOpts,
      remoteTargets: { srv_B: { muxCapable: true, boundAgents: new Map<string, string>() } },
    };

    // Plain shell pane on online mux-capable remote host
    expect(
      rowActions(makePane({ plain: true, kind: null, harness: null, provider: "mux-generic" }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });

    // Missing provider or cwd
    expect(rowActions(makePane({ provider: null }), muxCapableOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });
    expect(rowActions(makePane({ cwd: null }), muxCapableOpts)).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });

    // Malformed / mismatched remote hc IDs fail local ID restoration
    expect(
      rowActions(makePane({ terminalId: "hc:homelab/..bad", paneId: "hc:homelab/..bad" }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });
    expect(
      rowActions(makePane({ terminalId: "hc:homelab/t3", paneId: "hc:sgcc/t3" }), muxCapableOpts),
    ).toEqual({
      openAgent: null,
      openTerminal: true,
      restart: false,
    });

    // Local paseoAgentId present while unbound on target host opens local chat without misrouting to srv_B
    expect(rowActions(makePane({ paseoAgentId: "local-chat-id" }), muxCapableOpts)).toEqual({
      openAgent: "open",
      openTerminal: true,
      restart: false,
    });
  });

  it("falls back to openAgent: null for offline, ambiguous, unmatched, self-excluded, missing-mux-plugin, or !canNavigate", () => {
    const pane = makePane({ terminalId: "hc:homelab/t3", paneId: "hc:homelab/t3", canRestart: true });
    const muxTargets = new Map<string, RemoteHostTargetState>([
      ["srv_B", { muxCapable: true, boundAgents: new Map([["hc:t3", "remote-chat"]]) }],
      ["srv_B2", { muxCapable: true, boundAgents: new Map([["hc:t3", "remote-chat-2"]]) }],
      ["srv_A", { muxCapable: true, boundAgents: new Map([["hc:t3", "self-chat"]]) }],
    ]);

    // 1. Offline
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, { ...hostB, status: "offline" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });

    // 2. Ambiguous (>1 non-self hosts match "homelab")
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB, { serverId: "srv_B2", label: "homelab", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });

    // 3. Unmatched
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, { serverId: "srv_other", label: "sgcc", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });

    // 4. Self-excluded (via hosts and via pre-resolved remoteTarget)
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [{ serverId: "srv_A", label: "homelab", status: "online" }],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });
    expect(
      rowActions(pane, {
        canNavigate: true,
        currentServerId: "srv_A",
        remoteTarget: { serverId: "srv_A", muxCapable: true, boundAgents: new Map([["hc:t3", "self-chat"]]) },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });

    // 5. Missing mux plugin on target host (muxCapable: false, empty muxProviders, or unprobed target)
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: { srv_B: { muxCapable: false, boundAgents: new Map([["hc:t3", "remote-chat"]]) } },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: { srv_B: { muxProviders: new Set(), boundAgents: new Map([["hc:t3", "remote-chat"]]) } },
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });
    expect(
      rowActions(pane, {
        canNavigate: true,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: {},
      }),
    ).toEqual({ openAgent: null, openTerminal: true, restart: false });

    // 6. Navigation unavailable
    expect(
      rowActions(pane, {
        canNavigate: false,
        hosts: [hostA, hostB],
        currentServerId: "srv_A",
        remoteTargets: muxTargets,
      }),
    ).toEqual({ openAgent: null, openTerminal: false, restart: false });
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
