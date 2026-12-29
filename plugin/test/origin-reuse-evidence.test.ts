/**
 * In-place `/clear` reuses the origin pane only on positive evidence: the origin chat is archived (or gone) and the
 * check for other owners really ran. Anything unreadable launches in a new pane instead of resetting a pane that
 * another chat may own.
 */
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { AgentListResultSchema, type AgentInfo } from "../server/backend/protocol.js";
import { createResolver } from "../server/harness/resolve.js";
import type { PaseoSessionApi } from "../server/host.js";
import { createConsumedOriginTracker, resolveEligibleOrigin } from "../server/provider-origin.js";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";
import { callScopedPaseo } from "./support/paseo-handles.js";

const PANE = "tmux:%1";
const ORIGIN = { terminalId: PANE, paneId: PANE, agentId: "old-chat" };
const SESSION_PATH = "/sessions/current.jsonl";
const adapter = makeFakeAdapter(new FakeTranscript(), { launch: { kind: "fake", args: () => [] } });

const agents: AgentInfo[] = AgentListResultSchema.parse({
  type: "agent_list",
  agents: [{
    terminal_id: PANE, pane_id: PANE, workspace_id: "tmux:ws:$0", tab_id: "tmux:tab:@0", name: "a", agent: "fake",
    agent_status: "idle", focused: true, interactive_ready: true, cwd: "/repo", revision: 1,
    agent_session: { source: "tmux:fake", agent: "fake", kind: "path", value: SESSION_PATH },
  }],
}).agents;

/** A list entry for an unarchived chat bound to the origin pane's current conversation. */
const chatEntry = (id: string, sessionPath = SESSION_PATH) => ({
  agent: {
    id, provider: `mux-${adapter.id}`, cwd: "/repo", title: id, archivedAt: null,
    updatedAt: "2026-12-29T00:00:00Z", lastUserMessageAt: null,
    persistence: {
      sessionId: "plugin:{}",
      metadata: {
        pluginProviderPersistence: {
          version: 1,
          data: {
            harness: adapter.id, terminalId: PANE, agentName: "a", cwd: "/repo", submittedMessages: {},
            sessionRef: { kind: "path", value: sessionPath },
          },
        },
      },
    },
  },
});

interface Rig {
  chats?: string[];
  /** What `refresh()` answers for the origin chat. */
  refresh?: () => Promise<unknown>;
  list?: () => Promise<unknown>;
  listAgents?: () => Promise<AgentInfo[]>;
  processInfo?: () => Promise<unknown>;
  knownArchived?: boolean;
  paseo?: PaseoSessionApi | null;
}

const listOf = (ids: readonly string[]) => async () => ({
  entries: ids.map((id) => chatEntry(id)),
  pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
});

function fakePaseo(rig: Rig): PaseoSessionApi {
  return {
    agents: {
      ref: (id: string) => ({
        respondToPermission: async () => {},
        refresh: (rig.refresh ?? (async () => ({ agent: { id, archivedAt: "2026-12-29T00:00:00Z" } }))) as never,
      }),
      list: (rig.list ?? listOf(rig.chats ?? [])) as never,
    },
  };
}

function resolve(rig: Rig = {}): ReturnType<typeof resolveEligibleOrigin> {
  const paseo = rig.paseo === undefined ? fakePaseo(rig) : rig.paseo;
  return resolveEligibleOrigin({
    adapter,
    resolver: createResolver([adapter]),
    deps: {
      listAgents: rig.listAgents ?? (async () => agents),
      request: (rig.processInfo ?? (async () => ({
        type: "pane_process_info",
        process_info: { pane_id: PANE, foreground_process_group_id: 42, foreground_processes: [{ pid: 42, name: "fake" }] },
      }))) as never,
    },
    inputConfig: {
      cwd: "/repo", env: { PASEO_AGENT_ID: "new-chat" }, mcpServers: {}, settings: {}, persist: true,
      providerOptions: { [MUX_ORIGIN_OPTION]: ORIGIN },
    } satisfies ProviderSessionConfig,
    hasWorkspaceOption: false,
    resetInPane: async () => null,
    consumedOrigins: createConsumedOriginTracker(),
    hooks: {
      getPaseo: () => paseo,
      isAgentArchived: () => rig.knownArchived === true,
    },
    isClosed: () => false,
    reqSignal: new AbortController().signal,
  });
}

const fails = async (): Promise<never> => {
  throw new Error("read failed");
};
const answers = (value: unknown) => async (): Promise<unknown> => value;

describe("resolveEligibleOrigin: reuse needs positive evidence", () => {
  it.each([
    ["the archive event was seen", { knownArchived: true, refresh: fails }],
    ["Paseo reports it archived", {}],
    ["Paseo has no agent with that id any more", { refresh: answers(null) }],
  ] satisfies Array<[string, Rig]>)("reuses the pane when %s and nobody else owns it", async (_name, rig: Rig) => {
    await expect(resolve(rig)).resolves.toMatchObject(ORIGIN);
  });

  it("keeps the pane of another unarchived chat", async () => {
    await expect(resolve({ chats: ["other-chat"] })).resolves.toBeNull();
  });

  it("keeps the pane when the handle is a disposed caller-scoped one (Paseo 0.23.0)", async () => {
    const scoped = callScopedPaseo(fakePaseo({ chats: ["other-chat"] }));
    scoped.dispose();
    await expect(resolve({ paseo: scoped.paseo })).resolves.toBeNull();
    await expect(resolve({ paseo: scoped.paseo, knownArchived: true })).resolves.toBeNull();
  });

  it.each<[string, Rig]>([
    ["there is no Paseo handle", { paseo: null, knownArchived: true }],
    ["the handle cannot list chats", { paseo: { agents: { ref: () => ({ respondToPermission: async () => {} }) } }, knownArchived: true }],
    ["refresh() is missing", { paseo: { agents: { ref: () => ({ respondToPermission: async () => {} }), list: listOf([]) as never } } }],
    ["refresh() fails", { refresh: fails }],
    ["refresh() answers without an agent", { refresh: answers({}) }],
    ["the origin chat is still unarchived", { refresh: answers({ agent: { id: "old-chat", archivedAt: null } }) }],
    ["the chat list cannot be read", { list: fails }],
    ["the chat list cannot be read and the archive was seen", { list: fails, knownArchived: true }],
    ["the backend cannot list agents", { listAgents: fails, chats: ["other-chat"] }],
    ["the backend cannot list agents, with no other chat", { listAgents: fails }],
    ["the other chat's process cannot be read", { processInfo: fails, chats: ["other-chat"] }],
    ["the origin chat is listed again after its archive event", { knownArchived: true, chats: ["old-chat"] }],
    [
      "the origin chat is listed again, on a conversation the pane no longer runs",
      {
        knownArchived: true,
        list: answers({ entries: [chatEntry("old-chat", "/sessions/older.jsonl")], pageInfo: { hasMore: false } }),
      },
    ],
  ])("launches in a new pane when %s", async (_name, rig) => {
    await expect(resolve(rig)).resolves.toBeNull();
  });
});
