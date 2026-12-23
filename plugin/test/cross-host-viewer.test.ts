import { afterEach, describe, expect, it, vi } from "vitest";
import { createCrossHostViewerParticipant } from "../client/cross-host-viewer.js";
import type {
  CrossHostPaneSeenInput,
  CrossHostPaneViewingSubInput,
  CrossHostViewerParticipant,
} from "../client/cross-host-viewer-hub.js";
import {
  CROSS_HOST_VIEWER_RENEW_MS,
  CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS,
  CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS,
} from "../client/cross-host-viewer-subscription.js";
import { notifyViewerHostRecovery, resetViewerSubscriptionState } from "../client/viewer-subscription.js";
import { markTerminalViewed, viewedTerminalIds } from "../client/viewed-agents.js";
import { FinishedUnseenStore } from "../server/finished-unseen.js";
import { createPaneSeenNegativeCache, registerPaneSeenRpc } from "../server/rpc-pane-seen.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { MUX_METADATA_KEY, MUX_METADATA_VERSION } from "../shared/contracts.js";
import { boundTerminalIdOf, localTerminalIdOnRemote, remoteTerminalIdFor } from "../shared/remote.js";
import { muxPaneSeenRpc, type BackendKind } from "../shared/rpc.js";

const createdParticipants: CrossHostViewerParticipant[] = [];

function createParticipant(markViewed?: (terminalId: string) => () => void): CrossHostViewerParticipant {
  const participant = createCrossHostViewerParticipant(markViewed ? { markViewed } : undefined);
  createdParticipants.push(participant);
  return participant;
}

afterEach(() => {
  while (createdParticipants.length > 0) {
    createdParticipants.pop()!.dispose();
  }
  resetViewerSubscriptionState();
});

