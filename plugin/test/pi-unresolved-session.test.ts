import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderPrompt, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import {
  CODEX_NO_LIVE_CHANNEL_DESCRIPTION,
  CODEX_UNRESOLVED_SESSION_TITLE,
} from "../server/harness/codex/session-prediction.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { clearPiCompanionStatusCache } from "../server/harness/pi/companion-install.js";
import { COMPANION_SOURCE } from "../server/harness/pi/companion-source.js";
import {
  PI_NO_SESSION_DESCRIPTION,
  PI_NO_SESSION_NOTICE,
  PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION,
  PI_UNRESOLVED_SESSION_NOTICE,
  PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION,
  PI_UNRESOLVED_SESSION_TITLE,
  PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION,
  predictPiUnresolvableSessionRef,
} from "../server/harness/pi/session-prediction.js";
import { MuxHarnessSession } from "../server/session.js";
import { PI_COMPANION_MARKER, PI_COMPANION_NAME, PI_HOOK_EXT_NAME } from "../shared/persisted-names.js";
import { mockBackendRequest } from "./fake-backend.js";

const PID = process.pid;
const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work/pi-project",
  env: { PASEO_AGENT_ID: "paseo-pi-502" },
  mcpServers: {},
  settings: {},
  persist: true,
};

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];
const chmodRestores: Array<{ target: string; mode: number }> = [];
const savedXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const entry of chmodRestores.splice(0).reverse()) {
    await chmod(entry.target, entry.mode).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
  if (savedXdgRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = savedXdgRuntimeDir;
  clearPiCompanionStatusCache();
  vi.restoreAllMocks();
});

async function makeTempDir(prefix = "pi-unresolved-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

function capsWith(liveSessionRef?: boolean, remoteIdentity = false): BackendCapabilities {
  return {
    closePane: true,
    processIdentity: { local: true, remote: remoteIdentity },
    guardedWrite: "best-effort",
    terminalAttach: true,
    ansiScreenRead: true,
    ...(liveSessionRef !== undefined ? { liveSessionRef } : {}),
  };
}

function makePiAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "rex:block:1",
    name: "pi-demo",
    agent: "pi",
    title: "Pi Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "pi",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    workspace_id: "rex:ws:1",
    tab_id: "rex:tab:1",
    pane_id: "rex:block:1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: BASE_CONFIG.cwd,
    foreground_cwd: BASE_CONFIG.cwd,
    revision: 0,
    ...overrides,
  };
}

function piProcessInfo(paneId: string, pid: number, argv: string[] = ["pi"]): PaneProcessInfo {
  return {
    pane_id: paneId,
    foreground_process_group_id: pid,
    tty: "/dev/ttys099",
    foreground_processes: [{ pid, name: "pi", argv }],
  };
}

function textPrompt(clientMessageId: string, text: string): ProviderPrompt {
  return {
    clientMessageId,
    delivery: "auto",
    input: { type: "message", content: [{ type: "text", text }] },
  };
}

function piHeaderLine(id: string, cwd: string): string {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-20T00:00:00.000Z", cwd });
}

function piUserLine(id: string, parentId: string | null, text: string): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-20T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

function piAssistantLine(id: string, parentId: string, text: string): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-20T00:00:02.000Z",
    message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
  });
}

function noticesOf(events: ProviderEvent[]) {
  return events.filter((e): e is Extract<ProviderEvent, { type: "session.notice" }> => e.type === "session.notice");
}

function unresolvedNoticesOf(events: ProviderEvent[]) {
  return noticesOf(events).filter((e) => e.notice.id === "unresolved-session-ref");
}

