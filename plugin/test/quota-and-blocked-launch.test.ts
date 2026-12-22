import { execFile } from "node:child_process";
import { registerSocketRpcs } from "./support/socket-backend.js";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileAsync = promisify(execFile);
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../server/backend/guarded-write.js";
import {
  agyQuotaCachePath,
  buildAgyUsageEnv,
  parseAgyUsageOutput,
  readAgyQuotaCache,
  refreshAgyQuotaManual,
  resolveAgyBinary,
} from "../server/harness/agy/quota.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { claudeQuotaCachePath, readClaudeQuotaCache } from "../server/harness/claude/quota.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import {
  clearCodexQuotaCacheForTests,
  MAX_ROLLOUT_TAIL_BYTES,
  readCodexLatestQuota,
} from "../server/harness/codex/quota.js";
import { bindingOf, persistenceOf } from "../server/binding.js";
import { launchAgent } from "../server/launch.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { MuxHarnessSession } from "../server/session.js";
import { formatQuotaMetrics } from "../server/quota.js";
import { cleanupHooksIfPluginRemoved } from "../server/uninstall-cleanup.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const sessionConfig: ProviderSessionConfig = {
  cwd: "/repo",
  env: { PASEO_AGENT_ID: "agent-blocked-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "p4h-quota-blocked-"));
  clearCodexQuotaCacheForTests();
});
afterEach(async () => {
  clearCodexQuotaCacheForTests();
  await rm(dir, { recursive: true, force: true });
});

