import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { MuxHarnessSession } from "../server/session.js";
import { mockBackendRequest } from "./fake-backend.js";

const tempDirs: string[] = [];

export async function cleanUpClaudeEnvs(): Promise<void> {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
}

export function j(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

export async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

export async function makeTempClaudeEnv(sessionId: string, cwd = "/work/live-repo") {
  const root = await mkdtemp(join(tmpdir(), "pmx-claude-live-"));
  tempDirs.push(root);
  const configDir = join(root, "claude-config");
  const projectDir = join(configDir, "projects", encodeClaudeCwd(cwd));
  const sessionPath = join(projectDir, `${sessionId}.jsonl`);
  const sessionDir = join(projectDir, sessionId);
  const subagentsDir = join(sessionDir, "subagents");
  await mkdir(projectDir, { recursive: true });
  return { root, configDir, projectDir, sessionPath, sessionDir, subagentsDir, cwd };
}

export function makeClaudeAgent(sessionId: string, cwd: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    name: "claude",
    agent: "claude",
    title: "Claude",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "claude",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: sessionId },
    workspace_id: "w1",
    tab_id: "t1",
    pane_id: "tmux:%1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd,
    foreground_cwd: cwd,
    revision: 1,
    ...overrides,
  };
}

export function makeConfig(cwd: string): ProviderSessionConfig {
  return { cwd, env: {}, mcpServers: {}, settings: {}, persist: true };
}

export async function openLiveClaudeSession(params: {
  sessionId: string;
  cwd: string;
  configDir: string;
  agentOverrides?: Partial<AgentInfo>;
  history?: "replay" | "replay-live";
  bindHistoryDelayMs?: number;
  subsessionMaxCount?: number;
  subsessionMaxItems?: number;
  subsessionMaxBytes?: number;
}) {
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = params.configDir;
  const agent = makeClaudeAgent(params.sessionId, params.cwd, params.agentOverrides);
  const events: ProviderEvent[] = [];
  const session = new MuxHarnessSession("claude-live", bindingOf(agent, claudeAdapter), {
    adapter: claudeAdapter,
    host: { home: params.configDir, env: { CLAUDE_CONFIG_DIR: params.configDir } },
    bindHistoryDelayMs: params.bindHistoryDelayMs,
    subsessionMaxCount: params.subsessionMaxCount,
    subsessionMaxItems: params.subsessionMaxItems,
    subsessionMaxBytes: params.subsessionMaxBytes,
    listAgents: async () => [agent],
    request: mockBackendRequest(async () => ({
      type: "pane_process_info",
      process_info: {
        pane_id: agent.pane_id,
        foreground_process_group_id: process.pid,
        tty: "/dev/pts/1",
        foreground_processes: [{ pid: process.pid, name: "claude", argv: ["claude"] }],
      },
    })),
    readProcessInstanceId: async () => `pid:${process.pid}:1000`,
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (ev) => events.push(ev),
  });
  try {
    await session.open(makeConfig(params.cwd), params.history ?? "replay");
  } finally {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  }
  const pushParentUpdate = async () => {
    if (!session.state.reader) return;
    const snap = await session.state.reader.snapshot();
    const prev = session.state.snapshot;
    session.state.snapshot = snap;
    session.refreshParentSubagentItems();
    session.onSnapshot(prev, snap);
  };
  return { session, events, pushParentUpdate };
}