function createPiSession(options: {
  agent?: AgentInfo;
  argv?: string[];
  capabilities?: BackendCapabilities;
  host?: { home: string; env: Readonly<NodeJS.ProcessEnv> };
  remoteIdentity?: { supported: boolean; remote: boolean; host: string; pid: number; instanceId: string; tty?: string | null };
}) {
  let currentAgent = options.agent ?? makePiAgent();
  const argv = options.argv ?? ["pi"];
  const events: ProviderEvent[] = [];
  const promptCalls: Array<{ text: string; expectedPid?: number }> = [];

  const session = new MuxHarnessSession("s-pi-502", bindingOf(currentAgent, piAdapter), {
    adapter: piAdapter,
    ...(options.capabilities ? { capabilities: () => options.capabilities! } : {}),
    ...(options.host ? { host: options.host } : {}),
    listAgents: async () => [structuredClone(currentAgent)],
    request: mockBackendRequest(async (method, params) => {
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: piProcessInfo(currentAgent.pane_id, PID, argv) };
      }
      if (method === "pane.process_identity" && options.remoteIdentity) {
        return { type: "pane_process_identity", ...options.remoteIdentity };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: currentAgent.pane_id, text: "────────────────\n\n────────────────" } };
      }
      if (method === "agent.prompt") {
        promptCalls.push({
          text: String(params?.text ?? ""),
          expectedPid: typeof params?.expected_pid === "number" ? params.expected_pid : undefined,
        });
        return { type: "agent_prompted", agent: structuredClone(currentAgent) };
      }
      return { type: "ok" };
    }),
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(event),
    bindHistoryDelayMs: 0,
  });
  sessions.push(session);

  return {
    session,
    events,
    promptCalls,
    setAgent: (next: AgentInfo) => {
      currentAgent = next;
    },
  };
}