describe("blocked startup launch + immediate TUI approval card", () => {
  it("launchAgent succeeds when an approval-capable adapter starts blocked (e.g. 'Trust this folder?') and MuxHarnessSession immediately emits [Allow]/[Deny] even with sessionRef: null", async () => {
    const pid = process.pid;
    let agentStatus: "blocked" | "idle" = "blocked";
    const sentKeys: string[][] = [];

    const liveAgent = () => ({
      terminal_id: "hc:t10",
      name: "paseo-trust01",
      agent: "agy",
      title: "Antigravity",
      terminal_title: "Antigravity",
      terminal_title_stripped: "Antigravity",
      display_agent: "agy",
      agent_status: agentStatus,
      screen_detection_skipped: true,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: "hc:ws:repo",
      tab_id: "hc:tab:repo:1",
      pane_id: "hc:t10",
      focused: true,
      launch_pending: false,
      interactive_ready: false,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/repo",
      foreground_cwd: "/repo",
      revision: 1,
    });

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: "hc:ws:repo" },
          tab: { tab_id: "hc:tab:repo:1" },
          root_pane: {
            pane_id: "hc:t10",
            terminal_id: "hc:t10",
            workspace_id: "hc:ws:repo",
            tab_id: "hc:tab:repo:1",
            cwd: "/repo",
            foreground_cwd: "/repo",
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: liveAgent() };
      if (method === "agent.get") return { type: "agent_info", agent: liveAgent() };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:t10",
            shell_pid: 100,
            foreground_process_group_id: pid,
            tty: "/dev/pts/10",
            foreground_processes: [{ pid, ppid: 100, pgid: pid, name: "agy", argv: ["agy"] }],
          },
        };
      }
      if (method === "pane.read") {
        return {
          type: "pane_read",
          read: {
            pane_id: "hc:t10",
            text: "Trust this folder?\n/repo\n> 1. Yes, trust this folder\n  2. No, exit",
          },
        };
      }
      if (method === "pane.guarded_send_keys") {
        const hashMode = isGuardedScreenHashMode(params?.screen_hash_mode) ? params.screen_hash_mode : "raw";
        const expectedHash = hashGuardedScreen("Trust this folder?\n/repo\n> 1. Yes, trust this folder\n  2. No, exit", hashMode);
        if (params?.expected_screen_hash !== expectedHash) {
          return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" };
        }
        sentKeys.push([...((params?.keys as string[]) ?? [])]);
        agentStatus = "idle";
        return { type: "ok", mode: "best-effort" };
      }
      throw new Error(`unexpected ${method}`);
    });

    // 1. launchAgent must NOT throw LaunchError when agy starts blocked on a startup trust dialog
    const launched = await launchAgent(
      {
        request,
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
        makeName: () => "paseo-trust01",
        sleep: async () => undefined,
      },
      agyAdapter,
      sessionConfig,
      new AbortController().signal,
    );
    expect(launched).toMatchObject({
      agentName: "paseo-trust01",
      terminalId: "hc:t10",
      paneId: "hc:t10",
      sessionRef: null,
    });

    // 2. Opening the session with sessionRef: null while blocked immediately emits a Paseo permission card
    const events: ProviderEvent[] = [];
    const binding = bindingOf(liveAgent(), agyAdapter);
    expect(binding.sessionRef).toBeNull();

    const session = new MuxHarnessSession("s-trust-1", binding, {
      adapter: agyAdapter,
      listAgents: async () => [liveAgent()],
      request,
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open(sessionConfig, "skip", "open-1");
      expect(session.state.outcome).toBe("active");
      const permEvent = events.find((e) => e.type === "session.permission");
      expect(permEvent).toBeDefined();
      expect(permEvent?.type === "session.permission" ? permEvent.request.title : "").toContain("Trust this folder?");

      // 2b. Sending a prompt while still blocked gives a clear approval-first refusal (NOT "unfinished or unknown turn")
      await session.prompt({
        clientMessageId: "initial-msg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hi" }] },
      });
      const blockedFail = events.find(
        (e) => e.type === "session.prompt_result" && e.clientMessageId === "initial-msg-1",
      );
      expect(blockedFail).toMatchObject({
        type: "session.prompt_result",
        result: {
          type: "failed",
          error: { message: expect.stringContaining("Waiting for approval") },
        },
      });

      // 3. Clicking Allow sends Enter to hc:t10 even while sessionRef is still null!
      const reqId = permEvent?.type === "session.permission" ? permEvent.request.id : "";
      await session.approvals.respond(reqId, { behavior: "allow" });
      expect(sentKeys).toEqual([["enter"]]);
    } finally {
      session.close();
    }
  });

  it("launchAgent succeeds on Claude bypassPermissions startup warning and session.open immediately emits a Deny-only terminal-guidance card", async () => {
    const pid = process.pid;
    const bypassScreen = [
      "WARNING: Claude Code running in Bypass Permissions mode",
      "",
      "In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.",
      "By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.",
      "",
      "❯ No, exit",
      "  Yes, I accept",
      "",
      "enter to confirm · esc to cancel",
    ].join("\n");
    let agentStatus: "blocked" | "idle" = "blocked";
    const sentKeys: string[][] = [];

    const liveAgent = () => ({
      terminal_id: "hc:t23",
      name: "paseo-1d2e92",
      agent: "claude",
      title: "Claude Code",
      terminal_title: "claude",
      terminal_title_stripped: "claude",
      display_agent: "claude",
      agent_status: agentStatus,
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: "hc:ws:repo",
      tab_id: "hc:tab:repo:1",
      pane_id: "hc:t23",
      focused: true,
      launch_pending: false,
      interactive_ready: false,
      state_change_seq: 0,
      completion_seq: null,
      cwd: "/repo",
      foreground_cwd: "/repo",
      revision: 1,
    });

    const request = mockBackendRequest(async (method: string, params?: Record<string, unknown>) => {
      if (method === "pane.list") return { type: "pane_list", panes: [] };
      if (method === "workspace.create") {
        return {
          type: "workspace_created",
          workspace: { workspace_id: "hc:ws:repo" },
          tab: { tab_id: "hc:tab:repo:1" },
          root_pane: {
            pane_id: "hc:t23",
            terminal_id: "hc:t23",
            workspace_id: "hc:ws:repo",
            tab_id: "hc:tab:repo:1",
            cwd: "/repo",
            foreground_cwd: "/repo",
          },
        };
      }
      if (method === "agent.start") return { type: "agent_started", agent: liveAgent() };
      if (method === "agent.get") return { type: "agent_info", agent: liveAgent() };
      if (method === "agent.list") return { type: "agent_list", agents: [liveAgent()] };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: "hc:t23",
            shell_pid: 100,
            foreground_process_group_id: pid,
            tty: "/dev/pts/23",
            foreground_processes: [
              { pid, ppid: 100, pgid: pid, name: "claude", argv: ["claude", "--permission-mode", "bypassPermissions"] },
            ],
          },
        };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:t23", text: bypassScreen } };
      }
      if (method === "pane.guarded_send_keys") {
        sentKeys.push([...((params?.keys as string[]) ?? [])]);
        agentStatus = "idle";
        return { type: "ok", mode: "best-effort" };
      }
      throw new Error(`unexpected ${method}`);
    });

    const launched = await launchAgent(
      {
        request,
        checkDirectory: async () => undefined,
        realpath: async (p) => p,
        makeName: () => "paseo-1d2e92",
        sleep: async () => undefined,
      },
      claudeAdapter,
      { ...sessionConfig, mode: "bypassPermissions" },
      new AbortController().signal,
    );
    expect(launched).toMatchObject({ agentName: "paseo-1d2e92", paneId: "hc:t23", sessionRef: null });

    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-bypass-1", bindingOf(liveAgent(), claudeAdapter), {
      adapter: claudeAdapter,
      listAgents: async () => [liveAgent()],
      request,
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    try {
      await session.open({ ...sessionConfig, mode: "bypassPermissions" }, "skip", "open-bypass-1");
      expect(session.state.outcome).toBe("active");
      const permEvent = events.find((e) => e.type === "session.permission");
      expect(permEvent?.type).toBe("session.permission");
      if (permEvent?.type === "session.permission") {
        // Must surface immediately on open (no 3-poll blind-card gap) and stay Deny-only (confirm in terminal).
        expect(permEvent.request.actions?.map((a) => a.id)).toEqual(["deny"]);
        expect(permEvent.request.description).toContain("Answer this prompt in the terminal");
        expect(permEvent.request.description).toContain("Bypass Permissions mode");

        // Remote Allow is strictly refused with zero keys sent and leaves the card unresolved.
        await session.approvals.respond(permEvent.request.id, { behavior: "allow" });
        expect(sentKeys).toEqual([]);
        expect(events.some((e) => e.type === "session.permission_resolved" && e.permissionId === permEvent.request.id)).toBe(false);

        // Deny cleanly sends guarded Esc.
        await session.approvals.respond(permEvent.request.id, { behavior: "deny" });
        expect(sentKeys).toEqual([["esc"]]);
      }
    } finally {
      session.close();
    }
  });

  it("mux.overview and mux.chat.reconnect keep a lazy-ref chat (persisted sessionRef: null) matched once the live terminal acquires agent_session with the same occupant PID", async () => {
    const binding = {
      harness: agyAdapter.id,
      terminalId: "hc:t11",
      agentName: "paseo-15240e",
      sessionRef: null,
      cwd: "/home/alice",
      submittedMessages: {},
      occupant: { pid: 893877, tty: "/dev/pts/15", instanceId: "893877@40204772" },
    };
    const persisted = persistenceOf(binding);
    const liveAgent = {
      terminal_id: "hc:t11",
      pane_id: "hc:t11",
      name: "paseo-15240e",
      agent: "agy",
      title: "Antigravity",
      terminal_title: "Antigravity",
      terminal_title_stripped: "Antigravity",
      display_agent: "agy",
      agent_status: "done" as const,
      screen_detection_skipped: true,
      state_labels: {},
      tokens: {},
      agent_session: { source: "herdr-core:agy-pid", agent: "agy", kind: "id" as const, value: "11111111-2222-4333-8444-555555555555" },
      workspace_id: "hc:ws:repo",
      tab_id: "hc:tab:repo:1",
      focused: false,
      launch_pending: false,
      interactive_ready: true,
      state_change_seq: 2,
      completion_seq: 2,
      cwd: "/home/alice",
      foreground_cwd: "/home/alice",
      revision: 2,
    };

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const reload = vi.fn(async () => ({}));
    let livePid = 893877;
    const stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: "/tmp/unused",
        readSettings: async () => ({
          piEnabled: true,
        }),
        connect: async () => ({ version: "0.9.5" }),
        request: mockBackendRequest(async (method) => {
          if (method === "agent.list") return { type: "agent_list", agents: [liveAgent] };
          if (method === "pane.list") return { type: "pane_list", panes: [] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "hc:t11",
                shell_pid: 893830,
                foreground_process_group_id: livePid,
                tty: "/dev/pts/15",
                foreground_processes: [{ pid: livePid, name: "agy", argv: ["agy"] }],
              },
            };
          }
          throw new Error(`unexpected ${method}`);
        }),
        harnesses: [agyAdapter],
      },
    );

    const paseo = {
      agents: {
        list: async () => ({
          entries: [{
            agent: {
              id: "44444444-5555-4666-8777-888888888888",
              provider: "mux-agy",
              title: "home",
              cwd: "/home/alice",
              updatedAt: "2026-12-06T07:57:00.000Z",
              lastUserMessageAt: "2026-12-06T07:57:00.000Z",
              archivedAt: null,
              persistence: { sessionId: `plugin:${JSON.stringify(persisted)}` },
            },
          }],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        }),
        ref: () => ({ reload }),
      },
    };

    try {
      const okRes = await handlers.get("mux.chat.reconnect")!(
        { agentId: "44444444-5555-4666-8777-888888888888", force: true },
        { paseo },
      );
      expect(okRes).toEqual({ reconnected: ["44444444-5555-4666-8777-888888888888"], skipped: [] });
      expect(reload).toHaveBeenCalledTimes(1);

      // If the occupant PID was replaced in the pane, lazy-null-ref chat must NOT match!
      livePid = 999999;
      const replacedRes = await handlers.get("mux.chat.reconnect")!(
        { agentId: "44444444-5555-4666-8777-888888888888", force: true },
        { paseo },
      );
      expect(replacedRes).toEqual({
        reconnected: [],
        skipped: ["44444444-5555-4666-8777-888888888888"],
        skipReasons: { "44444444-5555-4666-8777-888888888888": "pane_unavailable" },
      });
    } finally {
      stop();
    }
  });
});