function createLocalDaemonPaneSeenHarness(initialClock = 1_000_000) {
  let clock = initialClock;
  const finishedUnseen = new FinishedUnseenStore({ now: () => clock });
  const handlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>>();
  const server = {
    handle: (rpc: { name: string }, handler: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
      handlers.set(rpc.name, handler);
    },
  };
  const ctx = {
    deps: { harnesses: [] },
    finishedUnseen,
    agentIdToTerminalId: new Map<string, string>(),
    terminalIdToAgentId: new Map<string, string>(),
    paneSeenCache: createPaneSeenNegativeCache(() => clock),
  } as unknown as ManagementContext;

  registerPaneSeenRpc(server as never, ctx);

  const calls: CrossHostPaneSeenInput[] = [];
  const callPaneSeen = async (input: CrossHostPaneSeenInput) => {
    calls.push(input);
    const parsed = muxPaneSeenRpc.input.parse(input);
    const raw = await handlers.get(muxPaneSeenRpc.name)!(parsed, { paseo: {} });
    return muxPaneSeenRpc.output.parse(raw);
  };

  return {
    finishedUnseen,
    calls,
    callPaneSeen,
    advance: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

describe("remoteTerminalIdFor and boundTerminalIdOf", () => {
  it("round-trips valid herdr-core and Rex remote terminal IDs and rejects tmux, workspace, and unsafe IDs", () => {
    expect(remoteTerminalIdFor("homelab", "hc:t3")).toBe("hc:homelab/t3");
    expect(localTerminalIdOnRemote(remoteTerminalIdFor("homelab", "hc:t3")!)).toBe("hc:t3");

    const rexRemote = remoteTerminalIdFor("yue@100.112.26.64", "rex:block:550e8400-e29b-41d4-a716-446655440000");
    expect(rexRemote).toBe("rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000");
    expect(localTerminalIdOnRemote(rexRemote!)).toBe("rex:block:550e8400-e29b-41d4-a716-446655440000");

    // Non-remoteable, already-remote, workspace/tab, or unsafe values must return null.
    expect(remoteTerminalIdFor("homelab", "tmux:%2")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "hc:other/t3")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "rex:other/block:b1")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "hc:ws:sp1")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "hc:tab:sp1:t1")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "rex:session:s1")).toBeNull();
    expect(remoteTerminalIdFor("homelab", "rex:window:w1")).toBeNull();
    expect(remoteTerminalIdFor("../evil", "hc:t3")).toBeNull();
    expect(remoteTerminalIdFor("Homelab Server", "hc:t3")).toBeNull();
    expect(remoteTerminalIdFor("", "hc:t3")).toBeNull();
    expect(remoteTerminalIdFor("a".repeat(80), `hc:${"b".repeat(60)}`)).toBeNull();
  });

  it("extracts bound terminalId from persistence (preferred) or metadata.mux", () => {
    expect(
      boundTerminalIdOf({
        id: "agent-1",
        provider: "mux-claude",
        persistence: {
          metadata: {
            pluginProviderPersistence: {
              version: 1,
              data: { terminalId: "hc:t3", harness: "claude" },
            },
          },
        },
        metadata: {
          [MUX_METADATA_KEY]: {
            version: MUX_METADATA_VERSION,
            terminalId: "hc:stale",
            harness: "claude",
          },
        },
      }),
    ).toBe("hc:t3");

    expect(
      boundTerminalIdOf({
        id: "agent-2",
        provider: "mux-agy",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { terminalId: "rex:block:b-9", harness: "agy" } })}`,
        },
      }),
    ).toBe("rex:block:b-9");

    expect(
      boundTerminalIdOf({
        id: "agent-3",
        provider: "mux-pi",
        metadata: {
          [MUX_METADATA_KEY]: {
            version: MUX_METADATA_VERSION,
            terminalId: "hc:t7",
            harness: "pi",
          },
        },
      }),
    ).toBe("hc:t7");

    expect(boundTerminalIdOf({ id: "agent-4", provider: "claude" })).toBeNull();
    expect(boundTerminalIdOf(null)).toBeNull();
  });
});

describe("cross-host viewer lease bridge (#154)", () => {
  it("renews local daemon viewer lease for remote herdr-core pane, suppresses finishedUnseen while reading, and releases cleanly", async () => {
    const localDaemon = createLocalDaemonPaneSeenHarness();
    const viewedLocally = new Set<string>();
    const markViewed = (tid: string) => {
      viewedLocally.add(tid);
      return () => {
        viewedLocally.delete(tid);
      };
    };

    // Host A (local observer) tracks remote pane `hc:homelab/t3`.
    const hostA = createParticipant(markViewed);
    const unregisterA = hostA.registerRpc(localDaemon.callPaneSeen);
    hostA.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
      backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
      agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-42", "hc:homelab/t3"]]),
      remoteTerminalToOwnerAgentId: new Map([["hc:homelab/t3", "remote-chat-42"]]),
    });

    // Seed an initial unseen completion on Host A before user opens the remote chat.
    const ref = { kind: "id" as const, value: "sess-1" };
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "working",
      completionSeq: 1,
    });
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "idle",
      completionSeq: 2,
    });
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(true);

    // Host B (remote host) mounts MuxChatViewer for `remote-chat-42`.
    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-42",
      localTerminalId: "hc:t3",
      viewerId: "v-1-abc",
      settled: true,
    });
    await Promise.resolve();

    expect(localDaemon.calls).toEqual([
      {
        terminalId: "hc:homelab/t3",
        viewing: true,
        viewerId: "xh-v-1-abc",
        seq: 1,
        settled: true,
      },
    ]);
    expect(viewedLocally.has("hc:homelab/t3")).toBe(true);
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(false);
    expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t3")).toBe(true);

    // Next turn finishes 20s later while user is still reading the remote chat -> renewed lease suppresses green dot!
    localDaemon.advance(20_000);
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-42",
      localTerminalId: "hc:t3",
      viewerId: "v-1-abc",
      settled: false,
    });
    await Promise.resolve();
    expect(localDaemon.calls.at(-1)).toEqual({
      terminalId: "hc:homelab/t3",
      viewing: true,
      viewerId: "xh-v-1-abc",
      seq: 2,
    });

    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "working",
      completionSeq: 2,
    });
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "idle",
      completionSeq: 3,
    });
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(false);

    // User blurs/switches away -> Host B releases view -> Host A releases lease immediately.
    hostB.releaseView("remote-chat-42", "v-1-abc");
    await Promise.resolve();
    expect(localDaemon.calls.at(-1)).toEqual({
      terminalId: "hc:homelab/t3",
      viewing: false,
      viewerId: "xh-v-1-abc",
      seq: 3,
    });
    expect(viewedLocally.has("hc:homelab/t3")).toBe(false);
    expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t3")).toBe(false);

    // A turn finishing AFTER the user left DOES light up the local green dot.
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "working",
      completionSeq: 3,
    });
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "idle",
      completionSeq: 4,
    });
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(true);

    unregisterA();
  });

  it("renews local daemon viewer lease for remote Rex panes (rex:<host>/block:<uuid>)", async () => {
    const localDaemon = createLocalDaemonPaneSeenHarness();
    const remoteTid = "rex:yue@100.112.26.64/block:550e8400-e29b-41d4-a716-446655440000";
    const localTid = "rex:block:550e8400-e29b-41d4-a716-446655440000";

    const hostA = createParticipant();
    hostA.registerRpc(localDaemon.callPaneSeen);
    hostA.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_rex", new Set(["yue@100.112.26.64"])]]),
      backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["yue@100.112.26.64", new Set(["rex"])]]),
      agentToRemoteTerminalId: new Map(),
    });

    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_rex",
      hostLabel: "yue@100.112.26.64",
      agentId: "rex-chat-1",
      localTerminalId: localTid,
      viewerId: "v-rex",
      settled: false,
    });
    await Promise.resolve();

    expect(localDaemon.calls).toEqual([
      {
        terminalId: remoteTid,
        viewing: true,
        viewerId: "xh-v-rex",
        seq: 1,
      },
    ]);
    expect(localDaemon.finishedUnseen.isViewing(remoteTid)).toBe(true);

    hostB.releaseView("rex-chat-1", "v-rex");
    await Promise.resolve();
    expect(localDaemon.calls.at(-1)).toEqual({
      terminalId: remoteTid,
      viewing: false,
      viewerId: "xh-v-rex",
      seq: 2,
    });
    expect(localDaemon.finishedUnseen.isViewing(remoteTid)).toBe(false);
  });

  it("never double-renews local chats (same instance or same hostId) and skips unrelated hosts and tmux chats", async () => {
    const localRpc = vi.fn(async () => ({ cleared: true }));
    const unrelatedHostRpc = vi.fn(async () => ({ cleared: true }));

    const hostA = createParticipant();
    hostA.registerRpc(localRpc);
    hostA.setLocalHostId("srv_local");

    // Host C has overview knowledge of only local panes (no remote panes from srv_homelab).
    const hostC = createParticipant();
    hostC.registerRpc(unrelatedHostRpc);
    hostC.syncRemoteHostMappings({
      currentServerId: "srv_gpu",
      machinesByServerId: new Map(),
      backendsByMachine: new Map(),
      agentToRemoteTerminalId: new Map(),
    });

    // Local chat on Host A -> Host A must NOT forward to itself.
    hostA.publishView("heartbeat", {
      hostId: "srv_local",
      hostLabel: "Mac",
      agentId: "local-chat-1",
      localTerminalId: "hc:t1",
      viewerId: "v-local",
      settled: true,
    });
    expect(localRpc).not.toHaveBeenCalled();

    // Even a separate participant with the same hostId must not echo back to Host A.
    const sameHostCopy = createParticipant();
    sameHostCopy.publishView("heartbeat", {
      hostId: "srv_local",
      hostLabel: "Mac",
      agentId: "local-chat-2",
      localTerminalId: "hc:t2",
      viewerId: "v-local-2",
      settled: true,
    });
    expect(localRpc).not.toHaveBeenCalled();

    // Remote tmux chat on Host B -> neither Host A nor Host C forwards (tmux has no remote panes).
    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-tmux-1",
      localTerminalId: "tmux:%2",
      viewerId: "v-tmux",
      settled: false,
    });
    expect(localRpc).not.toHaveBeenCalled();
    expect(unrelatedHostRpc).not.toHaveBeenCalled();

    // Remote herdr-core chat on Host B -> unrelated Host C still receives 0 RPCs.
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-hc-1",
      localTerminalId: "hc:t9",
      viewerId: "v-hc",
      settled: false,
    });
    expect(unrelatedHostRpc).not.toHaveBeenCalled();
  });

  it("advances a stale working baseline when remote chat settles while viewed after statePoll paused, but preserves working when user leaves early", async () => {
    const localDaemon = createLocalDaemonPaneSeenHarness();
    const hostA = createParticipant();
    hostA.registerRpc(localDaemon.callPaneSeen);
    hostA.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
      backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
      agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-1", "hc:homelab/t3"]]),
    });

    const ref = { kind: "id" as const, value: "sess-a" };
    // Host A saw `working`, then user switched to Host B's chat and Host A's statePoll later stopped.
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "working",
      completionSeq: 1,
    });

    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-1",
      localTerminalId: "hc:t3",
      viewerId: "v-1",
      settled: false,
    });
    await Promise.resolve();

    // Remote turn finishes while user is actively viewing -> Host B emits settled: true.
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-1",
      localTerminalId: "hc:t3",
      viewerId: "v-1",
      settled: true,
    });
    await Promise.resolve();

    // User leaves remote chat and returns to Host A's overview (first observation since `working`).
    hostB.releaseView("remote-chat-1", "v-1");
    await Promise.resolve();
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "idle",
      completionSeq: 2,
    });
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(false);

    // Now test leaving while STILL running (settled: false): green dot MUST fire when turn finishes later.
    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "working",
      completionSeq: 2,
    });
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-1",
      localTerminalId: "hc:t3",
      viewerId: "v-2",
      settled: false,
    });
    await Promise.resolve();
    hostB.releaseView("remote-chat-1", "v-2");
    await Promise.resolve();

    localDaemon.finishedUnseen.observePane({
      terminalId: "hc:homelab/t3",
      sessionRef: ref,
      status: "idle",
      completionSeq: 3,
    });
    expect(localDaemon.finishedUnseen.isUnseen("hc:homelab/t3", ref)).toBe(true);
  });

  it("resolves immediately via recordOpenedRemoteChat before localTerminalId is known and sends no duplicate RPC on update", () => {
    const localRpc = vi.fn(async () => ({ cleared: true }));
    const hostA = createParticipant();
    hostA.registerRpc(localRpc);
    hostA.setLocalHostId("srv_local");
    hostA.recordOpenedRemoteChat("srv_homelab", "newly-bound-99", "hc:homelab/t3");

    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "newly-bound-99",
      localTerminalId: null,
      viewerId: "v-bind",
      settled: false,
    });
    expect(localRpc).toHaveBeenCalledTimes(1);
    expect(localRpc).toHaveBeenLastCalledWith({
      terminalId: "hc:homelab/t3",
      viewing: true,
      viewerId: "xh-v-bind",
      seq: 1,
    });

    // Later metadata/persistence arrives with localTerminalId: already leased -> no duplicate RPC.
    hostB.publishView("update", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "newly-bound-99",
      localTerminalId: "hc:t3",
      viewerId: "v-bind",
      settled: false,
    });
    expect(localRpc).toHaveBeenCalledTimes(1);
  });

  it("uses label fallback before overview loads and reconciles cleanly when overview maps a different machine name", () => {
    const localRpc = vi.fn(async (_input: CrossHostPaneSeenInput) => ({ cleared: true }));
    const hostA = createParticipant();
    hostA.registerRpc(localRpc);
    hostA.setLocalHostId("srv_local");

    const hostB = createParticipant();
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "Homelab",
      agentId: "remote-chat-1",
      localTerminalId: "hc:t3",
      viewerId: "v-fallback",
      settled: false,
    });
    expect(localRpc).toHaveBeenCalledTimes(1);
    expect(localRpc).toHaveBeenLastCalledWith({
      terminalId: "hc:Homelab/t3",
      viewing: true,
      viewerId: "xh-v-fallback",
      seq: 1,
    });

    // Overview loads on Host A and reveals the backend actually names this host by serverId `srv_homelab`.
    hostA.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_homelab", new Set(["srv_homelab"])]]),
      backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["srv_homelab", new Set(["herdr-core"])]]),
      agentToRemoteTerminalId: new Map(),
    });
    expect(localRpc).toHaveBeenCalledTimes(3);
    expect(localRpc.mock.calls[1]![0]).toEqual({
      terminalId: "hc:Homelab/t3",
      viewing: false,
      viewerId: "xh-v-fallback",
      seq: 2,
    });
    expect(localRpc.mock.calls[2]![0]).toEqual({
      terminalId: "hc:srv_homelab/t3",
      viewing: true,
      viewerId: "xh-v-fallback",
      seq: 3,
    });
  });

  it("refuses to lease a remote pane whose reconciled owner on Host A is a different chat, and releases on peer dispose", () => {
    const localRpc = vi.fn(async () => ({ cleared: true }));
    const hostA = createParticipant();
    hostA.registerRpc(localRpc);
    hostA.syncRemoteHostMappings({
      currentServerId: "srv_local",
      machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
      backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
      agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-new", "hc:homelab/t3"]]),
      remoteTerminalToOwnerAgentId: new Map([["hc:homelab/t3", "remote-chat-new"]]),
    });

    const hostB = createParticipant();
    // Viewing an older frozen chat for the same pane must NOT lease `hc:homelab/t3`.
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-old",
      localTerminalId: "hc:t3",
      viewerId: "v-old",
      settled: true,
    });
    expect(localRpc).not.toHaveBeenCalled();

    // Viewing the actual owner chat DOES lease it, and disposing Host B releases it cleanly.
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-new",
      localTerminalId: "hc:t3",
      viewerId: "v-new",
      settled: false,
    });
    expect(localRpc).toHaveBeenCalledTimes(1);
    expect(localRpc).toHaveBeenLastCalledWith({
      terminalId: "hc:homelab/t3",
      viewing: true,
      viewerId: "xh-v-new",
      seq: 1,
    });

    hostB.dispose();
    expect(localRpc).toHaveBeenCalledTimes(2);
    expect(localRpc).toHaveBeenLastCalledWith({
      terminalId: "hc:homelab/t3",
      viewing: false,
      viewerId: "xh-v-new",
      seq: 2,
    });
  });

  it("reference-counts nested viewers in viewedTerminalIds and cleans up on idempotent release", () => {
    const r1 = markTerminalViewed("hc:homelab/t3");
    const r2 = markTerminalViewed("hc:homelab/t3");
    expect(viewedTerminalIds().has("hc:homelab/t3")).toBe(true);

    r1();
    r1(); // idempotent
    expect(viewedTerminalIds().has("hc:homelab/t3")).toBe(true);

    r2();
    expect(viewedTerminalIds().has("hc:homelab/t3")).toBe(false);
  });
});

describe("cross-host viewer push subscription & mixed-version fallback (#194 P2)", () => {
  function makeSubHarness() {
    const opens: Array<{
      input: CrossHostPaneViewingSubInput;
      resolveReady: () => void;
      rejectReady: (error: Error) => void;
      closeFromServer: (error?: Error) => void;
      releaseSpy: ReturnType<typeof vi.fn>;
    }> = [];

    const subscribeFn = vi.fn(
      (
        input: CrossHostPaneViewingSubInput,
        _onEvent: (event: { cleared: boolean }) => void,
        options?: { onClosed?: (closed: { error?: Error }) => void },
      ) => {
        let resolveReady!: () => void;
        let rejectReady!: (error: Error) => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        let closed = false;
        const releaseSpy = vi.fn(() => {
          closed = true;
        });
        const handle = Object.assign(
          () => {
            releaseSpy();
          },
          {
            ready,
            release: async () => {
              releaseSpy();
            },
          },
        );
        opens.push({
          input,
          resolveReady,
          rejectReady,
          closeFromServer: (error) => {
            if (closed) return;
            closed = true;
            options?.onClosed?.(error ? { error } : {});
          },
          releaseSpy,
        });
        return handle;
      },
    );

    return { opens, subscribeFn };
  }

  it("holds cross-host lease via mux.pane.viewing with zero timers on both hosts and upgrades settled: false -> true with zero unleased gap", async () => {
    vi.useFakeTimers();
    try {
      const subHarness = makeSubHarness();
      const localRpc = vi.fn(async () => ({ cleared: true }));
      const viewedLocally = new Set<string>();

      const hostA = createParticipant((tid) => {
        viewedLocally.add(tid);
        return () => viewedLocally.delete(tid);
      });
      const unregisterRpc = hostA.registerRpc(localRpc);
      const unregisterSub = hostA.registerSubscribe(subHarness.subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-42", "hc:homelab/t3"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-42",
        localTerminalId: "hc:t3",
        viewerId: "v-sub-1",
        settled: false,
        subscriptionBacked: true,
      });

      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(subHarness.opens[0]!.input).toMatchObject({ terminalId: "hc:homelab/t3" });
      expect(subHarness.opens[0]!.input.settled).toBeUndefined();
      expect(subHarness.opens[0]!.input.clientId).toMatch(/^mux-c-/);
      expect(localRpc).not.toHaveBeenCalled();
      expect(viewedLocally.has("hc:homelab/t3")).toBe(true);
      // Bounded ready timeout timer is armed while `handle.ready` is pending.
      expect(vi.getTimerCount()).toBe(1);

      subHarness.opens[0]!.resolveReady();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);

      // Remote chat settles while user is viewing -> opens new subscription with settled: true,
      // keeping old subscription alive until the new one is ready (zero unleased gap!).
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-42",
        localTerminalId: "hc:t3",
        viewerId: "v-sub-1",
        settled: true,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(subHarness.opens[1]!.input).toMatchObject({ terminalId: "hc:homelab/t3", settled: true });
      // Old handle is NOT released yet while new handle is still connecting!
      expect(subHarness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

      subHarness.opens[1]!.resolveReady();
      await Promise.resolve();
      expect(subHarness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(subHarness.opens[1]!.releaseSpy).not.toHaveBeenCalled();
      expect(localRpc).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // Releasing view on Host B closes Host A's subscription immediately without calling mux.pane.seen.
      hostB.releaseView("remote-chat-42", "v-sub-1");
      expect(subHarness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(viewedLocally.has("hc:homelab/t3")).toBe(false);
      expect(localRpc).not.toHaveBeenCalled();

      unregisterSub();
      unregisterRpc();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Host A's 45s lease alive via Host A's own 20s fallback timer when Host B uses subscription (no heartbeats) and Host A is RPC-only or rejects subscribe", async () => {
    vi.useFakeTimers();
    try {
      // Case 1: Host A has ONLY registerRpc (Paseo 0.20 host) while Host B is subscription-backed (no 20s heartbeats).
      const localDaemon = createLocalDaemonPaneSeenHarness();
      const hostA = createParticipant();
      const unregisterA = hostA.registerRpc(localDaemon.callPaneSeen);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-1", "hc:homelab/t3"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-1",
        localTerminalId: "hc:t3",
        viewerId: "v-mixed-1",
        settled: false,
        subscriptionBacked: true,
      });
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);

      // Advance 60s (> 45s daemon lease TTL) with ZERO heartbeats from Host B: Host A renews every 20s!
      for (let i = 0; i < 3; i += 1) {
        localDaemon.advance(CROSS_HOST_VIEWER_RENEW_MS);
        vi.advanceTimersByTime(CROSS_HOST_VIEWER_RENEW_MS);
        await Promise.resolve();
        expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t3")).toBe(true);
      }
      expect(localDaemon.calls).toHaveLength(4);

      // Release on Host B clears Host A's fallback timer and sends viewing: false.
      hostB.releaseView("remote-chat-1", "v-mixed-1");
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      expect(localDaemon.calls.at(-1)).toMatchObject({ terminalId: "hc:homelab/t3", viewing: false });
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t3")).toBe(false);
      unregisterA();

      // Case 2: Host A has registerSubscribe, but Host A's daemon rejects with permanent unsupported error ->
      // seamlessly falls back to RPC + 20s fallback timer.
      const subHarness = makeSubHarness();
      const fallbackRpc = vi.fn(async () => ({ cleared: true }));
      const hostA2 = createParticipant();
      hostA2.registerRpc(fallbackRpc);
      hostA2.registerSubscribe(subHarness.subscribeFn);
      hostA2.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-2", "hc:homelab/t4"]]),
      });

      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-2",
        localTerminalId: "hc:t4",
        viewerId: "v-mixed-2",
        settled: false,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(fallbackRpc).not.toHaveBeenCalled();

      subHarness.opens[0]!.rejectReady(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
      await Promise.resolve();
      await Promise.resolve();

      expect(fallbackRpc).toHaveBeenCalledTimes(1);
      expect(fallbackRpc).toHaveBeenLastCalledWith({
        terminalId: "hc:homelab/t4",
        viewing: true,
        viewerId: "xh-v-mixed-2",
        seq: 1,
      });
      expect(vi.getTimerCount()).toBe(1);

      vi.advanceTimersByTime(CROSS_HOST_VIEWER_RENEW_MS);
      expect(fallbackRpc).toHaveBeenCalledTimes(2);

      hostB.releaseView("remote-chat-2", "v-mixed-2");
      expect(vi.getTimerCount()).toBe(0);
      expect(fallbackRpc).toHaveBeenCalledTimes(3);
      expect(fallbackRpc).toHaveBeenLastCalledWith({
        terminalId: "hc:homelab/t4",
        viewing: false,
        viewerId: "xh-v-mixed-2",
        seq: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks multi-turn settled transitions (false -> true -> false -> true) in subscription and mixed-version RPC fallback modes", async () => {
    vi.useFakeTimers();
    try {
      // 1. Subscription mode: turn 2 start (settled: true -> false) resets tracked settled state so turn 2 finish triggers a new settled: true upgrade.
      const subHarness = makeSubHarness();
      const hostA = createParticipant();
      hostA.registerSubscribe(subHarness.subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-mt", "hc:homelab/t10"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt",
        localTerminalId: "hc:t10",
        viewerId: "v-mt-1",
        settled: false,
        subscriptionBacked: true,
      });
      subHarness.opens[0]!.resolveReady();
      await Promise.resolve();
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(1);

      // Turn 1 settles -> upgrades with settled: true.
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt",
        localTerminalId: "hc:t10",
        viewerId: "v-mt-1",
        settled: true,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(subHarness.opens[1]!.input).toMatchObject({ terminalId: "hc:homelab/t10", settled: true });
      subHarness.opens[1]!.resolveReady();
      await Promise.resolve();
      expect(subHarness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);

      // Turn 2 starts -> settled flips true -> false ("update").
      hostB.publishView("update", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt",
        localTerminalId: "hc:t10",
        viewerId: "v-mt-1",
        settled: false,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(2);

      // Turn 2 finishes -> settled flips false -> true -> MUST trigger a fresh settled: true upgrade!
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt",
        localTerminalId: "hc:t10",
        viewerId: "v-mt-1",
        settled: true,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(3);
      expect(subHarness.opens[2]!.input).toMatchObject({ terminalId: "hc:homelab/t10", settled: true });
      subHarness.opens[2]!.resolveReady();
      await Promise.resolve();
      expect(subHarness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);

      hostB.releaseView("remote-chat-mt", "v-mt-1");
      expect(subHarness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);

      // 2. Mixed-version RPC fallback: once turn 2 starts (settled: false), Host A's 20s fallback timer MUST NOT keep sending stale settled: true!
      const rpcCalls: CrossHostPaneSeenInput[] = [];
      const hostAOld = createParticipant();
      hostAOld.registerRpc((input) => { rpcCalls.push(input); });
      hostAOld.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-mt2", "hc:homelab/t11"]]),
      });

      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt2",
        localTerminalId: "hc:t11",
        viewerId: "v-mt-2",
        settled: true,
        subscriptionBacked: true,
      });
      expect(rpcCalls.at(-1)).toMatchObject({ terminalId: "hc:homelab/t11", viewing: true, settled: true });

      hostB.publishView("update", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-mt2",
        localTerminalId: "hc:t11",
        viewerId: "v-mt-2",
        settled: false,
        subscriptionBacked: true,
      });
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_RENEW_MS);
      expect(rpcCalls.at(-1)).toMatchObject({ terminalId: "hc:homelab/t11", viewing: true });
      expect(rpcCalls.at(-1)?.settled).toBeUndefined();

      hostB.releaseView("remote-chat-mt2", "v-mt-2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the startup RPC lease once registerSubscribe upgrades an active target to subscription mode", async () => {
    const rpcCalls: CrossHostPaneSeenInput[] = [];
    const subHarness = makeSubHarness();
    const hostB = createParticipant();
    const hostA = createParticipant();

    // Host B already has an active view in the shared hub before Host A registers its transports.
    hostB.publishView("heartbeat", {
      hostId: "srv_homelab",
      hostLabel: "homelab",
      agentId: "remote-chat-startup",
      localTerminalId: "hc:t20",
      viewerId: "v-startup-1",
      settled: false,
      subscriptionBacked: true,
    });

    // Startup sequence matches index.client.tsx: registerRpc runs first, then registerSubscribe.
    hostA.registerRpc((input) => { rpcCalls.push(input); });
    expect(rpcCalls).toEqual([
      expect.objectContaining({ terminalId: "hc:homelab/t20", viewing: true }),
    ]);

    hostA.registerSubscribe(subHarness.subscribeFn);
    expect(subHarness.subscribeFn).toHaveBeenCalledTimes(1);
    // Old RPC lease stays held until the new subscription is confirmed ready (zero unleased gap).
    expect(rpcCalls).toHaveLength(1);

    subHarness.opens[0]!.resolveReady();
    await Promise.resolve();
    await Promise.resolve();

    // Once subscription is ready, the prior startup RPC lease is immediately released (`viewing: false`)!
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[1]).toMatchObject({ terminalId: "hc:homelab/t20", viewing: false });

    // Closing the view closes the subscription and does NOT send a duplicate RPC release.
    hostB.releaseView("remote-chat-startup", "v-startup-1");
    expect(subHarness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
    expect(rpcCalls).toHaveLength(2);
  });

  it("retries with backoff to upgrade degraded cross-host viewer back to mux.pane.viewing with zero lease gap and zero double-hold (#251)", async () => {
    vi.useFakeTimers();
    try {
      const localDaemon = createLocalDaemonPaneSeenHarness();
      const opens: Array<{
        input: CrossHostPaneViewingSubInput;
        resolveReady: () => void;
        rejectReady: (error: Error) => void;
        closeFromServer: (error?: Error) => void;
        releaseSpy: ReturnType<typeof vi.fn>;
      }> = [];
      const subscribeFn = vi.fn(
        (
          input: CrossHostPaneViewingSubInput,
          _onEvent: (event: { cleared: boolean }) => void,
          options?: { onClosed?: (closed: { error?: Error }) => void },
        ) => {
          let resolveReady!: () => void;
          let rejectReady!: (error: Error) => void;
          const ready = new Promise<void>((res, rej) => {
            resolveReady = res;
            rejectReady = rej;
          });
          let closed = false;
          let lease: { release: () => void } | null = null;
          const releaseSpy = vi.fn(() => {
            if (closed) return;
            closed = true;
            lease?.release();
            lease = null;
          });
          const handle = Object.assign(
            () => {
              releaseSpy();
            },
            {
              ready,
              release: async () => {
                releaseSpy();
              },
            },
          );
          opens.push({
            input,
            resolveReady: () => {
              if (!closed) {
                lease = localDaemon.finishedUnseen.acquireViewingLease({
                  terminalId: input.terminalId,
                  settled: input.settled,
                  leaseId: `xh-sub-${opens.length}`,
                });
              }
              resolveReady();
            },
            rejectReady,
            closeFromServer: (error) => {
              if (closed) return;
              closed = true;
              lease?.release();
              lease = null;
              options?.onClosed?.(error ? { error } : {});
            },
            releaseSpy,
          });
          return handle;
        },
      );

      const hostA = createParticipant();
      hostA.registerRpc(localDaemon.callPaneSeen);
      hostA.registerSubscribe(subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-chat-up", "hc:homelab/t30"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-chat-up",
        localTerminalId: "hc:t30",
        viewerId: "v-up-1",
        settled: false,
        subscriptionBacked: true,
      });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(true);
      expect(localDaemon.calls).toHaveLength(0);

      // Transient "Plugin subscription closed" degrades to RPC fallback (zero gap!) and schedules 5s upgrade retry.
      opens[0]!.closeFromServer(new Error("Plugin subscription closed"));
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(1);
      expect(localDaemon.calls[0]).toMatchObject({ terminalId: "hc:homelab/t30", viewing: true });
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(true);

      // 5s backoff -> upgrade attempt #1 opens and rejects transiently -> keeps RPC lease & 20s timer, backs off to 15s.
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      opens[1]!.rejectReady(new Error("Plugin process exited: paseo-mux"));
      await Promise.resolve();
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(1);
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(true);

      // 15s later (t=20s): 20s RPC renewal fires AND upgrade attempt #2 opens (zero gap while connecting!).
      localDaemon.advance(CROSS_HOST_VIEWER_RENEW_MS);
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[1]!);
      await Promise.resolve();
      expect(subscribeFn).toHaveBeenCalledTimes(3);
      expect(localDaemon.calls).toHaveLength(2);
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(true);

      // Upgrade attempt #2 resolves ready -> stops 20s timer AND immediately sends viewing: false to release RPC lease!
      opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(3);
      expect(localDaemon.calls[2]).toMatchObject({ terminalId: "hc:homelab/t30", viewing: false });
      expect(vi.getTimerCount()).toBe(0);
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(true);

      // Closing the view closes the upgraded subscription with ZERO remaining lease (proving zero double-hold) and ZERO extra RPCs!
      hostB.releaseView("remote-chat-up", "v-up-1");
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t30")).toBe(false);
      expect(localDaemon.calls).toHaveLength(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors remoteHostAliases before overview mounts via lazy reader and avoids falling back to an aliased label (#248)", async () => {
    const rpcCalls: CrossHostPaneSeenInput[] = [];
    const hostB = createParticipant();
    const hostA = createParticipant();
    hostA.setLocalHostId("srv_local");
    hostA.registerRpc((input) => {
      rpcCalls.push(input);
    });
    const readAliases = vi.fn(async () => ({
      homelab: "srv_box",
      "yue@100.112.26.64": "srv_box",
    }));
    hostA.registerAliasesReader(readAliases);

    // Host B's label ("My Home Server") doesn't match either backend machine name.
    hostB.publishView("heartbeat", {
      hostId: "srv_box",
      hostLabel: "My Home Server",
      agentId: "remote-chat-hc",
      localTerminalId: "hc:t3",
      viewerId: "v-hc-1",
      settled: false,
    });
    // Wait for async alias load + reconcile.
    await vi.waitFor(() => {
      expect(readAliases).toHaveBeenCalledTimes(1);
      expect(rpcCalls).toContainEqual(
        expect.objectContaining({ terminalId: "hc:homelab/t3", viewing: true }),
      );
    });
    // Rex machine name ("yue@100.112.26.64") is not valid for an `hc:` local terminal ID, so only `hc:homelab/t3` is leased.
    expect(rpcCalls.some((c) => c.terminalId === "hc:srv_box/t3" && c.viewing)).toBe(true);
    // And once aliases load, the fallback `hc:srv_box/t3` is released cleanly!
    expect(rpcCalls).toContainEqual(
      expect.objectContaining({ terminalId: "hc:srv_box/t3", viewing: false }),
    );

    // A Rex view on the same Paseo host resolves to `rex:yue@100.112.26.64/block:b-9` immediately using cached aliases.
    rpcCalls.length = 0;
    hostB.publishView("heartbeat", {
      hostId: "srv_box",
      hostLabel: "My Home Server",
      agentId: "remote-chat-rex",
      localTerminalId: "rex:block:b-9",
      viewerId: "v-rex-1",
      settled: false,
    });
    expect(readAliases).toHaveBeenCalledTimes(1);
    expect(rpcCalls).toContainEqual(
      expect.objectContaining({ terminalId: "rex:yue@100.112.26.64/block:b-9", viewing: true }),
    );

    // Another host labeled "homelab" (srv_other) must NOT claim `hc:homelab/t3` because "homelab" is aliased to `srv_box`.
    rpcCalls.length = 0;
    const hostOther = createParticipant();
    hostOther.publishView("heartbeat", {
      hostId: "srv_other",
      hostLabel: "homelab",
      agentId: "other-chat",
      localTerminalId: "hc:t3",
      viewerId: "v-other-1",
      settled: false,
    });
    expect(rpcCalls.some((c) => c.terminalId === "hc:homelab/t3")).toBe(false);

    hostB.releaseView("remote-chat-hc", "v-hc-1");
    hostB.releaseView("remote-chat-rex", "v-rex-1");
    hostOther.releaseView("other-chat", "v-other-1");
  });

  it("times out hung initial, upgrade, and settled cross-host ready handshakes, ignores late callbacks, and clears timers on release (#546)", async () => {
    vi.useFakeTimers();
    try {
      const localDaemon = createLocalDaemonPaneSeenHarness();
      const subHarness = makeSubHarness();

      const hostA = createParticipant();
      hostA.registerRpc(localDaemon.callPaneSeen);
      hostA.registerSubscribe(subHarness.subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-hang", "hc:homelab/t40"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-hang",
        localTerminalId: "hc:t40",
        viewerId: "v-hang-1",
        settled: false,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(1);
      expect(localDaemon.calls).toHaveLength(0);

      // 1. Initial `openTargetSubscription` hangs -> falls back to RPC at ready timeout.
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS - 1);
      expect(subHarness.opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(localDaemon.calls).toHaveLength(0);

      vi.advanceTimersByTime(1);
      await Promise.resolve();
      expect(subHarness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(localDaemon.calls).toHaveLength(1);
      expect(localDaemon.calls[0]).toMatchObject({ terminalId: "hc:homelab/t40", viewing: true });
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t40")).toBe(true);

      // Late resolve or close from timed-out handle #0 must be ignored.
      subHarness.opens[0]!.resolveReady();
      subHarness.opens[0]!.closeFromServer(new Error("Update the host to use plugin subscriptions and binary plugin RPC"));
      await Promise.resolve();
      await Promise.resolve();

      // 2. First upgrade retry (#1) hangs -> times out, unblocks `pendingUpgradeHandle`, schedules next retry.
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      expect(subHarness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);

      // Next retry (#2) opens and promotes cleanly; late callbacks from #1 do not close #2.
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[1]!);
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(3);
      subHarness.opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(localDaemon.calls.at(-1)).toMatchObject({ terminalId: "hc:homelab/t40", viewing: false });
      expect(vi.getTimerCount()).toBe(0);

      subHarness.opens[1]!.resolveReady();
      subHarness.opens[1]!.closeFromServer(new Error("late close #1"));
      await Promise.resolve();
      await Promise.resolve();
      expect(subHarness.opens[2]!.releaseSpy).not.toHaveBeenCalled();

      // 3. `upgradeTargetSubscriptionSettled` (#3) hangs -> closes BOTH #3 and #2 and falls back to RPC with settled: true.
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-hang",
        localTerminalId: "hc:t40",
        viewerId: "v-hang-1",
        settled: true,
        subscriptionBacked: true,
      });
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(4);
      expect(subHarness.opens[2]!.releaseSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      await Promise.resolve();
      expect(subHarness.opens[3]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(subHarness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(localDaemon.calls.at(-1)).toMatchObject({ terminalId: "hc:homelab/t40", viewing: true, settled: true });

      // 4. Releasing view while an upgrade retry / ready timer is pending clears every timer cleanly.
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_RETRY_DELAYS_MS[0]!);
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(5);
      hostB.releaseView("remote-hang", "v-hang-1");
      expect(subHarness.opens[4]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebuilds cross-host subscriptions make-before-break on same-host recovery, keeps zero lease gap if old closes mid-rebuild, and ignores other hosts/hidden/disposed (#546)", async () => {
    vi.useFakeTimers();
    const origDoc = (globalThis as { document?: unknown }).document;
    let visibilityState: "visible" | "hidden" = "visible";
    (globalThis as { document?: unknown }).document = {
      get visibilityState() {
        return visibilityState;
      },
    };
    try {
      const localDaemon = createLocalDaemonPaneSeenHarness();
      const opens: Array<{
        input: CrossHostPaneViewingSubInput;
        resolveReady: () => void;
        rejectReady: (error: Error) => void;
        closeFromServer: (error?: Error) => void;
        releaseSpy: ReturnType<typeof vi.fn>;
      }> = [];
      const subscribeFn = vi.fn(
        (
          input: CrossHostPaneViewingSubInput,
          _onEvent: (event: { cleared: boolean }) => void,
          options?: { onClosed?: (closed: { error?: Error }) => void },
        ) => {
          let resolveReady!: () => void;
          let rejectReady!: (error: Error) => void;
          const ready = new Promise<void>((res, rej) => {
            resolveReady = res;
            rejectReady = rej;
          });
          let closed = false;
          let lease: { release: () => void } | null = null;
          const releaseSpy = vi.fn(() => {
            if (closed) return;
            closed = true;
            lease?.release();
            lease = null;
          });
          const handle = Object.assign(() => releaseSpy(), {
            ready,
            release: async () => releaseSpy(),
          });
          opens.push({
            input,
            resolveReady: () => {
              if (!closed) {
                lease = localDaemon.finishedUnseen.acquireViewingLease({
                  terminalId: input.terminalId,
                  settled: input.settled,
                  leaseId: `xh-rec-${opens.length}`,
                });
              }
              resolveReady();
            },
            rejectReady,
            closeFromServer: (error) => {
              lease?.release();
              lease = null;
              options?.onClosed?.(error ? { error } : {});
            },
            releaseSpy,
          });
          return handle;
        },
      );

      const hostA = createParticipant();
      hostA.registerRpc(localDaemon.callPaneSeen);
      hostA.registerSubscribe(subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-rec", "hc:homelab/t50"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-rec",
        localTerminalId: "hc:t50",
        viewerId: "v-rec-1",
        settled: false,
        subscriptionBacked: true,
      });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t50")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Recovery for another host is ignored.
      notifyViewerHostRecovery("srv_other");
      expect(subscribeFn).toHaveBeenCalledTimes(1);

      // Recovery while page is hidden is ignored.
      visibilityState = "hidden";
      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(1);

      // Same-host recovery while visible rebuilds make-before-break (zero lease gap).
      visibilityState = "visible";
      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      expect(opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t50")).toBe(true);

      opens[1]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t50")).toBe(true);
      expect(localDaemon.calls).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);

      // Late close from old handle #0 must NOT disrupt #1.
      opens[0]!.closeFromServer(new Error("late close #0"));
      expect(opens[1]!.releaseSpy).not.toHaveBeenCalled();
      expect(localDaemon.calls).toHaveLength(0);

      // If old handle #1 dies mid-rebuild before #2 resolves ready, temporary RPC fallback holds the lease
      // with zero gap until #2 resolves and releases the temporary RPC lease.
      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(3);
      opens[1]!.closeFromServer(new Error("old socket died mid-rebuild"));
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(1);
      expect(localDaemon.calls[0]).toMatchObject({ terminalId: "hc:homelab/t50", viewing: true });
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t50")).toBe(true);
      expect(opens[2]!.releaseSpy).not.toHaveBeenCalled();

      opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(localDaemon.calls).toHaveLength(2);
      expect(localDaemon.calls[1]).toMatchObject({ terminalId: "hc:homelab/t50", viewing: false });
      expect(localDaemon.finishedUnseen.isViewing("hc:homelab/t50")).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Disposing Host A unsubscribes recovery and clears all timers.
      hostA.dispose();
      expect(vi.getTimerCount()).toBe(0);
      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(3);
    } finally {
      if (origDoc === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDoc;
      vi.useRealTimers();
    }
  });

  it("cancels a hung pending cross-host recovery rebuild when same-host recovery fires again (#565)", async () => {
    vi.useFakeTimers();
    try {
      const subHarness = makeSubHarness();
      const localRpc = vi.fn(async () => ({ cleared: true }));

      const hostA = createParticipant();
      hostA.registerRpc(localRpc);
      hostA.registerSubscribe(subHarness.subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([["srv_homelab\0remote-rec-cancel", "hc:homelab/t51"]]),
      });

      const hostB = createParticipant();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-rec-cancel",
        localTerminalId: "hc:t51",
        viewerId: "v-rec-cancel-1",
        settled: false,
        subscriptionBacked: true,
      });
      subHarness.opens[0]!.resolveReady();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);

      // First recovery opens pending rebuild #1 whose `ready` hangs.
      notifyViewerHostRecovery("srv_local");
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(2);
      expect(subHarness.opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(subHarness.opens[1]!.releaseSpy).not.toHaveBeenCalled();

      // Second recovery while #1's `ready` is still pending cancels #1 and opens a third subscription (#2).
      notifyViewerHostRecovery("srv_local");
      expect(subHarness.opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(subHarness.subscribeFn).toHaveBeenCalledTimes(3);
      expect(subHarness.opens[0]!.releaseSpy).not.toHaveBeenCalled();

      // Late settlement on cancelled #1 must not replace #2 or release #0.
      subHarness.opens[1]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(subHarness.opens[0]!.releaseSpy).not.toHaveBeenCalled();
      expect(subHarness.opens[2]!.releaseSpy).not.toHaveBeenCalled();
      expect(localRpc).not.toHaveBeenCalled();

      // Promoting #2 closes #0 and leaves zero timers.
      subHarness.opens[2]!.resolveReady();
      await Promise.resolve();
      await Promise.resolve();
      expect(subHarness.opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(subHarness.opens[2]!.releaseSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      hostB.releaseView("remote-rec-cancel", "v-rec-cancel-1");
      expect(subHarness.opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts mux.pane.seen(viewing: true) before closing the old subscription when a cross-host rebuild fails or times out (#565)", async () => {
    vi.useFakeTimers();
    try {
      const localDaemon = createLocalDaemonPaneSeenHarness();
      const events: string[] = [];
      const leaseAliveAfterClose = new Map<number, boolean>();

      const trackedRpc = vi.fn((input: CrossHostPaneSeenInput) => {
        events.push(`rpc:viewing:${String(input.viewing)}`);
        // Apply immediately to FinishedUnseenStore to verify there is zero unleased gap at handle close time.
        localDaemon.finishedUnseen.setViewing({
          terminalId: input.terminalId,
          viewing: Boolean(input.viewing),
          viewerId: input.viewerId,
          seq: input.seq,
          settled: input.settled,
        });
        return localDaemon.callPaneSeen(input);
      });

      const opens: Array<{
        input: CrossHostPaneViewingSubInput;
        resolveReady: () => void;
        rejectReady: (error: Error) => void;
        releaseSpy: ReturnType<typeof vi.fn>;
      }> = [];
      const subscribeFn = vi.fn(
        (
          input: CrossHostPaneViewingSubInput,
          _onEvent: (event: { cleared: boolean }) => void,
          _options?: { onClosed?: (closed: { error?: Error }) => void },
        ) => {
          const idx = opens.length;
          let resolveReady!: () => void;
          let rejectReady!: (error: Error) => void;
          const ready = new Promise<void>((res, rej) => {
            resolveReady = res;
            rejectReady = rej;
          });
          let closed = false;
          let lease: { release: () => void } | null = null;
          const releaseSpy = vi.fn(() => {
            if (closed) return;
            closed = true;
            lease?.release();
            lease = null;
            events.push(`close:#${idx}`);
            leaseAliveAfterClose.set(idx, localDaemon.finishedUnseen.hasActiveViewerLease(input.terminalId));
          });
          const handle = Object.assign(() => releaseSpy(), {
            ready,
            release: async () => releaseSpy(),
          });
          opens.push({
            input,
            resolveReady: () => {
              if (!closed) {
                lease = localDaemon.finishedUnseen.acquireViewingLease({
                  terminalId: input.terminalId,
                  settled: input.settled,
                  leaseId: `xh-gap-${idx}`,
                });
              }
              resolveReady();
            },
            rejectReady,
            releaseSpy,
          });
          return handle;
        },
      );

      const hostA = createParticipant();
      hostA.registerRpc(trackedRpc);
      hostA.registerSubscribe(subscribeFn);
      hostA.syncRemoteHostMappings({
        currentServerId: "srv_local",
        machinesByServerId: new Map([["srv_homelab", new Set(["homelab"])]]),
        backendsByMachine: new Map<string, ReadonlySet<BackendKind>>([["homelab", new Set(["herdr-core"])]]),
        agentToRemoteTerminalId: new Map([
          ["srv_homelab\0remote-gap-reject", "hc:homelab/t52"],
          ["srv_homelab\0remote-gap-timeout", "hc:homelab/t53"],
        ]),
      });

      const hostB = createParticipant();

      // Case 1: recovery rebuild rejects while old handle #0 is still healthy.
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-gap-reject",
        localTerminalId: "hc:t52",
        viewerId: "v-gap-1",
        settled: false,
        subscriptionBacked: true,
      });
      opens[0]!.resolveReady();
      await Promise.resolve();
      expect(localDaemon.finishedUnseen.hasActiveViewerLease("hc:homelab/t52")).toBe(true);

      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(2);
      opens[1]!.rejectReady(new Error("transient cross-host rebuild error"));
      await Promise.resolve();
      await Promise.resolve();

      expect(events.indexOf("rpc:viewing:true")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#0"));
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#1"));
      expect(leaseAliveAfterClose.get(0)).toBe(true);
      expect(opens[0]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[1]!.releaseSpy).toHaveBeenCalledTimes(1);
      hostB.releaseView("remote-gap-reject", "v-gap-1");
      expect(vi.getTimerCount()).toBe(0);

      // Case 2: recovery rebuild times out while old handle #2 is still healthy.
      events.length = 0;
      leaseAliveAfterClose.clear();
      hostB.publishView("heartbeat", {
        hostId: "srv_homelab",
        hostLabel: "homelab",
        agentId: "remote-gap-timeout",
        localTerminalId: "hc:t53",
        viewerId: "v-gap-2",
        settled: false,
        subscriptionBacked: true,
      });
      opens[2]!.resolveReady();
      await Promise.resolve();
      expect(localDaemon.finishedUnseen.hasActiveViewerLease("hc:homelab/t53")).toBe(true);

      notifyViewerHostRecovery("srv_local");
      expect(subscribeFn).toHaveBeenCalledTimes(4);
      vi.advanceTimersByTime(CROSS_HOST_VIEWER_SUBSCRIPTION_READY_TIMEOUT_MS);
      await Promise.resolve();

      expect(events.indexOf("rpc:viewing:true")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#2"));
      expect(events.indexOf("rpc:viewing:true")).toBeLessThan(events.indexOf("close:#3"));
      expect(leaseAliveAfterClose.get(2)).toBe(true);
      expect(opens[2]!.releaseSpy).toHaveBeenCalledTimes(1);
      expect(opens[3]!.releaseSpy).toHaveBeenCalledTimes(1);

      hostB.releaseView("remote-gap-timeout", "v-gap-2");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