describe("predictPiUnresolvableSessionRef (unit)", () => {
  it("returns PI_NO_SESSION_NOTICE for --no-session across all backends (including remote) without reading local disk", async () => {
    let hostTouched = false;
    const poisonedHost = {
      get home(): string {
        hostTouched = true;
        return "/should-never-be-read";
      },
      env: {},
    };

    const argvs: string[][] = [
      ["pi", "--no-session"],
      ["/opt/homebrew/bin/pi", "--model", "claude-sonnet", "--no-session"],
      ["node", "--no-warnings", "/opt/pi/dist/cli.js", "--no-session"],
      ["nodejs", "/opt/pi/cli.js", "--no-session"],
      ["bun", "/opt/pi/cli.js", "--no-session"],
      ["env", "FOO=1", "pi", "--no-session"],
      ["env", "PI_CODING_AGENT_DIR=/custom/dir", "pi", "--no-session"],
      ["env", "-i", "pi", "--no-session"],
    ];

    for (const argv of argvs) {
      for (const caps of [capsWith(false), capsWith(true), capsWith(undefined), undefined]) {
        for (const isRemote of [false, true]) {
          expect(await predictPiUnresolvableSessionRef(argv, caps, { isRemote, host: poisonedHost })).toEqual({
            unresolvable: true,
            notice: PI_NO_SESSION_NOTICE,
          });
        }
      }
    }
    expect(hostTouched).toBe(false);
  });

  it("does NOT treat --no-session after -- or as a flag value as --no-session", async () => {
    const dir = await makeTempDir();
    const host = { home: dir, env: {} };

    for (const argv of [
      ["pi", "--", "--no-session"],
      ["pi", "--name", "--no-session"],
      ["pi", "-n", "--no-session"],
      ["pi", "--system-prompt", "--no-session"],
    ]) {
      // On liveSessionRef: true (local herdr-core), should return false (NOT PI_NO_SESSION_NOTICE).
      expect(await predictPiUnresolvableSessionRef(argv, capsWith(true), { isRemote: false, host })).toBe(false);
    }
  });

  it("returns 'unknown' for remote panes without reading local disk", async () => {
    let hostTouched = false;
    const poisonedHost = {
      get home(): string {
        hostTouched = true;
        return "/should-never-be-read";
      },
      env: {},
    };

    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: true, host: poisonedHost })).toBe("unknown");
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(true), { isRemote: true, host: poisonedHost })).toBe("unknown");
    expect(hostTouched).toBe(false);
  });

  it("returns 'unknown' when capabilities or liveSessionRef is missing, and false when liveSessionRef is true", async () => {
    const dir = await makeTempDir();
    const host = { home: dir, env: {} };

    expect(await predictPiUnresolvableSessionRef(["pi"], undefined, { isRemote: false, host })).toBe("unknown");
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(undefined), { isRemote: false, host })).toBe("unknown");
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(true), { isRemote: false, host })).toBe(false);
    expect(await predictPiUnresolvableSessionRef(["node", "/opt/pi/cli.js"], capsWith(true), { isRemote: false, host })).toBe(false);
  });

  it("returns 'unknown' on liveSessionRef: false for empty argv, env overrides, relative --agent-dir, --session/-s, --extension/-e, or aborted signal", async () => {
    const dir = await makeTempDir();
    const host = { home: dir, env: {} };

    const unknownArgvs: string[][] = [
      [],
      ["env"],
      ["node"],
      ["env", "-S", "pi"],
      ["env", "-i", "pi"],
      ["env", "-", "pi"],
      ["env", "-u", "PI_CODING_AGENT_DIR", "pi"],
      ["env", "--unset=PI_CODING_AGENT_DIR", "pi"],
      ["env", "PI_CODING_AGENT_DIR=/custom/pi", "pi"],
      ["env", "HOME=/other/home", "pi"],
      ["env", "-u", "HOME", "pi"],
      ["pi", "--agent-dir", "./relative-agent"],
      ["pi", "--agent-dir=relative-agent"],
      ["pi", "--agent-dir"],
      ["pi", "--agent-dir="],
      ["pi", "--session", "/tmp/foo.jsonl"],
      ["pi", "--session=/tmp/foo.jsonl"],
      ["pi", "-s", "abc12345"],
      ["pi", "-s=abc12345"],
      ["pi", "-sabc12345"],
      ["pi", "--extension", "/tmp/ext.ts"],
      ["pi", "--extension=/tmp/ext.ts"],
      ["pi", "-e", "/tmp/ext.ts"],
      ["pi", "-e=/tmp/ext.ts"],
      ["pi", "-e/tmp/ext.ts"],
    ];

    for (const argv of unknownArgvs) {
      expect(await predictPiUnresolvableSessionRef(argv, capsWith(false), { isRemote: false, host }), JSON.stringify(argv)).toBe("unknown");
    }

    // Relative PI_CODING_AGENT_DIR in env also returns "unknown".
    expect(
      await predictPiUnresolvableSessionRef(["pi"], capsWith(false), {
        isRemote: false,
        host: { home: dir, env: { PI_CODING_AGENT_DIR: "./rel-pi" } },
      }),
    ).toBe("unknown");

    // Aborted signal returns "unknown".
    const ac = new AbortController();
    ac.abort();
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host, signal: ac.signal })).toBe("unknown");
  });

  it("tailors the open-time notice to companion state (missing, foreign, outdated, current) when session hook is absent", async () => {
    const dir = await makeTempDir();
    const extDir = path.join(dir, ".pi", "agent", "extensions");
    const host = { home: dir, env: {} };

    // 1. Missing extensions dir -> ENOENT -> install notice (also works through unrelated env wrapper).
    for (const argv of [["pi"], ["env", "FOO=bar", "pi"], ["node", "/opt/pi/cli.js"]]) {
      expect(await predictPiUnresolvableSessionRef(argv, capsWith(false), { isRemote: false, host })).toEqual({
        unresolvable: true,
        notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION },
      });
    }

    // 2. Foreign file at companion path -> install notice.
    await mkdir(extDir, { recursive: true });
    const companionPath = path.join(extDir, PI_COMPANION_NAME);
    await writeFile(companionPath, "// some unrelated file\n");
    clearPiCompanionStatusCache();
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toEqual({
      unresolvable: true,
      notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION },
    });

    // 3. Outdated companion (marker present, stale contents) -> update notice.
    await writeFile(companionPath, `${PI_COMPANION_MARKER}\n// old version\n`);
    clearPiCompanionStatusCache();
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toEqual({
      unresolvable: true,
      notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION },
    });

    // 4. Current companion on disk (not loaded in this Pi process) -> reload notice.
    await writeFile(companionPath, COMPANION_SOURCE);
    clearPiCompanionStatusCache();
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toEqual({
      unresolvable: true,
      notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION },
    });

    // 5. Explicit absolute --agent-dir inspects that custom directory for hook and companion.
    const customAgentDir = path.join(dir, "custom-pi");
    await mkdir(path.join(customAgentDir, "extensions"), { recursive: true });
    await writeFile(path.join(customAgentDir, "extensions", PI_COMPANION_NAME), `${PI_COMPANION_MARKER}\n// old\n`);
    clearPiCompanionStatusCache();
    expect(
      await predictPiUnresolvableSessionRef(["pi", "--agent-dir", customAgentDir], capsWith(false), { isRemote: false, host }),
    ).toEqual({
      unresolvable: true,
      notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION },
    });
  });

  it("returns 'unknown' when session hook exists on disk (file or symlink) or lstat fails with non-ENOENT error", async () => {
    const dir = await makeTempDir();
    const extDir = path.join(dir, ".pi", "agent", "extensions");
    await mkdir(extDir, { recursive: true });
    const hookPath = path.join(extDir, PI_HOOK_EXT_NAME);
    const host = { home: dir, env: {} };

    // Regular hook file present -> "unknown" (defer to post-turn fallback).
    await writeFile(hookPath, "// hook\n");
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toBe("unknown");

    // Symlink at hook path -> lstat succeeds -> "unknown".
    await rm(hookPath);
    await symlink("/nonexistent/target", hookPath);
    expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toBe("unknown");
    await rm(hookPath);

    // ENOTDIR (extensions path is a regular file, not a dir) -> hook deterministically absent -> unresolvable.
    const fileHostDir = await makeTempDir();
    await mkdir(path.join(fileHostDir, ".pi", "agent"), { recursive: true });
    await writeFile(path.join(fileHostDir, ".pi", "agent", "extensions"), "not a dir");
    expect(
      await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host: { home: fileHostDir, env: {} } }),
    ).toEqual({
      unresolvable: true,
      notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION },
    });

    // Non-ENOENT FS error (EACCES on extensions dir) -> "unknown" (never throws).
    if (process.getuid?.() !== 0) {
      await chmod(extDir, 0o000);
      chmodRestores.push({ target: extDir, mode: 0o755 });
      expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toBe("unknown");
      await chmod(extDir, 0o755);

      // Unreadable companion file inside readable extensions dir -> falls back safely to install notice.
      const unreadableCompanion = path.join(extDir, PI_COMPANION_NAME);
      await writeFile(unreadableCompanion, COMPANION_SOURCE);
      await chmod(unreadableCompanion, 0o000);
      chmodRestores.push({ target: unreadableCompanion, mode: 0o644 });
      clearPiCompanionStatusCache();
      expect(await predictPiUnresolvableSessionRef(["pi"], capsWith(false), { isRemote: false, host })).toEqual({
        unresolvable: true,
        notice: { title: PI_UNRESOLVED_SESSION_TITLE, description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION },
      });
    }
  });
});

