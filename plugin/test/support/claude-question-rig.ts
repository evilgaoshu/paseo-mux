// Shared rig for the Claude `AskUserQuestion` tests: a scripted pane plus a real session file on disk.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClaudeTuiDecisionSupport } from "../../server/harness/claude/ask-user-question-support.js";
import { clearClaudeQuestionTranscriptCache } from "../../server/harness/claude/ask-user-question-transcript.js";
import { encodeClaudeCwd } from "../../server/harness/claude/paths.js";
import type { ApprovalContext, ConfigTarget } from "../../server/harness/types.js";
import { mockBackendRequest } from "../fake-backend.js";

/** Run `fn` with a temporary Claude config dir whose session `sess-12345` holds `lines`. */
export async function withLocalTranscript(lines: string[], fn: (env: { cwd: string; host: { home: string; env: Record<string, string> }; file: string }) => Promise<void>) {
  clearClaudeQuestionTranscriptCache();
  const tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "pmx-qres-")));
  try {
    const cwd = path.join(tmp, "repo");
    const claudeDir = path.join(tmp, ".claude");
    const projDir = path.join(claudeDir, "projects", encodeClaudeCwd(cwd));
    await fsp.mkdir(projDir, { recursive: true });
    const file = path.join(projDir, "sess-12345.jsonl");
    await fsp.writeFile(file, `${lines.join("\n")}\n`);
    await fn({ cwd, host: { home: tmp, env: { CLAUDE_CONFIG_DIR: claudeDir } }, file });
  } finally {
    clearClaudeQuestionTranscriptCache();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

export interface MockRigOptions {
  screen: () => string;
  status?: () => "blocked" | "idle" | "working";
  pid?: () => number;
  instanceId?: () => string;
  terminalId?: string;
  cwd?: string;
  host?: { home: string; env: Record<string, string | undefined> };
  now?: () => number;
  onReadScreen?: () => string;
  onGuardedSend?: (keys: readonly string[], params: Record<string, unknown>) => unknown;
}

export function makeRig(opts: MockRigOptions) {
  const sentWrites: Array<{ keys: readonly string[]; params: Record<string, unknown> }> = [];
  const readInstanceCalls: number[] = [];
  const terminalId = opts.terminalId ?? "tmux:%1";
  const ac = new AbortController();
  const status = () => (opts.status ? opts.status() : "blocked");
  const pid = () => (opts.pid ? opts.pid() : 4242);
  const readProcessInstanceId = async (p: number) => {
    readInstanceCalls.push(p);
    return opts.instanceId ? opts.instanceId() : `${p}@1`;
  };
  const support = createClaudeTuiDecisionSupport({
    sleep: async () => {},
    ...(opts.now ? { now: opts.now } : {}),
    navSettleDelaysMs: [1, 1],
    readProcessInstanceId,
  });
  const request = mockBackendRequest(async (method, rawParams) => {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (method === "pane.read") {
      const text = opts.onReadScreen ? opts.onReadScreen() : opts.screen();
      return { type: "pane_read", read: { pane_id: terminalId, text } };
    }
    if (method === "agent.get") {
      return {
        agent: {
          terminal_id: terminalId, name: "claude", agent: "claude", title: "Claude",
          terminal_title: null, terminal_title_stripped: null, display_agent: "claude",
          agent_status: status(), screen_detection_skipped: false, state_labels: {}, tokens: {},
          agent_session: { source: "tmux:claude", agent: "claude", kind: "id", value: "sess-12345" },
          workspace_id: "w1", tab_id: "t1", pane_id: terminalId, focused: true, launch_pending: false,
          interactive_ready: true, state_change_seq: 1, completion_seq: 0, cwd: opts.cwd ?? "/work",
          foreground_cwd: opts.cwd ?? "/work", revision: 1,
        },
      };
    }
    if (method === "pane.process_info") {
      const livePid = pid();
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: terminalId, foreground_process_group_id: livePid, tty: "/dev/pts/1",
          foreground_processes: [{ pid: livePid, name: "claude" }],
        },
      };
    }
    if (method === "pane.process_identity") {
      return {
        type: "pane_process_identity",
        supported: true,
        remote: true,
        host: "box",
        pid: pid(),
        instanceId: opts.instanceId ? opts.instanceId() : `remote:box:${pid()}@1`,
        tty: null,
      };
    }
    if (method === "pane.guarded_send_keys") {
      const keys = params.keys as string[];
      sentWrites.push({ keys, params });
      if (opts.onGuardedSend) return opts.onGuardedSend(keys, params);
      return { type: "ok", mode: "best-effort" };
    }
    return {};
  });
  const isRemote = terminalId.startsWith("hc:box/");
  const target: ConfigTarget = {
    pid: 4242,
    ref: { kind: "id", value: "sess-12345" },
    instanceId: isRemote ? "remote:box:4242@1" : "4242@1",
  };
  const ctx = (): ApprovalContext => ({
    pane: { terminalId, paneId: () => terminalId, request, signal: ac.signal },
    status: status(),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.host ? { host: opts.host } : {}),
    readProcessInstanceId,
    capabilities: {
      terminalAttach: true, ansiScreenRead: false, guardedWrite: "best-effort", closePane: true,
      processIdentity: { local: true, remote: isRemote },
    },
  });
  return { support, target, ctx, signal: ac.signal, sentWrites, readInstanceCalls, request, readProcessInstanceId };
}