describe("quota.ts & session.metrics 5h / weekly formatting", () => {
  it("formats 5h & weekly quota rows with warning/danger tones and prunes expired windows", () => {
    const now = Date.UTC(2026, 11, 6, 10, 0, 0);
    const future5h = now + 2 * 3600_000;
    const future7d = now + (3 * 24 + 5) * 3600_000;

    const normal = formatQuotaMetrics(
      { fiveHour: { usedPercent: 28, resetsAt: future5h }, weekly: { usedPercent: 78, resetsAt: future7d } },
      now,
    );
    expect(normal).toHaveLength(2);
    expect(normal[0]).toEqual({ label: "Weekly limit", value: "22% left · Resets in 3d 5h", tone: "warning" });
    expect(normal[1]).toEqual({ label: "5h limit", value: "72% left · Resets in 2h", tone: "ok" });

    const critical = formatQuotaMetrics(
      { fiveHour: { usedPercent: 92, resetsAt: now + 45 * 60_000 }, weekly: { usedPercent: 50, resetsAt: now - 1000 } },
      now,
    );
    expect(critical).toHaveLength(1);
    expect(critical[0]).toEqual({ label: "5h limit", value: "8% left · Resets in 45m", tone: "danger" });
  });

  it("reads Claude quota cache symlink-safely and drops expired windows", async () => {
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state") } };
    const cachePath = claudeQuotaCachePath(host);
    const now = Date.UTC(2026, 11, 6, 10, 0, 0);

    await mkdir(join(dir, "state", "paseo-mux"), { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        fiveHour: { usedPercent: 34, resetsAt: now + 3600_000 },
        weekly: { usedPercent: 61, resetsAt: now + 86400_000 },
        updatedAt: new Date(now).toISOString(),
      }),
    );

    const read = await readClaudeQuotaCache(host, now);
    expect(read).toMatchObject({
      fiveHour: { usedPercent: 34, resetsAt: now + 3600_000 },
      weekly: { usedPercent: 61, resetsAt: now + 86400_000 },
    });

    // Symlink must be refused
    const outside = join(dir, "outside.json");
    await writeFile(outside, JSON.stringify({ fiveHour: { usedPercent: 99 } }));
    await rm(cachePath);
    await symlink(outside, cachePath);
    expect(await readClaudeQuotaCache(host, now)).toBeNull();
  });

  it("passively reads Codex latest rollout rate_limits without network calls", async () => {
    const codexHome = join(dir, ".codex");
    const dayDir = join(codexHome, "sessions", "2026", "12", "06");
    await mkdir(dayDir, { recursive: true });
    const now = Date.UTC(2026, 11, 6, 10, 0, 0);
    const reset5hSec = Math.floor((now + 3 * 3600_000) / 1000);
    const reset7dSec = Math.floor((now + 5 * 86400_000) / 1000);

    await writeFile(
      join(dayDir, "rollout-2026-12-06T09-00-00-abc.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "abc" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: new Date(now).toISOString(),
          payload: {
            type: "token_count",
            info: null,
            rate_limits: {
              primary: { used_percent: 42, window_minutes: 300, resets_at: reset5hSec },
              secondary: { used_percent: 17, window_minutes: 10080, resets_at: reset7dSec },
            },
          },
        }),
        "",
      ].join("\n"),
    );

    const quota = await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now);
    expect(quota).toEqual({
      fiveHour: { usedPercent: 42, resetsAt: reset5hSec * 1000 },
      weekly: { usedPercent: 17, resetsAt: reset7dSec * 1000 },
      updatedAt: new Date(now).toISOString(),
    });
  });

  it("reads only the tail window of large Codex rollout files via safe fd and rejects symlinks/FIFOs", async () => {
    const codexHome = join(dir, ".codex-tail");
    const dayDir = join(codexHome, "sessions", "2026", "12", "07");
    await mkdir(dayDir, { recursive: true });
    const now = Date.UTC(2026, 11, 7, 10, 0, 0);
    const reset5hSec = Math.floor((now + 3 * 3600_000) / 1000);
    const reset7dSec = Math.floor((now + 5 * 86400_000) / 1000);

    const earlyRateLine = JSON.stringify({
      type: "event_msg",
      timestamp: new Date(now - 60_000).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 11, window_minutes: 300, resets_at: reset5hSec },
        },
      },
    });
    // Use multi-byte UTF-8 filler so the tail cut lands mid-line / mid-character.
    const fillerLine = JSON.stringify({ type: "event_msg", payload: { type: "noise", text: "你好世界".repeat(250) } });
    const fillerCount = Math.ceil((MAX_ROLLOUT_TAIL_BYTES + 64 * 1024) / (Buffer.byteLength(fillerLine) + 1));
    const filler = Array.from({ length: fillerCount }, () => fillerLine).join("\n");

    const rolloutPath = join(dayDir, "rollout-2026-12-07T09-00-00-large.jsonl");

    // 1. rate_limits ONLY at offset 0 (> 256 KiB before EOF) -> NOT seen because only the tail is read.
    await writeFile(rolloutPath, `${earlyRateLine}\n${filler}\n`, "utf8");
    clearCodexQuotaCacheForTests();
    expect(await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now)).toBeNull();

    // 2. rate_limits appended to the tail of a > 300 KiB file -> found accurately across UTF-8 boundary.
    const tailRateLine = JSON.stringify({
      type: "event_msg",
      timestamp: new Date(now).toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 63, window_minutes: 300, resets_at: reset5hSec },
          secondary: { used_percent: 29, window_minutes: 10080, resets_at: reset7dSec },
        },
      },
    });
    await writeFile(rolloutPath, `${earlyRateLine}\n${filler}\n${tailRateLine}\n`, "utf8");
    clearCodexQuotaCacheForTests();
    expect(await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now)).toEqual({
      fiveHour: { usedPercent: 63, resetsAt: reset5hSec * 1000 },
      weekly: { usedPercent: 29, resetsAt: reset7dSec * 1000 },
      updatedAt: new Date(now).toISOString(),
    });

    // 2b. A window that starts exactly on a line boundary keeps that first whole line.
    const windowHead = `${tailRateLine}\n`;
    const windowRest = `${"y".repeat(MAX_ROLLOUT_TAIL_BYTES - Buffer.byteLength(windowHead) - 1)}\n`;
    await writeFile(rolloutPath, `${"x".repeat(100)}\n${windowHead}${windowRest}`, "utf8");
    clearCodexQuotaCacheForTests();
    expect(await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now)).toMatchObject({
      fiveHour: { usedPercent: 63, resetsAt: reset5hSec * 1000 },
    });

    // 3. Symlinked rollout file and FIFO are rejected cleanly without blocking.
    await rm(rolloutPath);
    const outside = join(dir, "outside-rollout.jsonl");
    await writeFile(outside, `${tailRateLine}\n`, "utf8");
    await symlink(outside, rolloutPath);
    clearCodexQuotaCacheForTests();
    expect(await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now)).toBeNull();

    await rm(rolloutPath);
    await execFileAsync("mkfifo", [rolloutPath]);
    clearCodexQuotaCacheForTests();
    expect(await readCodexLatestQuota({ home: dir, env: { CODEX_HOME: codexHome } }, now)).toBeNull();

    // 4. Claude quota cache also rejects a FIFO without blocking.
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state-fifo") } };
    const claudeCache = claudeQuotaCachePath(host);
    await mkdir(join(dir, "state-fifo", "paseo-mux"), { recursive: true });
    await execFileAsync("mkfifo", [claudeCache]);
    expect(await readClaudeQuotaCache(host, now)).toBeNull();
  });

  it("parses and caches manual Antigravity `/usage` output (never auto-invoked) and cleans up caches + statusLine on uninstall", async () => {
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state") } };
    const now = Date.UTC(2026, 11, 6, 10, 0, 0);
    const reset5h = new Date(now + 2 * 3600_000).toISOString();
    const reset7d = new Date(now + 4 * 86400_000).toISOString();

    const sampleJson = JSON.stringify({
      status: "ok",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude models",
              buckets: [
                { id: "b1", name: "5h", window: "5h", remaining_fraction: 0.72, reset_time: reset5h },
                { id: "b2", name: "Weekly", window: "weekly", remaining_fraction: 0.59, reset_time: reset7d },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageOutput(sampleJson, now);
    expect(parsed).toMatchObject({
      fiveHour: { usedPercent: 28, resetsAt: Date.parse(reset5h) },
      weekly: { usedPercent: 41, resetsAt: Date.parse(reset7d) },
    });

    const execAgy = vi.fn(async () => ({ stdout: sampleJson, stderr: "" }));
    await refreshAgyQuotaManual({ host, execAgy, nowMs: now });
    expect(execAgy).toHaveBeenCalledTimes(1);
    const cached = await readAgyQuotaCache(host, now);
    expect(cached).toMatchObject({ fiveHour: { usedPercent: 28 }, weekly: { usedPercent: 41 } });

    // Uninstall cleanup removes claude-quota.json, agy-quota.json, managed statusLine script, and statusLine key
    const claudeDir = join(dir, ".claude");
    const statusLinePath = join(claudeDir, "hooks", "paseo-mux-claude-statusline.sh");
    await mkdir(join(claudeDir, "hooks"), { recursive: true });
    await writeFile(statusLinePath, "#!/bin/sh\n# paseo-mux claude statusline hook\n");
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({ model: "opus", statusLine: { type: "command", command: statusLinePath } }, null, 2),
    );
    await writeFile(claudeQuotaCachePath(host), JSON.stringify({ fiveHour: { usedPercent: 10 } }));
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ plugins: {} }));

    const cleaned = cleanupHooksIfPluginRemoved({ home: dir, paseoHome, env: host.env });
    expect(cleaned.cleaned).toBe(true);
    expect(cleaned.removedFiles).toContain(statusLinePath);
    expect(cleaned.removedFiles).toContain(claudeQuotaCachePath(host));
    expect(cleaned.removedFiles).toContain(agyQuotaCachePath(host));
    const afterSettings = JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"));
    expect(afterSettings).toEqual({ model: "opus" });
  });

  it("MuxHarnessSession appends 5h & Weekly Quota metrics alongside Model/Context in session.metrics", async () => {
    const now = Date.now();
    const adapter = {
      ...makeFakeAdapter(),
      readQuota: async () => ({
        fiveHour: { usedPercent: 35, resetsAt: now + 3600_000 },
        weekly: { usedPercent: 80, resetsAt: now + 86400_000 },
      }),
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(
      "s-metrics-1",
      {
        harness: adapter.id,
        terminalId: "hc:t1",
        agentName: "demo",
        sessionRef: { kind: "id", value: "ref-1" },
        cwd: "/repo",
        submittedMessages: {},
      },
      {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({})),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (ev) => events.push(ev),
        negotiatedCapabilities: ["session.metrics"],
      },
    );

    try {
      session.publishSnapshotTelemetry({
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "idle",
        model: "anthropic/claude-opus-4-6",
        usage: { contextWindowUsedTokens: 50_000, contextWindowMaxTokens: 200_000 },
        extendsPrevious: () => true,
      });
      await vi.waitFor(() => {
        const metricsEvents = events.filter((e) => (e as { type: string }).type === "session.metrics");
        const last = metricsEvents.at(-1) as unknown as { metrics: Array<{ label: string; value: string; tone?: string }> } | undefined;
        expect(last?.metrics.some((m) => m.label === "5h limit" && m.tone === "ok")).toBe(true);
        expect(last?.metrics.some((m) => m.label === "Weekly limit" && m.tone === "warning")).toBe(true);
        expect(last?.metrics.some((m) => m.label === "Model")).toBe(true);
        expect(last?.metrics.some((m) => m.label === "Context")).toBe(true);
      });
    } finally {
      session.close();
    }
  });

  it("emits quotaEmptyHint when quota cache is empty and immediately replaces it with 5h/Weekly Quota on refreshQuotaMetrics()", async () => {
    const now = Date.now();
    let currentQuota: { fiveHour?: { usedPercent: number; resetsAt?: number }; weekly?: { usedPercent: number; resetsAt?: number } } | null = null;
    const adapter = {
      ...makeFakeAdapter(),
      readQuota: async () => currentQuota,
      quotaEmptyHint: "Run /refresh-quota",
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(
      "s-metrics-hint",
      {
        harness: adapter.id,
        terminalId: "hc:t11",
        agentName: "demo",
        sessionRef: { kind: "id", value: "ref-2" },
        cwd: "/repo",
        submittedMessages: {},
      },
      {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({})),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (ev) => events.push(ev),
        negotiatedCapabilities: ["session.metrics"],
      },
    );

    try {
      const snap = {
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "idle" as const,
        model: "gemini-4-neon-high",
        extendsPrevious: () => true,
      };
      session.state.snapshot = snap;
      session.publishSnapshotTelemetry(snap);

      // 1. Before manual refresh -> emits clean hint row
      await vi.waitFor(() => {
        const metricsEvents = events.filter((e) => (e as { type: string }).type === "session.metrics");
        const last = metricsEvents.at(-1) as unknown as { metrics: Array<{ label: string; value: string }> } | undefined;
        expect(last?.metrics).toContainEqual({ label: "Quota", value: "Run /refresh-quota" });
      });

      // 2. After manual refresh -> refreshQuotaMetrics() immediately pushes Weekly & 5h limit rows
      currentQuota = {
        fiveHour: { usedPercent: 22, resetsAt: now + 3600_000 },
        weekly: { usedPercent: 45, resetsAt: now + 86400_000 },
      };
      session.refreshQuotaMetrics();

      await vi.waitFor(() => {
        const metricsEvents = events.filter((e) => (e as { type: string }).type === "session.metrics");
        const last = metricsEvents.at(-1) as unknown as { metrics: Array<{ label: string; value: string }> } | undefined;
        expect(last?.metrics.some((m) => m.label === "Weekly limit")).toBe(true);
        expect(last?.metrics.some((m) => m.label === "5h limit")).toBe(true);
        expect(last?.metrics.some((m) => m.label === "Quota")).toBe(false);
        expect(last?.metrics.some((m) => m.label === "Refresh")).toBe(false);
      });
    } finally {
      session.close();
    }
  });

  it("keeps quotaRefreshHint beneath active quota rows for manual-refresh harnesses on both passive cache reads and explicit refreshes", async () => {
    const now = Date.now();
    let cached: { fiveHour?: { usedPercent: number; resetsAt?: number } } | null = {
      fiveHour: { usedPercent: 0 },
    };
    const adapter = {
      ...makeFakeAdapter(),
      readQuota: async () => cached,
      quotaEmptyHint: "Run /refresh-quota",
      quotaRefreshHint: "Run /refresh-quota",
    };
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(
      "s-metrics-refresh-hint",
      {
        harness: adapter.id,
        terminalId: "hc:t12",
        agentName: "demo",
        sessionRef: { kind: "id", value: "ref-refresh-hint" },
        cwd: "/repo",
        submittedMessages: {},
      },
      {
        adapter,
        listAgents: async () => [],
        request: mockBackendRequest(async () => ({})),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (ev) => events.push(ev),
        negotiatedCapabilities: ["session.metrics"],
      },
    );

    try {
      const snap = {
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "idle" as const,
        model: "gemini-4-neon",
        extendsPrevious: () => true,
      };
      session.state.snapshot = snap;
      session.publishSnapshotTelemetry(snap);

      // 1. Passive cached quota still displays the manual refresh hint beneath the window row.
      await vi.waitFor(() => {
        const last = events.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
          metrics: Array<{ label: string; value: string }>;
        } | undefined;
        expect(last?.metrics).toContainEqual({ label: "5h limit", value: "100% left", tone: "ok" });
        expect(last?.metrics).toContainEqual({ label: "Refresh", value: "Run /refresh-quota" });
        expect(last?.metrics.some((m) => m.label === "Quota")).toBe(false);
      });

      // 2. Explicit push via refreshQuotaMetrics(snapshot) also keeps the Refresh row.
      session.refreshQuotaMetrics(
        { fiveHour: { usedPercent: 12, resetsAt: now + 3600_000 } },
        { error: null },
      );
      const afterPush = events.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
        metrics: Array<{ label: string; value: string }>;
      };
      expect(afterPush.metrics).toContainEqual({ label: "Refresh", value: "Run /refresh-quota" });
      expect(afterPush.metrics.some((m) => m.label === "Quota")).toBe(false);

      // 3. When cache becomes empty, falls back to Quota empty hint without a duplicate Refresh row.
      cached = null;
      session.refreshQuotaMetrics();
      await vi.waitFor(() => {
        const last = events.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
          metrics: Array<{ label: string; value: string }>;
        } | undefined;
        expect(last?.metrics).toContainEqual({ label: "Quota", value: "Run /refresh-quota" });
        expect(last?.metrics.some((m) => m.label === "Refresh")).toBe(false);
      });
    } finally {
      session.close();
    }
  });

  it("matches Paseo antigravity-provider exact agy /usage JSON shape (past/epoch reset_time, multi-group, API-key/ERROR status, leading warning line)", async () => {
    const now = Date.parse("2026-12-06T08:25:00Z");
    // Exact shape captured from agy 1.5.21 in Paseo's antigravity-provider/server/usage.test.ts
    const realAgyJson = JSON.stringify({
      conversation_id: "",
      status: "SUCCESS",
      response: "",
      duration_seconds: 0,
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          description: "",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.9323641657829285,
                  reset_time: "2026-12-08T06:03:55Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.7691792845726013,
                  reset_time: "2026-12-01T11:03:55Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    // Must NOT drop gemini-5h despite past reset_time; must hide past/epoch resetsAt and preserve ALL model groups
    const parsed = parseAgyUsageOutput(`Warning: telemetry disabled\n${realAgyJson}\n`, now);
    expect(parsed).toEqual({
      fiveHour: { usedPercent: 23, label: "Gemini" },
      weekly: { usedPercent: 7, resetsAt: Date.parse("2026-12-08T06:03:55Z"), label: "Gemini" },
      groups: [
        {
          label: "Gemini",
          weekly: { usedPercent: 7, resetsAt: Date.parse("2026-12-08T06:03:55Z") },
          fiveHour: { usedPercent: 23 },
        },
        {
          label: "Claude & GPT",
          weekly: { usedPercent: 0 },
          fiveHour: { usedPercent: 0 },
        },
      ],
      updatedAt: new Date(now).toISOString(),
    });
    const rows = formatQuotaMetrics(parsed, now);
    expect(rows).toEqual([
      { label: "Gemini · Weekly", value: "93% left · Resets in 1d 21h", tone: "ok" },
      { label: "Gemini · 5h", value: "77% left", tone: "ok" },
      { label: "Claude & GPT · Weekly", value: "100% left", tone: "ok" },
      { label: "Claude & GPT · 5h", value: "100% left", tone: "ok" },
    ]);

    // Multi-group cache round-trip and expiry pruning
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state-multi") } };
    await refreshAgyQuotaManual({ host, execAgy: async () => ({ stdout: realAgyJson, stderr: "" }), nowMs: now });
    const cachedMulti = await readAgyQuotaCache(host, now);
    expect(cachedMulti?.groups).toEqual(parsed.groups);
    // Once Gemini's weekly resetsAt passes, it is pruned while untouched/non-expiring windows stay intact
    const afterWeeklyReset = Date.parse("2026-12-08T06:04:00Z");
    const cachedAfter = await readAgyQuotaCache(host, afterWeeklyReset);
    expect(cachedAfter?.groups).toEqual([
      { label: "Gemini", fiveHour: { usedPercent: 23 } },
      { label: "Claude & GPT", weekly: { usedPercent: 0 }, fiveHour: { usedPercent: 0 } },
    ]);

    // API key sign-in error normalized cleanly
    expect(() =>
      parseAgyUsageOutput(
        JSON.stringify({ status: "ERROR", error: "/usage is not supported when authenticated with GEMINI_API_KEY" }),
        now,
      ),
    ).toThrow("Antigravity reports quota only for Google sign-in");

    // Non-SUCCESS status surfaced cleanly
    expect(() =>
      parseAgyUsageOutput(JSON.stringify({ status: "ERROR", error: "Authentication required" }), now),
    ).toThrow("Authentication required");

    // All disabled buckets throws instead of silently caching empty snapshot
    expect(() =>
      parseAgyUsageOutput(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [{ name: "Gemini Models", buckets: [{ id: "d1", window: "5h", disabled: true, remaining_fraction: 1 }] }],
            },
          },
        }),
        now,
      ),
    ).toThrow("No active usage quota windows reported by Antigravity");
  });

  it("labels an unnamed Antigravity group so its windows still show when several groups are listed", () => {
    const now = Date.parse("2026-12-06T08:25:00Z");
    const bucket = (window: string, remaining: number) => ({ window, remaining_fraction: remaining, reset_time: "1970-01-01T00:00:00Z" });
    const parsed = parseAgyUsageOutput(JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [
        { name: "Gemini Models", buckets: [bucket("5h", 0.5)] },
        { name: "", buckets: [bucket("5h", 0.05)] },
        { name: "Claude and GPT models", buckets: [bucket("5h", 1)] },
      ] } },
    }), now);
    expect(parsed.groups?.map((group) => group.label)).toEqual(["Gemini", "Other", "Claude & GPT"]);
    expect(formatQuotaMetrics(parsed, now).map((row) => row.label)).toContain("Other · 5h");
    expect(formatQuotaMetrics(parsed, now).find((row) => row.label === "Other · 5h")).toEqual({
      label: "Other · 5h",
      value: "5% left",
      tone: "danger",
    });
  });

  it("resolveAgyBinary finds ~/.local/bin/agy fallback and buildAgyUsageEnv strips nested parent-agent ANTIGRAVITY_* env vars", async () => {
    const localBin = join(dir, ".local", "bin");
    const agyExe = join(localBin, "agy");
    await mkdir(localBin, { recursive: true });
    await writeFile(agyExe, "#!/bin/sh\nexit 0\n");
    await chmod(agyExe, 0o755);

    const resolved = await resolveAgyBinary({ home: dir, env: { PATH: "/nonexistent" } });
    expect(resolved).toBe(agyExe);

    const cleanEnv = buildAgyUsageEnv({
      home: dir,
      env: {
        PATH: "/usr/bin",
        ANTIGRAVITY_AGENT: "1",
        ANTIGRAVITY_CONVERSATION_ID: "parent-conv",
        ANTIGRAVITY_CSRF_TOKEN: "secret-csrf",
        ANTIGRAVITY_LS_ADDRESS: "localhost:36281",
        ANTIGRAVITY_LS_VERSION: "cli-1.5.25",
        ANTIGRAVITY_PROJECT_ID: "default-cli-project",
        ANTIGRAVITY_SOURCE_METADATA: "{}",
        ANTIGRAVITY_TRAJECTORY_ID: "traj-1",
        ANTIGRAVITY_HOME: "/custom/agy-home",
        ANTIGRAVITY_APP_DATA_DIR: "/custom/agy-data",
      },
    });
    expect(cleanEnv.ANTIGRAVITY_AGENT).toBeUndefined();
    expect(cleanEnv.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
    expect(cleanEnv.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined();
    expect(cleanEnv.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(cleanEnv.ANTIGRAVITY_HOME).toBe("/custom/agy-home");
    expect(cleanEnv.ANTIGRAVITY_APP_DATA_DIR).toBe("/custom/agy-data");
    expect(cleanEnv.PATH).toContain(localBin);
  });

  it("mux.quota.refresh-agy surfaces failures in session.metrics, enforces 60s server-side cooldown, and pushes quota immediately on success", async () => {
    // Start from the real clock: the RPC takes this injected clock, but the session prunes quota windows against Date.now(),
    // so a fixed date makes the weekly window expire once the real date passes it.
    let clockMs = Date.now();
    const openSessions = new OpenSessions();
    const agyEvents: ProviderEvent[] = [];
    const passiveEvents: ProviderEvent[] = [];

    const refreshAgyQuota = vi.fn();
    const agyTestAdapter = {
      ...makeFakeAdapter(),
      id: "agy-test",
      nativeKinds: ["agy-test"] as const,
      readQuota: async () => null,
      refreshQuota: refreshAgyQuota,
      legacyQuotaRefreshRpc: "mux.quota.refresh-agy",
      quotaEmptyHint: "Run /refresh-quota",
    };
    const passiveAdapter = {
      ...makeFakeAdapter(),
      id: "passive-test",
      nativeKinds: ["passive-test"] as const,
      readQuota: async () => ({ fiveHour: { usedPercent: 11, resetsAt: clockMs + 3600_000 } }),
    };

    const makeSession = (id: string, adapter: typeof agyTestAdapter | typeof passiveAdapter, events: ProviderEvent[]) => {
      const s = new MuxHarnessSession(
        id,
        {
          harness: adapter.id,
          terminalId: `hc:${id}`,
          agentName: id,
          sessionRef: { kind: "id", value: id },
          cwd: "/repo",
          submittedMessages: {},
        },
        {
          adapter,
          listAgents: async () => [],
          request: mockBackendRequest(async () => ({})),
          subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
          emit: (ev) => events.push(ev),
          negotiatedCapabilities: ["session.metrics"],
        },
      );
      s.state.snapshot = {
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "idle",
        model: "gemini-4-neon-high",
        extendsPrevious: () => true,
      };
      return s;
    };

    const agySession = makeSession("s-agy", agyTestAdapter, agyEvents);
    const passiveSession = makeSession("s-passive", passiveAdapter, passiveEvents);
    openSessions.add(agySession);
    openSessions.add(passiveSession);

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: "/tmp/unused",
        readSettings: async () => ({
          piEnabled: true,
        }),
        connect: async () => ({ version: "0.9.5" }),
        harnesses: [agyTestAdapter, passiveAdapter],
        openSessions,
        now: () => clockMs,
      },
    );

    try {
      const invoke = handlers.get("mux.quota.refresh-agy")!;

      // 1. Failure surfaces concise warning row in session.metrics AND rejects RPC
      refreshAgyQuota.mockRejectedValueOnce(new Error("Authentication required"));
      await expect(invoke({}, {})).rejects.toThrow("Authentication required");
      expect(refreshAgyQuota).toHaveBeenCalledTimes(1);
      const lastErrMetrics = agyEvents.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
        metrics: Array<{ label: string; value: string; tone?: string }>;
      };
      expect(lastErrMetrics.metrics).toContainEqual({
        label: "Quota",
        value: "Refresh failed: Authentication required",
        tone: "warning",
      });
      // Non-manual-quota session must remain untouched
      expect(passiveEvents).toHaveLength(0);

      // 2. Second tap within 60s is blocked by server-side cooldown (does NOT invoke agy again)
      clockMs += 15_000;
      await expect(invoke({}, {})).rejects.toThrow(/wait 45s/i);
      expect(refreshAgyQuota).toHaveBeenCalledTimes(1);

      // 3. After 60s elapses, next tap succeeds and immediately replaces error row with per-group Context Window quota rows
      clockMs += 45_000;
      const realNow = Date.now();
      refreshAgyQuota.mockResolvedValueOnce({
        fiveHour: { usedPercent: 23, label: "Gemini" },
        weekly: { usedPercent: 100, resetsAt: realNow + (18 * 60 + 4) * 60_000, label: "Claude & GPT" },
        groups: [
          {
            label: "Gemini",
            weekly: { usedPercent: 8, resetsAt: realNow + (5 * 24 + 9) * 3600_000 },
            fiveHour: { usedPercent: 12, resetsAt: realNow + 3600_000 },
          },
          {
            label: "Claude & GPT",
            weekly: { usedPercent: 100, resetsAt: realNow + (18 * 60 + 4) * 60_000 },
            fiveHour: { usedPercent: 0 },
          },
        ],
        updatedAt: new Date(realNow).toISOString(),
      });
      const result = await invoke({}, {});
      expect(result).toMatchObject({ fiveHour: { usedPercent: 23 }, weekly: { usedPercent: 100 } });
      expect(refreshAgyQuota).toHaveBeenCalledTimes(2);
      const lastOkMetrics = agyEvents.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
        metrics: Array<{ label: string; value: string; tone?: string }>;
      };
      expect(lastOkMetrics.metrics).toEqual(
        expect.arrayContaining([
          { label: "Gemini · Weekly", value: "92% left · Resets in 5d 9h", tone: "ok" },
          { label: "Gemini · 5h", value: "88% left · Resets in 1h", tone: "ok" },
          { label: "Claude & GPT · Weekly", value: "0% left · Resets in 18h 4m", tone: "danger" },
          { label: "Claude & GPT · 5h", value: "100% left", tone: "ok" },
        ]),
      );
      expect(lastOkMetrics.metrics.some((m) => m.label === "Quota")).toBe(false);

      // 4. Cooldown blocks another tap right after success without overwriting the valid quota rows
      clockMs += 10_000;
      await expect(invoke({}, {})).rejects.toThrow(/wait 50s/i);
      expect(refreshAgyQuota).toHaveBeenCalledTimes(2);
      const afterCooldownMetrics = agyEvents.filter((e) => (e as { type: string }).type === "session.metrics").at(-1) as unknown as {
        metrics: Array<{ label: string; value: string }>;
      };
      expect(afterCooldownMetrics.metrics.some((m) => m.label === "Gemini · Weekly")).toBe(true);
      expect(afterCooldownMetrics.metrics.some((m) => m.label === "Quota")).toBe(false);
    } finally {
      errSpy.mockRestore();
      stop();
      agySession.close();
      passiveSession.close();
    }
  });

  it("exposes optional quota capabilities and per-harness hints on claude, codex, agy, and pi adapters", () => {
    const host = { home: dir, env: { XDG_STATE_HOME: join(dir, "state") } };
    expect(agyAdapter.quotaCache?.path(host)).toBe(agyQuotaCachePath(host));
    expect(typeof agyAdapter.refreshQuota).toBe("function");
    expect(agyAdapter.legacyQuotaRefreshRpc).toBe("mux.quota.refresh-agy");
    expect(agyAdapter.quotaRefreshCooldownMs).toBe(60_000);
    expect(agyAdapter.quotaEmptyHint).toBe("Run /refresh-quota");
    expect(agyAdapter.quotaRefreshHint).toBe("Run /refresh-quota");

    expect(claudeAdapter.quotaCache?.path(host)).toBe(claudeQuotaCachePath(host));
    expect(claudeAdapter.refreshQuota).toBeUndefined();
    expect(claudeAdapter.quotaEmptyHint).toBe("Needs Hooks and a Pro/Max/Ultra plan");
    expect(claudeAdapter.quotaRefreshHint).toBeUndefined();

    expect(typeof codexAdapter.readQuota).toBe("function");
    expect(codexAdapter.refreshQuota).toBeUndefined();
    expect(codexAdapter.quotaEmptyHint).toBe("Run a turn (ChatGPT plan)");
    expect(codexAdapter.quotaRefreshHint).toBeUndefined();

    expect(piAdapter.readQuota).toBeUndefined();
    expect(piAdapter.quotaEmptyHint).toBeUndefined();
    expect(piAdapter.quotaRefreshHint).toBeUndefined();
  });

  it("mux.quota.refresh supports adapterId routing, per-adapter cooldown, in-flight dedup, adapter-scoped session notifications, and shared state with legacy alias", async () => {
    let clockMs = Date.now();
    const openSessions = new OpenSessions();
    const alphaEvents: ProviderEvent[] = [];
    const betaEvents: ProviderEvent[] = [];

    const refreshAlpha = vi.fn();
    const refreshBeta = vi.fn();

    const alphaAdapter = {
      ...makeFakeAdapter(),
      id: "alpha",
      label: "Alpha",
      nativeKinds: ["alpha"] as const,
      readQuota: async () => null,
      refreshQuota: refreshAlpha,
      quotaRefreshCooldownMs: 30_000,
      legacyQuotaRefreshRpc: "mux.quota.refresh-agy",
      quotaEmptyHint: "Refresh Alpha",
    };
    const betaAdapter = {
      ...makeFakeAdapter(),
      id: "beta",
      label: "Beta",
      nativeKinds: ["beta"] as const,
      readQuota: async () => null,
      refreshQuota: refreshBeta,
      quotaRefreshCooldownMs: 45_000,
      quotaEmptyHint: "Refresh Beta",
    };
    const passiveOnlyAdapter = {
      ...makeFakeAdapter(),
      id: "passive-only",
      label: "PassiveOnly",
      nativeKinds: ["passive-only"] as const,
      readQuota: async () => null,
    };

    const makeSession = (id: string, adapter: typeof alphaAdapter | typeof betaAdapter, events: ProviderEvent[]) => {
      const s = new MuxHarnessSession(
        id,
        {
          harness: adapter.id,
          terminalId: `hc:${id}`,
          agentName: id,
          sessionRef: { kind: "id", value: id },
          cwd: "/repo",
          submittedMessages: {},
        },
        {
          adapter,
          listAgents: async () => [],
          request: mockBackendRequest(async () => ({})),
          subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
          emit: (ev) => events.push(ev),
          negotiatedCapabilities: ["session.metrics"],
        },
      );
      s.state.snapshot = {
        items: [],
        timestamps: {},
        chainHead: null,
        chainIds: [],
        turnState: "idle",
        model: "test-model",
        extendsPrevious: () => true,
      };
      return s;
    };

    const alphaSession = makeSession("s-alpha", alphaAdapter, alphaEvents);
    const betaSession = makeSession("s-beta", betaAdapter, betaEvents);
    openSessions.add(alphaSession);
    openSessions.add(betaSession);

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { handlers.set(c.name, h); }) as never },
      {
        socketPath: "/tmp/unused",
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.5" }),
        harnesses: [alphaAdapter, betaAdapter, passiveOnlyAdapter],
        openSessions,
        now: () => clockMs,
      },
    );

    try {
      const refreshRpc = handlers.get("mux.quota.refresh")!;
      const legacyAliasRpc = handlers.get("mux.quota.refresh-agy")!;

      // 1. Unknown adapterId & unsupported adapter reject cleanly.
      await expect(refreshRpc({ adapterId: "does-not-exist" }, {})).rejects.toThrow(/Unknown harness adapter/i);
      await expect(refreshRpc({ adapterId: "passive-only" }, {})).rejects.toThrow(/does not support manual quota refresh/i);

      // 2. Omitting adapterId when multiple adapters support refresh rejects with guidance.
      await expect(refreshRpc({}, {})).rejects.toThrow(/Multiple harnesses support manual quota refresh/i);

      // 3. In-flight deduplication across generic RPC and legacy alias for the same adapter.
      let resolveInFlight!: (snap: { fiveHour: { usedPercent: number; resetsAt: number } }) => void;
      refreshAlpha.mockImplementationOnce(
        () => new Promise((resolve) => { resolveInFlight = resolve; }),
      );
      const p1 = refreshRpc({ adapterId: "alpha" }, {});
      const p2 = legacyAliasRpc({}, {});
      expect(refreshAlpha).toHaveBeenCalledTimes(1);

      const snapAlpha = { fiveHour: { usedPercent: 25, resetsAt: Date.now() + 3600_000 } };
      resolveInFlight(snapAlpha);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(snapAlpha);
      expect(r2).toEqual(snapAlpha);

      // Only alpha's session was notified — beta's session (even though it also has quotaEmptyHint!) stayed untouched.
      expect(alphaEvents.some((e) => (e as { type: string }).type === "session.metrics")).toBe(true);
      expect(betaEvents).toHaveLength(0);

      // 4. Alpha's 30s cooldown blocks BOTH generic RPC and legacy alias for alpha, but does NOT block beta.
      clockMs += 10_000;
      await expect(refreshRpc({ adapterId: "alpha" }, {})).rejects.toThrow(/wait 20s/i);
      await expect(legacyAliasRpc({}, {})).rejects.toThrow(/wait 20s/i);

      const snapBeta = { weekly: { usedPercent: 40, resetsAt: Date.now() + 86400_000 } };
      refreshBeta.mockResolvedValueOnce(snapBeta);
      await expect(refreshRpc({ adapterId: "beta" }, {})).resolves.toEqual(snapBeta);
      expect(refreshBeta).toHaveBeenCalledTimes(1);
      expect(betaEvents.some((e) => (e as { type: string }).type === "session.metrics")).toBe(true);

      // 5. After alpha's 30s cooldown elapses, alpha can refresh again while beta is still within its 45s cooldown.
      clockMs += 20_000;
      const snapAlpha2 = { fiveHour: { usedPercent: 30, resetsAt: Date.now() + 3600_000 } };
      refreshAlpha.mockResolvedValueOnce(snapAlpha2);
      await expect(refreshRpc({ adapterId: "alpha" }, {})).resolves.toEqual(snapAlpha2);
      expect(refreshAlpha).toHaveBeenCalledTimes(2);
      await expect(refreshRpc({ adapterId: "beta" }, {})).rejects.toThrow(/wait 25s/i);
    } finally {
      errSpy.mockRestore();
      stop();
      alphaSession.close();
      betaSession.close();
    }
  });

  it("mux.quota.refresh resolves single refreshable adapter when adapterId is omitted, and fails cleanly when none exist", async () => {
    const refreshSingle = vi.fn(async () => ({ fiveHour: { usedPercent: 15, resetsAt: Date.now() + 3600_000 } }));
    const singleAdapter = {
      ...makeFakeAdapter(),
      id: "solo",
      nativeKinds: ["solo"] as const,
      refreshQuota: refreshSingle,
    };
    const passiveAdapter = {
      ...makeFakeAdapter(),
      id: "passive",
      nativeKinds: ["passive"] as const,
    };

    const singleHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stopSingle = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { singleHandlers.set(c.name, h); }) as never },
      {
        socketPath: "/tmp/unused",
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.5" }),
        harnesses: [passiveAdapter, singleAdapter],
      },
    );

    const noneHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stopNone = registerSocketRpcs(
      { handle: ((c: { name: string }, h: (i: unknown, x: unknown) => Promise<unknown>) => { noneHandlers.set(c.name, h); }) as never },
      {
        socketPath: "/tmp/unused",
        readSettings: async () => ({ piEnabled: true }),
        connect: async () => ({ version: "0.9.5" }),
        harnesses: [passiveAdapter],
      },
    );

    try {
      const res = await singleHandlers.get("mux.quota.refresh")!({}, {});
      expect(res).toMatchObject({ fiveHour: { usedPercent: 15 } });
      expect(refreshSingle).toHaveBeenCalledTimes(1);

      // Legacy alias rejects when no adapter declares `legacyQuotaRefreshRpc`
      await expect(singleHandlers.get("mux.quota.refresh-agy")!({}, {})).rejects.toThrow(
        /No harness supporting manual quota refresh is registered/i,
      );

      // Generic RPC rejects when no registered adapter implements `refreshQuota`
      await expect(noneHandlers.get("mux.quota.refresh")!({}, {})).rejects.toThrow(
        /No registered harness supports manual quota refresh/i,
      );
    } finally {
      stopSingle();
      stopNone();
    }
  });
});