describe("Pi unresolved-session-ref session lifecycle (#502)", () => {
  it("emits unresolved-session-ref alongside degraded-input at open on tmux/Rex (liveSessionRef: false), stays active, accepts prompts, and does NOT duplicate after Turn 1", async () => {
    const dir = await makeTempDir();
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    const { session, events, promptCalls, setAgent } = createPiSession({
      agent: makePiAgent({ terminal_id: "rex:block:1", pane_id: "rex:block:1", agent_session: null }),
      capabilities: capsWith(false),
      host: { home: dir, env: {} },
    });

    await session.open(BASE_CONFIG, "skip");

    // Stays active (NOT frozen) and emits BOTH degraded-input (unchanged copy) and unresolved-session-ref.
    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.sessionRef).toBeNull();

    const degradedNotices = noticesOf(events).filter((e) => e.notice.id === "degraded-input");
    expect(degradedNotices).toHaveLength(1);
    expect(degradedNotices[0]!.notice.title).toBe("Pi input companion is not active (degraded fallback)");

    const openUnresolved = unresolvedNoticesOf(events).filter((e) => !e.notice.dismissed);
    expect(openUnresolved).toHaveLength(1);
    expect(openUnresolved[0]!.notice).toEqual({
      id: "unresolved-session-ref",
      severity: "warning",
      title: PI_UNRESOLVED_SESSION_TITLE,
      description: PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION,
    });

    // Prompt still runs via degraded fallback.
    await session.prompt(textPrompt("c-rex-1", "hello from paseo"));
    expect(promptCalls).toEqual([{ text: "hello from paseo", expectedPid: PID }]);
    expect(events.some((e) => e.type === "session.prompt_result" && e.result.type === "turn")).toBe(true);

    // Turn 1 completes with sessionRef still null -> must NOT emit a duplicate unresolved-session-ref notice.
    setAgent(makePiAgent({ agent_status: "working", state_change_seq: 2, completion_seq: 0, agent_session: null }));
    await session.live.reconcile();
    setAgent(makePiAgent({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: null }));
    await session.live.reconcile();

    expect(unresolvedNoticesOf(events).filter((e) => !e.notice.dismissed)).toHaveLength(1);
  });

  it("uses outdated/current companion wording at open on liveSessionRef: false", async () => {
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    for (const [label, content, expectedDesc] of [
      ["outdated", `${PI_COMPANION_MARKER}\n// stale\n`, PI_UNRESOLVED_SESSION_UPDATE_DESCRIPTION],
      ["current", COMPANION_SOURCE, PI_UNRESOLVED_SESSION_RELOAD_DESCRIPTION],
    ] as const) {
      const dir = await makeTempDir(`pi-${label}-`);
      const extDir = path.join(dir, ".pi", "agent", "extensions");
      await mkdir(extDir, { recursive: true });
      await writeFile(path.join(extDir, PI_COMPANION_NAME), content);
      clearPiCompanionStatusCache();

      const { session, events } = createPiSession({
        agent: makePiAgent({ terminal_id: "tmux:%1", pane_id: "tmux:%1", agent_session: null }),
        capabilities: capsWith(false),
        host: { home: dir, env: {} },
      });

      await session.open(BASE_CONFIG, "skip");
      const openUnresolved = unresolvedNoticesOf(events).filter((e) => !e.notice.dismissed);
      expect(openUnresolved, label).toHaveLength(1);
      expect(openUnresolved[0]!.notice.description, label).toBe(expectedDesc);
    }
  });

  it("stays quiet at Turn 0 on local herdr-core (liveSessionRef: true), resolves cleanly if Turn 1 reports a ref, and falls back after Turn 1 if still null", async () => {
    const dir = await makeTempDir();
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    // Case A: Turn 1 resolves sessionRef (simulating OSC 7577 on herdr-core) -> never warns.
    const sessionFile = path.join(dir, "2026-12-20_turn1-hc.jsonl");
    const a = createPiSession({
      agent: makePiAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent_session: null }),
      capabilities: capsWith(true),
      host: { home: dir, env: {} },
    });
    await a.session.open(BASE_CONFIG, "skip");
    expect(unresolvedNoticesOf(a.events)).toHaveLength(0);

    await a.session.prompt(textPrompt("c-hc-1", "hi hc"));
    await writeFile(
      sessionFile,
      [
        piHeaderLine("turn1-hc", BASE_CONFIG.cwd),
        piUserLine("u1", null, "hi hc"),
        piAssistantLine("a1", "u1", "reply hc"),
      ].join("\n") + "\n",
    );
    a.setAgent(
      makePiAgent({
        terminal_id: "hc:t1",
        pane_id: "hc:t1",
        agent_session: { source: "hc:pi", agent: "pi", kind: "path", value: sessionFile },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      }),
    );
    await a.session.live.reconcile();
    expect(unresolvedNoticesOf(a.events)).toHaveLength(0);
    expect(a.events.some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text === "reply hc")).toBe(true);

    // Case B: Turn 1 completes with sessionRef still null -> emits PI_UNRESOLVED_SESSION_NOTICE once, never duplicates on Turn 2.
    const b = createPiSession({
      agent: makePiAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_session: null }),
      capabilities: capsWith(true),
      host: { home: dir, env: {} },
    });
    await b.session.open(BASE_CONFIG, "skip");
    expect(unresolvedNoticesOf(b.events)).toHaveLength(0);

    await b.session.prompt(textPrompt("c-hc-2", "first"));
    b.setAgent(makePiAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_status: "working", state_change_seq: 2, completion_seq: 0 }));
    await b.session.live.reconcile();
    b.setAgent(makePiAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_status: "idle", state_change_seq: 3, completion_seq: 1 }));
    await b.session.live.reconcile();

    const afterTurn1 = unresolvedNoticesOf(b.events).filter((e) => !e.notice.dismissed);
    expect(afterTurn1).toHaveLength(1);
    expect(afterTurn1[0]!.notice).toEqual({
      id: "unresolved-session-ref",
      severity: "warning",
      ...PI_UNRESOLVED_SESSION_NOTICE,
    });

    // Turn 2 completes still null -> no duplicate notice.
    await b.session.prompt(textPrompt("c-hc-3", "second"));
    b.setAgent(makePiAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_status: "working", state_change_seq: 4, completion_seq: 1 }));
    await b.session.live.reconcile();
    b.setAgent(makePiAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_status: "idle", state_change_seq: 5, completion_seq: 2 }));
    await b.session.live.reconcile();
    expect(unresolvedNoticesOf(b.events).filter((e) => !e.notice.dismissed)).toHaveLength(1);
  });

  it("auto-dismisses unresolved-session-ref and recovers zero-duplicate history on late sessionRef adoption while keeping degraded-input", async () => {
    const dir = await makeTempDir();
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    const sessionFile = path.join(dir, "2026-12-20_late-adopt.jsonl");
    const { session, events, setAgent } = createPiSession({
      agent: makePiAgent({ terminal_id: "tmux:%5", pane_id: "tmux:%5", agent_session: null }),
      capabilities: capsWith(false),
      host: { home: dir, env: {} },
    });

    await session.open(BASE_CONFIG, "skip");
    expect(unresolvedNoticesOf(events).filter((e) => !e.notice.dismissed)).toHaveLength(1);

    // Send a prompt while sessionRef is null; turn settles in status mode.
    await session.prompt(textPrompt("c-late-1", "hello late ref"));
    setAgent(makePiAgent({ terminal_id: "tmux:%5", pane_id: "tmux:%5", agent_status: "idle", state_change_seq: 2, completion_seq: 1, agent_session: null }));
    await session.live.reconcile();
    expect(session.state.tracker.activeTurn).toBeNull();
    expect(session.state.reader).toBeNull();

    // Late sessionRef arrives (e.g., session hook loaded via /reload without companion -> same backend: instanceId).
    await writeFile(
      sessionFile,
      [
        piHeaderLine("late-adopt", BASE_CONFIG.cwd),
        piUserLine("u1", null, "hello late ref"),
        piAssistantLine("a1", "u1", "late reply"),
      ].join("\n") + "\n",
    );
    setAgent(
      makePiAgent({
        terminal_id: "tmux:%5",
        pane_id: "tmux:%5",
        agent_session: { source: "tmux:pi", agent: "pi", kind: "path", value: sessionFile },
        agent_status: "idle",
        state_change_seq: 2,
        completion_seq: 1,
      }),
    );
    await session.live.reconcile();

    expect(session.state.outcome).toBe("active");
    expect(session.state.binding.sessionRef).toEqual({ kind: "path", value: sessionFile });
    expect(session.state.reader).not.toBeNull();
    expect(session.state.tracker.evidenceMode).toBe("transcript");

    // unresolved-session-ref auto-dismissed; degraded-input NOT dismissed.
    const dismissedUnresolved = unresolvedNoticesOf(events).filter((e) => e.notice.dismissed === true);
    expect(dismissedUnresolved).toHaveLength(1);
    expect(dismissedUnresolved[0]!.notice.title).toBe(PI_UNRESOLVED_SESSION_TITLE);
    expect(noticesOf(events).filter((e) => e.notice.id === "degraded-input" && e.notice.dismissed === true)).toHaveLength(0);

    // Zero-duplicate user bubble (correlated with clientMessageId) + assistant reply recovered.
    const userItems = events.filter((e) => e.type === "timeline.item" && e.item.type === "user_message");
    const assistantItems = events.filter((e) => e.type === "timeline.item" && e.item.type === "assistant_message");
    expect(userItems).toHaveLength(1);
    expect(userItems[0]!.type === "timeline.item" && userItems[0]!.item.type === "user_message" ? userItems[0]!.item.clientMessageId : null).toBe("c-late-1");
    expect(assistantItems).toHaveLength(1);
    expect(assistantItems[0]!.type === "timeline.item" && assistantItems[0]!.item.type === "assistant_message" ? assistantItems[0]!.item.text : null).toBe("late reply");
  });

  it("emits PI_NO_SESSION_NOTICE on open for --no-session even on herdr-core (liveSessionRef: true)", async () => {
    const dir = await makeTempDir();
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    const { session, events } = createPiSession({
      agent: makePiAgent({ terminal_id: "hc:t-nosess", pane_id: "hc:t-nosess", agent_session: null }),
      argv: ["pi", "--no-session"],
      capabilities: capsWith(true),
      host: { home: dir, env: {} },
    });

    await session.open(BASE_CONFIG, "skip");
    expect(session.state.outcome).toBe("active");
    const openUnresolved = unresolvedNoticesOf(events).filter((e) => !e.notice.dismissed);
    expect(openUnresolved).toHaveLength(1);
    expect(openUnresolved[0]!.notice).toEqual({
      id: "unresolved-session-ref",
      severity: "warning",
      title: PI_UNRESOLVED_SESSION_TITLE,
      description: PI_NO_SESSION_DESCRIPTION,
    });
  });

  it("defers open-time notice on remote panes (without reading local disk) and on FS read errors (never freezing), then emits fallback after Turn 1", async () => {
    const emptySock = await makeTempDir("pi-sock-");
    process.env.XDG_RUNTIME_DIR = emptySock;

    // 1. Remote pane -> predicts "unknown" with isRemote: true (no open-time notice even though local hook is absent),
    // then emits post-Turn-1 fallback.
    const remoteHostDir = await makeTempDir("pi-remote-local-empty-");
    const predictSpy = vi.spyOn(piAdapter, "predictUnresolvableSessionRef");
    const remote = createPiSession({
      agent: makePiAgent({ terminal_id: "hc:box/t1", pane_id: "hc:box/t1", agent_session: null }),
      capabilities: capsWith(false, true),
      host: { home: remoteHostDir, env: {} },
      remoteIdentity: { supported: true, remote: true, host: "box", pid: PID, instanceId: "remote-box-1", tty: "/dev/pts/1" },
    });
    await remote.session.open(BASE_CONFIG, "skip");
    expect(remote.session.state.outcome).toBe("active");
    expect(predictSpy).toHaveBeenCalledWith(["pi"], capsWith(false, true), expect.objectContaining({ isRemote: true }));
    expect(await predictSpy.mock.results[0]?.value).toBe("unknown");
    expect(unresolvedNoticesOf(remote.events)).toHaveLength(0);

    await remote.session.prompt(textPrompt("c-remote-1", "hi remote"));
    remote.setAgent(makePiAgent({ terminal_id: "hc:box/t1", pane_id: "hc:box/t1", agent_status: "idle", state_change_seq: 2, completion_seq: 1, agent_session: null }));
    await remote.session.live.reconcile();
    expect(unresolvedNoticesOf(remote.events).filter((e) => !e.notice.dismissed)).toHaveLength(1);

    // 2. Local FS error (EACCES on extensions dir) -> "unknown" on open (stays active, never freezes), post-Turn-1 fallback fires.
    if (process.getuid?.() !== 0) {
      const dir = await makeTempDir();
      const extDir = path.join(dir, ".pi", "agent", "extensions");
      await mkdir(extDir, { recursive: true });
      await chmod(extDir, 0o000);
      chmodRestores.push({ target: extDir, mode: 0o755 });

      const localErr = createPiSession({
        agent: makePiAgent({ terminal_id: "rex:block:eacces", pane_id: "rex:block:eacces", agent_session: null }),
        capabilities: capsWith(false),
        host: { home: dir, env: {} },
      });
      await localErr.session.open(BASE_CONFIG, "skip");
      expect(localErr.session.state.outcome).toBe("active");
      expect(unresolvedNoticesOf(localErr.events)).toHaveLength(0);

      await localErr.session.prompt(textPrompt("c-eacces-1", "hi"));
      localErr.setAgent(makePiAgent({ terminal_id: "rex:block:eacces", pane_id: "rex:block:eacces", agent_status: "idle", state_change_seq: 2, completion_seq: 1, agent_session: null }));
      await localErr.session.live.reconcile();
      expect(unresolvedNoticesOf(localErr.events).filter((e) => !e.notice.dismissed)).toHaveLength(1);
    }
  });

  it("keeps Codex's unresolvedSessionNotice and open-time prediction completely unchanged", async () => {
    const dir = await makeTempDir();
    expect(codexAdapter.unresolvedSessionNotice?.title).toBe(CODEX_UNRESOLVED_SESSION_TITLE);
    expect(codexAdapter.unresolvedSessionNotice?.description).toContain("codex --no-daemon");
    expect(
      await codexAdapter.predictUnresolvableSessionRef?.(["codex"], capsWith(false), {
        isRemote: false,
        host: { home: dir, env: {} },
      }),
    ).toEqual({
      unresolvable: true,
      notice: {
        title: CODEX_UNRESOLVED_SESSION_TITLE,
        description: CODEX_NO_LIVE_CHANNEL_DESCRIPTION,
      },
    });
  });
});
