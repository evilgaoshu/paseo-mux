import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildShellHookScript } from "../scripts/install-tmux-hooks.mjs";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { extractSessionRefFromArgv, resolveLayeredSessionRef } from "../server/backend/session-ref.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import {
  CODEX_NO_LIVE_CHANNEL_DESCRIPTION,
  CODEX_SUPPRESSED_FLAG_DESCRIPTION,
  CODEX_UNRESOLVED_SESSION_TITLE,
  parseCodexDaemonAutoStartConfig,
  predictCodexUnresolvableSessionRef,
  readCodexDaemonAutoStart,
} from "../server/harness/codex/session-prediction.js";
import { readHcPersistedResumeRef, readHcPersistedResumeState, resolveHcSessionRef } from "../server/herdr-core/session-resolve.js";
import { createRexClient } from "../server/rex/client.js";
import { extractResumeRecords } from "../server/rex/parse-inspect.js";
import { MuxHarnessSession } from "../server/session.js";
import { readTmuxSessionHook } from "../server/tmux/hooks.js";
import { mockBackendRequest } from "./fake-backend.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codex-daemon-ref-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function sampleCodexAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    name: "codex-1",
    agent: "codex",
    display_agent: "codex",
    title: "Codex",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: null,
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 0,
    cwd: "/repo",
    foreground_cwd: "/repo",
    revision: 1,
    ...overrides,
  };
}

describe("Codex daemon-mode sessionRef resolution (#246)", () => {
  describe("extractSessionRefFromArgv('codex', argv)", () => {
    it("skips value-bearing global and resume flags and rejects --last and fork", () => {
      expect(extractSessionRefFromArgv("codex", ["codex", "-m", "gpt-5.4", "resume", "01a26a3f-6698-7e51-882b-c7e345b9c3bf"])).toEqual({
        kind: "id",
        value: "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
      });
      expect(
        extractSessionRefFromArgv("codex", [
          "/opt/homebrew/bin/codex",
          "-C",
          "/repo",
          "-a",
          "on-request",
          "-s",
          "workspace-write",
          "resume",
          "--no-daemon",
          "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
        ]),
      ).toEqual({
        kind: "id",
        value: "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
      });
      expect(
        extractSessionRefFromArgv("codex", ["codex", "resume", "-m", "gpt-5.4", "01a26a3f-6698-7e51-882b-c7e345b9c3bf"]),
      ).toEqual({
        kind: "id",
        value: "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
      });
      expect(
        extractSessionRefFromArgv("codex", [
          "node",
          "/usr/lib/node_modules/@openai/codex/bin/codex.js",
          "-p",
          "work",
          "resume",
          "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
        ]),
      ).toEqual({
        kind: "id",
        value: "01a26a3f-6698-7e51-882b-c7e345b9c3bf",
      });
      // --last and fork never specify the active session ID deterministically
      expect(extractSessionRefFromArgv("codex", ["codex", "resume", "--last"])).toBeNull();
      expect(extractSessionRefFromArgv("codex", ["codex", "resume", "--last", "fix-the-bug"])).toBeNull();
      expect(extractSessionRefFromArgv("codex", ["codex", "fork", "01a26a3f-6698-7e51-882b-c7e345b9c3bf"])).toBeNull();
      expect(extractSessionRefFromArgv("codex", ["codex", "exec", "resume", "01a26a3f-6698-7e51-882b-c7e345b9c3bf"])).toBeNull();
    });
  });

  describe("herdr-core OSC 7577 terminals.json resolution", () => {
    it("(a) separates two daemon-mode Codex instances in the same cwd and never borrows another PID's record", async () => {
      const hcStateDir = join(dir, "hc-state");
      const hookStateDir = join(dir, "hc-hooks");
      await mkdir(hcStateDir, { recursive: true });
      await writeFile(
        join(hcStateDir, "terminals.json"),
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "33553": {
                    time: 1797078873,
                    offset: 15059,
                    record: {
                      owner: { pid: 33553, start: 51413589219562 },
                      argv: ["/opt/homebrew/bin/codex", "resume", "01a26a3f-1111-7e51-882b-c7e345b9c3bf"],
                      reported_cwd: "/repo",
                      gone_since: null,
                    },
                  },
                },
              },
            },
            "2": {
              address: "t2",
              resume: {
                words: {
                  "33559": {
                    time: 1797078874,
                    offset: 15063,
                    record: {
                      owner: { pid: 33559, start: 51413594287980 },
                      argv: ["/opt/homebrew/bin/codex", "resume", "01a26a3f-2222-7521-97df-d1540a6c8488"],
                      reported_cwd: "/repo",
                      gone_since: null,
                    },
                  },
                },
              },
            },
          },
        }),
      );

      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 33553, foregroundArgv: ["codex"] }, { hcStateDir, hookStateDir }),
      ).toEqual({
        source: "hc:codex",
        agent: "codex",
        kind: "id",
        value: "01a26a3f-1111-7e51-882b-c7e345b9c3bf",
      });
      expect(
        await resolveHcSessionRef({ address: "t2", agentKind: "codex", foregroundPid: 33559, foregroundArgv: ["codex"] }, { hcStateDir, hookStateDir }),
      ).toEqual({
        source: "hc:codex",
        agent: "codex",
        kind: "id",
        value: "01a26a3f-2222-7521-97df-d1540a6c8488",
      });
      // A brand-new Codex PID in t1 before turn 1 must NOT inherit exited PID 33553's session!
      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 44444, foregroundArgv: ["codex"] }, { hcStateDir, hookStateDir }),
      ).toBeNull();
    });

    it("(b) handles in-process /new and turn 2 inside a `codex resume <old>` pane without falling back to stale argv", async () => {
      const hcStateDir = join(dir, "hc-switch");
      const hookStateDir = join(dir, "hc-switch-hooks");
      await mkdir(hcStateDir, { recursive: true });
      const tj = join(hcStateDir, "terminals.json");
      const oldId = "01a26a3f-aaaa-7000-8000-000000000001";
      const newId = "01a26a3f-bbbb-7000-8000-000000000002";
      const opts = { hcStateDir, hookStateDir };

      // 1. Cold start: no OSC 7577 entry yet -> Layer 2 argv resolves <oldId>
      await writeFile(tj, JSON.stringify({ terminals: { "1": { address: "t1", resume: { words: {} } } } }));
      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 50001, foregroundArgv: ["codex", "resume", oldId] }, opts),
      ).toMatchObject({ value: oldId });

      // 2. User runs /new -> Codex emits argv=[], herdr-core persists `record: null` for pid 50001
      //    (even if an older exited PID 49999 still sits in `words`). Must suppress stale argv -> null!
      await writeFile(
        tj,
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "49999": { time: 1000, record: { owner: { pid: 49999 }, argv: ["codex", "resume", "stale-other-pid"], gone_since: null } },
                  "50001": { time: 2000, offset: 123, record: null },
                },
              },
            },
          },
        }),
      );
      expect(await readHcPersistedResumeState("t1", "codex", 50001, opts)).toEqual({ kind: "cleared" });
      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 50001, foregroundArgv: ["codex", "resume", oldId] }, opts),
      ).toBeNull();

      // 3. Turn 2 after /new -> live OSC 7577 overrides stale launch argv (<oldId>) with <newId>!
      await writeFile(
        tj,
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "50001": {
                    time: 2010,
                    offset: 456,
                    record: { owner: { pid: 50001, start: 99999 }, argv: ["/opt/homebrew/bin/codex", "resume", newId], gone_since: null },
                  },
                },
              },
            },
          },
        }),
      );
      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 50001, foregroundArgv: ["codex", "resume", oldId] }, opts),
      ).toEqual({
        source: "hc:codex",
        agent: "codex",
        kind: "id",
        value: newId,
      });

      // 4. Daemon restart / session replacement written with same file size still invalidates cache and picks up new ID
      const restartedId = "01a26a3f-cccc-7000-8000-000000000003";
      await writeFile(
        tj,
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "50001": {
                    time: 2020,
                    offset: 789,
                    record: { owner: { pid: 50001, start: 99999 }, argv: ["/opt/homebrew/bin/codex", "resume", restartedId], gone_since: null },
                  },
                },
              },
            },
          },
        }),
      );
      expect(
        await resolveHcSessionRef({ address: "t1", agentKind: "codex", foregroundPid: 50001, foregroundArgv: ["codex", "resume", oldId] }, opts),
      ).toEqual({
        source: "hc:codex",
        agent: "codex",
        kind: "id",
        value: restartedId,
      });
    });

    it("(d) rejects PID reuse (`gone_since` set or mismatched `owner.pid`), ambiguous pid-less records, and remote addresses", async () => {
      const hcStateDir = join(dir, "hc-pid-reuse");
      await mkdir(hcStateDir, { recursive: true });
      const tj = join(hcStateDir, "terminals.json");

      // Exited process marked with `gone_since` -> must not attach to a new process reusing PID 60001
      await writeFile(
        tj,
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "60001": {
                    time: 1000,
                    record: {
                      owner: { pid: 60001, start: 111 },
                      argv: ["codex", "resume", "01a26a3f-dead-7000-8000-000000000001"],
                      gone_since: 1797079000,
                    },
                  },
                  "60002": {
                    time: 1001,
                    record: {
                      owner: { pid: 99999, start: 222 },
                      argv: ["codex", "resume", "01a26a3f-bad0-7000-8000-000000000002"],
                      gone_since: null,
                    },
                  },
                },
              },
            },
          },
        }),
      );
      expect(await readHcPersistedResumeRef("t1", "codex", 60001, { hcStateDir })).toBeNull();
      expect(await readHcPersistedResumeRef("t1", "codex", 60002, { hcStateDir })).toBeNull();

      // Remote address must never read local terminals.json
      expect(await readHcPersistedResumeRef("remote-box/t1", "codex", 60001, { hcStateDir })).toBeNull();

      // Ambiguous when foregroundPid is null and two live entries disagree
      await writeFile(
        tj,
        JSON.stringify({
          terminals: {
            "1": {
              address: "t1",
              resume: {
                words: {
                  "70001": { time: 1000, record: { owner: { pid: 70001 }, argv: ["codex", "resume", "01a26a3f-0001-7000-8000-000000000001"], gone_since: null } },
                  "70002": { time: 1001, record: { owner: { pid: 70002 }, argv: ["codex", "resume", "01a26a3f-0002-7000-8000-000000000002"], gone_since: null } },
                },
              },
            },
          },
        }),
      );
      expect(await readHcPersistedResumeState("t1", "codex", null, { hcStateDir })).toEqual({ kind: "ambiguous" });
      expect(await readHcPersistedResumeRef("t1", "codex", null, { hcStateDir })).toBeNull();
    });
  });

  describe("Rex OSC 7577 program_resume_records resolution", () => {
    it("(a,b,d) matches owner.pid, overrides stale argv after /new, rejects stale PIDs & ambiguity, and keeps remote panes off local ps", async () => {
      const oldId = "01a26a41-1111-7000-8000-000000000001";
      const newId = "01a26a41-2222-7000-8000-000000000002";
      const remoteId = "01a26a41-3333-7000-8000-000000000003";
      let resumeB1: unknown = { records: [] };
      const resumeB2: unknown = {
        records: [
          // Stale record from an exited PID (not 15042)
          { owner: { pid: 15000, name: "codex" }, program: "codex", chosen: true, command: ["codex", "resume", "stale-pid-session"] },
        ],
      };
      const resumeB3: unknown = {
        records: [
          // Ambiguous: two conflicting unchosen records for live PID 15043
          { owner: { pid: 15043, name: "codex" }, program: "codex", chosen: false, command: ["codex", "resume", "conflict-a-1111"] },
          { owner: { pid: 15043, name: "codex" }, program: "codex", chosen: false, command: ["codex", "resume", "conflict-b-2222"] },
        ],
      };
      let localProcProbeCalls = 0;

      const client = createRexClient({
        home: dir,
        hookStateDir: join(dir, "rex-hooks"),
        env: {},
        includeRemoteHosts: true,
        readProcArgv: async (pid) => {
          localProcProbeCalls++;
          if (pid === 15041) return ["codex", "resume", oldId];
          return ["codex"];
        },
        readProcTty: async () => null,
        execRex: async (args) => {
          const rest = args[0] === "--autostart=false" ? args.slice(1) : args;
          const isRemote = rest[0] === "-S";
          const cmd = isRemote ? rest.slice(2) : rest;
          if (cmd[0] === "hosts" && cmd[1] === "list") {
            return { stdout: JSON.stringify([{ label: "lab" }]), stderr: "" };
          }
          if (cmd[0] === "ls") {
            return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "Work" }] }), stderr: "" };
          }
          if (cmd[0] === "window" && cmd[1] === "ls") {
            const blocks = isRemote
              ? [{ block_id: "block:b-remote", label: "codex", creator_name: "com.superlogical.terminal" }]
              : [
                  { block_id: "block:b-1", label: "codex", creator_name: "com.superlogical.terminal" },
                  { block_id: "block:b-2", label: "codex", creator_name: "com.superlogical.terminal" },
                  { block_id: "block:b-3", label: "codex", creator_name: "com.superlogical.terminal" },
                ];
            return {
              stdout: JSON.stringify({
                active_window_id: "window:w-1",
                windows: [{ window_id: "window:w-1", label: "Main", focused_block_id: blocks[0]!.block_id, layers: [{ blocks }] }],
              }),
              stderr: "",
            };
          }
          if (cmd[0] === "block" && cmd[1] === "call") {
            const bid = cmd[cmd.indexOf("-b") + 1]!;
            const method = cmd[cmd.indexOf("-b") + 2]!;
            if (method === "pwd") return { stdout: JSON.stringify("file://host/repo"), stderr: "" };
            if (method === "title") return { stdout: JSON.stringify({ title: "codex" }), stderr: "" };
            if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "codex", state: "idle" }] }), stderr: "" };
            if (method === "process") {
              if (bid === "block:b-remote") {
                return {
                  stdout: JSON.stringify({
                    child: { pid: 10, name: "bash" },
                    foreground: { pid: 22222, name: "codex", argv0: "codex", cwd: "/remote/repo" },
                  }),
                  stderr: "",
                };
              }
              const pidMap: Record<string, number> = { "block:b-1": 15041, "block:b-2": 15042, "block:b-3": 15043 };
              return {
                stdout: JSON.stringify({
                  child: { pid: 100, name: "zsh" },
                  foreground: { pid: pidMap[bid], name: "codex", argv0: "codex", cwd: "/repo" },
                }),
                stderr: "",
              };
            }
            if (method === "program_resume_records") {
              if (bid === "block:b-remote") {
                return {
                  stdout: JSON.stringify({
                    records: [
                      { owner: { pid: 11111, name: "codex" }, program: "codex", chosen: false, command: ["codex", "resume", "wrong-remote-pid"] },
                      { owner: { pid: 22222, name: "codex" }, program: "codex", chosen: true, command: ["codex", "resume", remoteId] },
                    ],
                  }),
                  stderr: "",
                };
              }
              if (bid === "block:b-1") return { stdout: JSON.stringify(resumeB1), stderr: "" };
              if (bid === "block:b-2") return { stdout: JSON.stringify(resumeB2), stderr: "" };
              if (bid === "block:b-3") return { stdout: JSON.stringify(resumeB3), stderr: "" };
            }
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      try {
        // 1. Cold start: b-1 has `codex resume <oldId>` and empty program_resume_records -> argv resolves <oldId>.
        //    b-2 has stale owner.pid 15000 != live 15042 -> null.
        //    b-3 has ambiguous conflicting records for 15043 -> null.
        //    remote lab/block:b-remote uses Rex's own remote foreground PID (22222) without touching local readProcArgv.
        const snap1 = await client.agentList();
        expect(snap1.agents.find((a) => a.pane_id === "rex:block:b-1")?.agent_session).toEqual({
          source: "rex:codex",
          agent: "codex",
          kind: "id",
          value: oldId,
        });
        expect(snap1.agents.find((a) => a.pane_id === "rex:block:b-2")?.agent_session).toBeNull();
        expect(snap1.agents.find((a) => a.pane_id === "rex:block:b-3")?.agent_session).toBeNull();
        expect(snap1.agents.find((a) => a.pane_id === "rex:lab/block:b-remote")?.agent_session).toEqual({
          source: "rex:resume:codex",
          agent: "codex",
          kind: "id",
          value: remoteId,
        });
        // Local readProcArgv called for 3 local blocks only, never for remote PID 22222.
        expect(localProcProbeCalls).toBe(3);

        // 2. Turn 1 on b-1 emits live OSC 7577 for PID 15041
        resumeB1 = {
          records: [
            { owner: { pid: 15041, name: "codex" }, program: "codex", chosen: true, command: ["/opt/homebrew/bin/codex", "resume", oldId] },
          ],
        };
        const snap2 = await client.agentGet("rex:block:b-1");
        expect(snap2.agent.agent_session).toEqual({ source: "rex:resume:codex", agent: "codex", kind: "id", value: oldId });

        // 3. /new on b-1 clears program_resume_records to [] -> suppresses stale argv (<oldId>) and returns null!
        resumeB1 = { records: [] };
        const snap3 = await client.agentGet("rex:block:b-1");
        expect(snap3.agent.agent_session).toBeNull();

        // 4. Turn 2 on b-1 emits new session ID -> overrides stale launch argv (<oldId>) with <newId>!
        resumeB1 = {
          records: [
            { owner: { pid: 15041, name: "codex" }, program: "codex", chosen: true, command: ["/opt/homebrew/bin/codex", "resume", newId] },
          ],
        };
        const snap4 = await client.agentGet("rex:block:b-1");
        expect(snap4.agent.agent_session).toEqual({ source: "rex:resume:codex", agent: "codex", kind: "id", value: newId });
      } finally {
        client.dispose();
      }
    });

    it("preserves ownerPid and ownerName on extractResumeRecords", () => {
      const parsed = extractResumeRecords({
        records: [{ owner: { pid: 15041, name: "codex" }, program: "codex", chosen: true, command: ["codex", "resume", "abc-1234"] }],
      });
      expect(parsed).toEqual([
        { argv: ["codex", "resume", "abc-1234"], program: "codex", chosen: true, trusted: null, ownerPid: 15041, ownerName: "codex" },
      ]);
    });
  });

  describe("(c) Codex SessionStart hook daemon guard", () => {
    it("refuses to write or overwrite pane hook files when spawned under codex app-server --managed-daemon", async () => {
      const scriptPath = join(dir, "codex-hook.sh");
      const stateDir = join(dir, "tmux-sessions");
      await writeFile(scriptPath, buildShellHookScript({ agent: "codex", idFields: ["session_id"], pathFields: ["transcript_path"] }), {
        mode: 0o755,
      });

      const env = {
        PATH: process.env.PATH,
        HOME: dir,
        TMUX_PANE: "%9",
        PASEO_MUX_TMUX_STATE_DIR: stateDir,
      };
      const sessionA = "01a26a3f-aaaa-7000-8000-111111111111";
      const sessionB = "01a26a3f-bbbb-7000-8000-222222222222";

      // 1. Direct (non-daemon) invocation writes pane-9.json normally
      await new Promise<void>((resolve, reject) => {
        const child = execFile("/bin/sh", [scriptPath], { env }, (err) => (err ? reject(err) : resolve()));
        child.stdin?.end(JSON.stringify({ session_id: sessionA }));
      });
      expect(await readTmuxSessionHook("%9", { stateDir }, new Set([process.pid]))).toMatchObject({
        agent: "codex",
        value: sessionA,
      });

      // 2. Daemon-spawned invocation (ancestor argv carries `codex app-server --managed-daemon`) must NOT overwrite pane-9.json!
      await new Promise<void>((resolve, reject) => {
        const child = execFile(
          "/bin/sh",
          ["-c", `/bin/sh "${scriptPath}"; :`, "codex", "app-server", "--listen", "unix://", "--managed-daemon"],
          { env },
          (err) => (err ? reject(err) : resolve()),
        );
        child.stdin?.end(JSON.stringify({ session_id: sessionB }));
      });
      const rawAfter = JSON.parse(await readFile(join(stateDir, "pane-9.json"), "utf8")) as { value: string };
      expect(rawAfter.value).toBe(sessionA);
    });
  });

  describe("resolveLayeredSessionRef ambiguity & clear semantics", () => {
    it("returns null immediately on ambiguous live resume without falling back to argv or PID probe", async () => {
      let pidCalled = false;
      const res = await resolveLayeredSessionRef({
        agentKind: "codex",
        argvSourcePrefix: "rex",
        isLocal: true,
        readLiveResume: async () => ({ kind: "ambiguous" }),
        foregroundArgv: ["codex", "resume", "01a26a3f-1111-7000-8000-111111111111"],
        pid: 1234,
        probes: {
          entries: [],
          detectFromProcess: () => null,
          mapAppHint: () => null,
          hasPidSessionReader: () => true,
          resolvePidForKind: () => 1234,
          readPidSessionId: async () => {
            pidCalled = true;
            return "should-not-run";
          },
        },
      });
      expect(res).toBeNull();
      expect(pidCalled).toBe(false);
    });
  });

  describe("Codex unresolved session notice on MuxHarnessSession", () => {
    it("emits unresolved-session-ref warning once after a turn completes with null sessionRef and dismisses it if later adopted", async () => {
      const events: ProviderEvent[] = [];
      let currentAgent = sampleCodexAgent({ agent_status: "idle", state_change_seq: 1, completion_seq: 0, agent_session: null });
      const adapterWithFakePid = {
        ...codexAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}:fixed` }),
        resolveTranscript: async () => null,
      };
      const session = new MuxHarnessSession("sess-codex-unresolved", bindingOf(currentAgent, adapterWithFakePid), {
        adapter: adapterWithFakePid,
        listAgents: async () => [currentAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "agent.get") return { type: "agent_info", agent: currentAgent };
          if (method === "agent.list") return { type: "agent_list", agents: [currentAgent] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%1",
                shell_pid: 100,
                foreground_process_group_id: 200,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 200, name: "codex", argv0: "codex", argv: ["codex"] }],
              },
            };
          }
          return { type: "ok" };
        }),
        subscribe: async () => ({
          [Symbol.asyncIterator]: async function* () {},
          close() {},
        }),
        emit: (ev) => {
          events.push(ev);
        },
        bindHistoryDelayMs: 5,
      });

      try {
        await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
        await session.live.reconcile();
        // Cold open before turn 1 must NOT emit the warning
        expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref")).toHaveLength(0);

        // Turn 1 starts & finishes with agent_session still null -> emits warning once
        currentAgent = sampleCodexAgent({ agent_status: "working", state_change_seq: 2, completion_seq: 0, agent_session: null });
        await session.live.reconcile();
        currentAgent = sampleCodexAgent({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: null });
        await session.live.reconcile();
        // Wait briefly for status-mode settle if needed, or trigger completion directly via seq
        const warnings1 = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        expect(warnings1).toHaveLength(1);
        expect(warnings1[0]).toMatchObject({
          type: "session.notice",
          notice: {
            id: "unresolved-session-ref",
            severity: "warning",
            title: codexAdapter.unresolvedSessionNotice!.title,
            description: codexAdapter.unresolvedSessionNotice!.description,
          },
        });

        // Turn 2 completes with sessionRef still null -> warning is NOT duplicated
        currentAgent = sampleCodexAgent({ agent_status: "working", state_change_seq: 4, completion_seq: 1, agent_session: null });
        await session.live.reconcile();
        currentAgent = sampleCodexAgent({ agent_status: "done", state_change_seq: 5, completion_seq: 2, agent_session: null });
        await session.live.reconcile();
        const warnings2 = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        expect(warnings2).toHaveLength(1);

        // If a session ref is later adopted, the warning is dismissed automatically
        currentAgent = sampleCodexAgent({
          agent_status: "done",
          state_change_seq: 5,
          completion_seq: 2,
          agent_session: { source: "rex:resume:codex", agent: "codex", kind: "id", value: "01a26a41-late-7000-8000-000000000009" },
        });
        await session.live.reconcile();
        const dismissals = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && e.notice.dismissed === true,
        );
        expect(dismissals).toHaveLength(1);
      } finally {
        session.close();
      }
    });

    it("does NOT emit unresolved-session-ref warning when sessionRef is adopted on turn 1", async () => {
      const events: ProviderEvent[] = [];
      let currentAgent = sampleCodexAgent({ agent_status: "idle", state_change_seq: 1, completion_seq: 0, agent_session: null });
      const adapterWithFakePid = {
        ...codexAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}:fixed` }),
        resolveTranscript: async () => null,
      };
      const session = new MuxHarnessSession("sess-codex-resolved", bindingOf(currentAgent, adapterWithFakePid), {
        adapter: adapterWithFakePid,
        listAgents: async () => [currentAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "agent.get") return { type: "agent_info", agent: currentAgent };
          if (method === "agent.list") return { type: "agent_list", agents: [currentAgent] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: "tmux:%1",
                shell_pid: 100,
                foreground_process_group_id: 200,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 200, name: "codex", argv0: "codex", argv: ["codex"] }],
              },
            };
          }
          return { type: "ok" };
        }),
        subscribe: async () => ({
          [Symbol.asyncIterator]: async function* () {},
          close() {},
        }),
        emit: (ev) => {
          events.push(ev);
        },
        bindHistoryDelayMs: 5,
      });

      try {
        await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
        await session.live.reconcile();
        currentAgent = sampleCodexAgent({
          agent_status: "working",
          state_change_seq: 2,
          completion_seq: 0,
          agent_session: { source: "rex:resume:codex", agent: "codex", kind: "id", value: "01a26a41-good-7000-8000-000000000001" },
        });
        await session.live.reconcile();
        currentAgent = sampleCodexAgent({
          agent_status: "done",
          state_change_seq: 3,
          completion_seq: 1,
          agent_session: { source: "rex:resume:codex", agent: "codex", kind: "id", value: "01a26a41-good-7000-8000-000000000001" },
        });
        await session.live.reconcile();
        expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref")).toHaveLength(0);
      } finally {
        session.close();
      }
    });
  });

  describe("Early open-time unresolved-session-ref prediction (#281)", () => {
    const capsWith = (liveSessionRef: boolean | undefined): BackendCapabilities => ({
      closePane: true,
      processIdentity: { local: true, remote: true },
      guardedWrite: "atomic",
      terminalAttach: true,
      ansiScreenRead: true,
      ...(liveSessionRef !== undefined ? { liveSessionRef } : {}),
    });

    function createCodexSession(opts: {
      agent: AgentInfo;
      argv: string[];
      capabilities?: (paneId?: string) => BackendCapabilities;
      host?: { home: string; env: Readonly<Record<string, string | undefined>> };
      isRemoteIdentity?: { host: string; pid: number; instanceId: string };
    }) {
      const events: ProviderEvent[] = [];
      let currentAgent = opts.agent;
      const adapterWithFakePid = {
        ...codexAdapter,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}:fixed` }),
        resolveTranscript: async () => null,
        submitPrompt: async () => ({ type: "accepted" as const }),
      };
      const session = new MuxHarnessSession("sess-early-codex", bindingOf(currentAgent, adapterWithFakePid), {
        adapter: adapterWithFakePid,
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
        ...(opts.host ? { host: opts.host } : {}),
        listAgents: async () => [currentAgent],
        request: mockBackendRequest(async (method) => {
          if (method === "agent.get") return { type: "agent_info", agent: currentAgent };
          if (method === "agent.list") return { type: "agent_list", agents: [currentAgent] };
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: currentAgent.pane_id,
                shell_pid: 100,
                foreground_process_group_id: 200,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 200, name: "codex", argv0: opts.argv[0] ?? "codex", argv: opts.argv }],
              },
            };
          }
          if (method === "pane.process_identity") {
            if (opts.isRemoteIdentity) {
              return {
                type: "pane_process_identity",
                supported: true,
                remote: true,
                host: opts.isRemoteIdentity.host,
                pid: opts.isRemoteIdentity.pid,
                instanceId: opts.isRemoteIdentity.instanceId,
                tty: "/dev/pts/1",
              };
            }
            return {
              type: "pane_process_identity",
              supported: true,
              remote: false,
              host: null,
              pid: 200,
              instanceId: "200:fixed",
              tty: "/dev/pts/1",
            };
          }
          return { type: "ok" };
        }),
        subscribe: async () => ({
          [Symbol.asyncIterator]: async function* () {},
          close() {},
        }),
        emit: (ev) => {
          events.push(ev);
        },
        bindHistoryDelayMs: 5,
      });
      return {
        session,
        events,
        setAgent(next: AgentInfo) {
          currentAgent = next;
        },
      };
    }

    describe("parseCodexDaemonAutoStartConfig & readCodexDaemonAutoStart", () => {
      it("parses [features], dotted keys, inline tables, comments, and rejects non-booleans / multiline inline tables", () => {
        expect(parseCodexDaemonAutoStartConfig("")).toBe("enabled");
        expect(parseCodexDaemonAutoStartConfig('model = "gpt-5"\n[features]\nmulti_agent = true\n')).toBe("enabled");
        expect(parseCodexDaemonAutoStartConfig("[features]\ndaemon_auto_start = false # disable\n")).toBe("disabled");
        expect(parseCodexDaemonAutoStartConfig("[features]\ndaemon_auto_start = true\n")).toBe("enabled");
        expect(parseCodexDaemonAutoStartConfig("features.daemon_auto_start = false\n")).toBe("disabled");
        expect(parseCodexDaemonAutoStartConfig("features.daemon_auto_start = true # inline\n")).toBe("enabled");
        expect(parseCodexDaemonAutoStartConfig('features = { multi_agent = true, daemon_auto_start = false }\n')).toBe("disabled");
        expect(parseCodexDaemonAutoStartConfig('features = { label = "a,b#c", daemon_auto_start = true }\n')).toBe("enabled");
        // Unterminated / multiline inline table -> unknown
        expect(parseCodexDaemonAutoStartConfig("features = {\n  daemon_auto_start = true\n}\n")).toBe("unknown");
        // Non-boolean value -> unknown
        expect(parseCodexDaemonAutoStartConfig('[features]\ndaemon_auto_start = "false"\n')).toBe("unknown");
        expect(parseCodexDaemonAutoStartConfig("features.daemon_auto_start = 0\n")).toBe("unknown");
        // Conflicting declarations -> unknown
        expect(parseCodexDaemonAutoStartConfig("features.daemon_auto_start = true\n[features]\ndaemon_auto_start = false\n")).toBe("unknown");
        // Multiline string containing fake [features] must not fool parser
        expect(
          parseCodexDaemonAutoStartConfig('developer_instructions = """\n[features]\ndaemon_auto_start = false\n"""\n'),
        ).toBe("enabled");
      });

      it("handles ENOENT, empty file, symlinks, directories, oversized files, and unreadable files safely", async () => {
        const missingHome = join(dir, "missing-home");
        expect(await readCodexDaemonAutoStart({ home: missingHome, env: {} })).toBe("enabled");

        const emptyHome = join(dir, "empty-home");
        await mkdir(join(emptyHome, ".codex"), { recursive: true });
        await writeFile(join(emptyHome, ".codex", "config.toml"), "");
        expect(await readCodexDaemonAutoStart({ home: emptyHome, env: {} })).toBe("enabled");

        // Symlink -> unknown (O_NOFOLLOW)
        const symHome = join(dir, "sym-home");
        await mkdir(join(symHome, ".codex"), { recursive: true });
        const target = join(dir, "real-config.toml");
        await writeFile(target, "[features]\ndaemon_auto_start = true\n");
        await symlink(target, join(symHome, ".codex", "config.toml"));
        expect(await readCodexDaemonAutoStart({ home: symHome, env: {} })).toBe("unknown");

        // Directory at config.toml -> unknown
        const dirHome = join(dir, "dir-home");
        await mkdir(join(dirHome, ".codex", "config.toml"), { recursive: true });
        expect(await readCodexDaemonAutoStart({ home: dirHome, env: {} })).toBe("unknown");

        // Oversized (> 256 KiB) -> unknown
        const bigHome = join(dir, "big-home");
        await mkdir(join(bigHome, ".codex"), { recursive: true });
        await writeFile(join(bigHome, ".codex", "config.toml"), "a".repeat(257 * 1024));
        expect(await readCodexDaemonAutoStart({ home: bigHome, env: {} })).toBe("unknown");

        // Unreadable (chmod 000 on POSIX non-root) -> unknown
        if (process.platform !== "win32" && process.getuid?.() !== 0) {
          const permHome = join(dir, "perm-home");
          await mkdir(join(permHome, ".codex"), { recursive: true });
          const cfgPath = join(permHome, ".codex", "config.toml");
          await writeFile(cfgPath, "[features]\ndaemon_auto_start = true\n");
          await chmod(cfgPath, 0o000);
          try {
            expect(await readCodexDaemonAutoStart({ home: permHome, env: {} })).toBe("unknown");
          } finally {
            await chmod(cfgPath, 0o600);
          }
        }
      });
    });

    describe("predictCodexUnresolvableSessionRef", () => {
      it("handles wrappers (node, env), embedded-forcing flags, suppressing flags, profiles, and remote guard", async () => {
        const cleanHost = { home: join(dir, "clean-home"), env: {} };

        // Embedded-forcing flags -> false even when liveSessionRef === false
        for (const argv of [
          ["codex", "--no-daemon"],
          ["codex", "-c", "model_reasoning_effort=high"],
          ["codex", "--config=model=gpt-5"],
          ["codex", "--enable", "multi_agent"],
          ["codex", "--disable", "daemon_auto_start"],
          ["codex", "--strict-config"],
          ["codex", "--oss"],
          ["codex", "--dangerously-bypass-hook-trust"],
          ["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js", "--no-daemon"],
          ["env", "FOO=bar", "codex", "--no-daemon"],
        ]) {
          expect(await predictCodexUnresolvableSessionRef(argv, capsWith(false), { isRemote: false, host: cleanHost })).toBe(false);
        }

        // Wrapper overriding CODEX_HOME -> unknown
        expect(
          await predictCodexUnresolvableSessionRef(["env", "CODEX_HOME=/other", "codex"], capsWith(false), { isRemote: false, host: cleanHost }),
        ).toBe("unknown");

        // Profile flag -> unknown
        expect(await predictCodexUnresolvableSessionRef(["codex", "-p", "work"], capsWith(false), { isRemote: false, host: cleanHost })).toBe(
          "unknown",
        );
        expect(
          await predictCodexUnresolvableSessionRef(["codex", "--profile=work"], capsWith(true), { isRemote: false, host: cleanHost }),
        ).toBe("unknown");

        // Suppressing flags on liveSessionRef === true -> unresolvable with flag wording
        for (const argv of [
          ["codex", "--dangerously-bypass-approvals-and-sandbox"],
          ["codex", "--yolo"],
          ["codex", "-a", "never"],
          ["codex", "-a=never"],
          ["codex", "-anever"],
          ["codex", "--ask-for-approval", "never"],
          ["codex", "--ask-for-approval=never"],
          ["node", "/path/codex.js", "-a", "never"],
        ]) {
          expect(await predictCodexUnresolvableSessionRef(argv, capsWith(true), { isRemote: false, host: cleanHost })).toEqual({
            unresolvable: true,
            notice: {
              title: CODEX_UNRESOLVED_SESSION_TITLE,
              description: CODEX_SUPPRESSED_FLAG_DESCRIPTION,
            },
          });
        }

        // Last -a wins: `-a never -a on-request` -> false; `-m never` -> false; `-- -a never` -> false
        expect(
          await predictCodexUnresolvableSessionRef(["codex", "-a", "never", "-a", "on-request"], capsWith(true), {
            isRemote: false,
            host: cleanHost,
          }),
        ).toBe(false);
        expect(
          await predictCodexUnresolvableSessionRef(["codex", "-m", "never"], capsWith(true), { isRemote: false, host: cleanHost }),
        ).toBe(false);
        expect(
          await predictCodexUnresolvableSessionRef(["codex", "--", "-a", "never"], capsWith(true), { isRemote: false, host: cleanHost }),
        ).toBe(false);

        // Missing liveSessionRef or empty argv -> unknown
        expect(await predictCodexUnresolvableSessionRef(["codex"], capsWith(undefined), { isRemote: false, host: cleanHost })).toBe("unknown");
        expect(await predictCodexUnresolvableSessionRef(["codex"], undefined, { isRemote: false, host: cleanHost })).toBe("unknown");
        expect(await predictCodexUnresolvableSessionRef([], capsWith(false), { isRemote: false, host: cleanHost })).toBe("unknown");

        // Remote pane -> "unknown" immediately WITHOUT touching local config.toml (even with invalid/unreadable local config)
        const remoteGuardHome = join(dir, "remote-guard");
        await mkdir(join(remoteGuardHome, ".codex"), { recursive: true });
        await writeFile(join(remoteGuardHome, ".codex", "config.toml"), "[features]\ndaemon_auto_start = true\n");
        let envTouched = false;
        const poisonedHost = {
          get home(): string {
            envTouched = true;
            return remoteGuardHome;
          },
          env: {},
        };
        expect(await predictCodexUnresolvableSessionRef(["codex"], capsWith(false), { isRemote: true, host: poisonedHost })).toBe("unknown");
        expect(envTouched).toBe(false);
      });
    });

    it("(a) emits backend-channel warning at open on tmux (liveSessionRef: false) + daemon Codex, stays active, accepts prompts, and does NOT duplicate after turn 1", async () => {
      const cleanHost = { home: join(dir, "tmux-open-home"), env: {} };
      const { session, events, setAgent } = createCodexSession({
        agent: sampleCodexAgent({ agent_status: "idle", state_change_seq: 1, completion_seq: 0, agent_session: null }),
        argv: ["codex"],
        capabilities: () => capsWith(false),
        host: cleanHost,
      });

      try {
        await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
        expect(session.state.outcome).toBe("active");

        const openNotices = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        expect(openNotices).toHaveLength(1);
        expect(openNotices[0]).toMatchObject({
          type: "session.notice",
          notice: {
            id: "unresolved-session-ref",
            severity: "warning",
            title: CODEX_UNRESOLVED_SESSION_TITLE,
            description: CODEX_NO_LIVE_CHANNEL_DESCRIPTION,
          },
        });

        // Chat remains interactive (not frozen)
        await session.prompt({
          clientMessageId: "c-open-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hello" }] },
        });
        expect(events.some((e) => e.type === "session.prompt_result" && e.result.type === "turn")).toBe(true);

        // Turn 1 completes with null sessionRef -> must NOT emit a second warning
        setAgent(sampleCodexAgent({ agent_status: "working", state_change_seq: 2, completion_seq: 0, agent_session: null }));
        await session.live.reconcile();
        setAgent(sampleCodexAgent({ agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: null }));
        await session.live.reconcile();
        const afterTurnNotices = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        expect(afterTurnNotices).toHaveLength(1);
      } finally {
        session.close();
      }
    });

    it("(b) does NOT emit early notice on local herdr-core (liveSessionRef: true) with normal codex", async () => {
      const cleanHost = { home: join(dir, "hc-open-home"), env: {} };
      const { session, events } = createCodexSession({
        agent: sampleCodexAgent({ terminal_id: "hc:t1", pane_id: "hc:t1", agent_session: null }),
        argv: ["codex", "-m", "gpt-5.4"],
        capabilities: () => capsWith(true),
        host: cleanHost,
      });

      try {
        await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
        expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref")).toHaveLength(0);
      } finally {
        session.close();
      }
    });

    it("(c) does NOT emit early notice on liveSessionRef: false when launched with --no-daemon or embedded-forcing flags", async () => {
      const cleanHost = { home: join(dir, "nodaemon-home"), env: {} };
      for (const argv of [
        ["codex", "--no-daemon"],
        ["codex", "-c", "model_reasoning_effort=high"],
        ["codex", "--oss"],
      ]) {
        const { session, events } = createCodexSession({
          agent: sampleCodexAgent({ agent_session: null }),
          argv,
          capabilities: () => capsWith(false),
          host: cleanHost,
        });
        try {
          await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
          expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref")).toHaveLength(0);
        } finally {
          session.close();
        }
      }
    });

    it("(d) emits flag-worded notice at open on liveSessionRef: true for suppressing flags, and NOT for -a never -a on-request or -m never", async () => {
      const cleanHost = { home: join(dir, "flag-open-home"), env: {} };
      for (const argv of [
        ["codex", "--dangerously-bypass-approvals-and-sandbox"],
        ["codex", "--yolo"],
        ["codex", "-a", "never"],
        ["codex", "--ask-for-approval=never"],
      ]) {
        const { session, events } = createCodexSession({
          agent: sampleCodexAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_session: null }),
          argv,
          capabilities: () => capsWith(true),
          host: cleanHost,
        });
        try {
          await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
          const notices = events.filter(
            (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
          );
          expect(notices).toHaveLength(1);
          expect(notices[0]).toMatchObject({
            type: "session.notice",
            notice: {
              id: "unresolved-session-ref",
              severity: "warning",
              title: CODEX_UNRESOLVED_SESSION_TITLE,
              description: CODEX_SUPPRESSED_FLAG_DESCRIPTION,
            },
          });
        } finally {
          session.close();
        }
      }

      for (const argv of [
        ["codex", "-a", "never", "-a", "on-request"],
        ["codex", "-m", "never"],
      ]) {
        const { session, events } = createCodexSession({
          agent: sampleCodexAgent({ terminal_id: "hc:t2", pane_id: "hc:t2", agent_session: null }),
          argv,
          capabilities: () => capsWith(true),
          host: cleanHost,
        });
        try {
          await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
          expect(events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref")).toHaveLength(0);
        } finally {
          session.close();
        }
      }
    });

    it("(e) defers early notice on daemon_auto_start=false, unreadable config, -p profile, remote pane, or missing liveSessionRef, and still emits fallback notice after turn 1", async () => {
      // 1. daemon_auto_start = false in [features]
      const disabledHome = join(dir, "disabled-home");
      await mkdir(join(disabledHome, ".codex"), { recursive: true });
      await writeFile(join(disabledHome, ".codex", "config.toml"), "[features]\ndaemon_auto_start = false\n");

      // 2. symlinked (unreadable) config.toml
      const symHome = join(dir, "sym-session-home");
      await mkdir(join(symHome, ".codex"), { recursive: true });
      const realCfg = join(dir, "target-cfg.toml");
      await writeFile(realCfg, "[features]\ndaemon_auto_start = true\n");
      await symlink(realCfg, join(symHome, ".codex", "config.toml"));

      const cleanHome = join(dir, "profile-home");

      const cases: Array<{
        label: string;
        agent: AgentInfo;
        argv: string[];
        capabilities?: (paneId?: string) => BackendCapabilities;
        host?: { home: string; env: Readonly<Record<string, string | undefined>> };
        isRemoteIdentity?: { host: string; pid: number; instanceId: string };
      }> = [
        {
          label: "daemon_auto_start=false",
          agent: sampleCodexAgent({ agent_session: null }),
          argv: ["codex"],
          capabilities: () => capsWith(false),
          host: { home: disabledHome, env: {} },
        },
        {
          label: "symlinked config.toml",
          agent: sampleCodexAgent({ agent_session: null }),
          argv: ["codex"],
          capabilities: () => capsWith(false),
          host: { home: symHome, env: {} },
        },
        {
          label: "-p work profile",
          agent: sampleCodexAgent({ agent_session: null }),
          argv: ["codex", "-p", "work"],
          capabilities: () => capsWith(false),
          host: { home: cleanHome, env: {} },
        },
        {
          label: "missing liveSessionRef",
          agent: sampleCodexAgent({ agent_session: null }),
          argv: ["codex"],
          capabilities: () => capsWith(undefined),
          host: { home: cleanHome, env: {} },
        },
        {
          label: "remote pane (never reads local config)",
          agent: sampleCodexAgent({ terminal_id: "hc:box/t1", pane_id: "hc:box/t1", agent_session: null }),
          argv: ["codex"],
          capabilities: () => capsWith(false),
          isRemoteIdentity: { host: "box", pid: 200, instanceId: "remote:box:200:1" },
          host: {
            get home(): string {
              throw new Error("remote pane must never read local host.home");
            },
            env: {},
          },
        },
      ];

      for (const tc of cases) {
        const { session, events, setAgent } = createCodexSession(tc);
        try {
          await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
          // Must stay quiet on cold open
          expect(
            events.filter((e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref"),
            `${tc.label}: unexpected early notice`,
          ).toHaveLength(0);

          // Turn 1 completes with null sessionRef -> fallback notice MUST fire once
          setAgent({ ...tc.agent, agent_status: "working", state_change_seq: 2, completion_seq: 0, agent_session: null });
          await session.live.reconcile();
          setAgent({ ...tc.agent, agent_status: "done", state_change_seq: 3, completion_seq: 1, agent_session: null });
          await session.live.reconcile();

          const fallbackNotices = events.filter(
            (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
          );
          expect(fallbackNotices, `${tc.label}: expected post-turn fallback notice`).toHaveLength(1);
          expect(fallbackNotices[0]).toMatchObject({
            type: "session.notice",
            notice: {
              id: "unresolved-session-ref",
              severity: "warning",
              title: codexAdapter.unresolvedSessionNotice!.title,
              description: codexAdapter.unresolvedSessionNotice!.description,
            },
          });
        } finally {
          session.close();
        }
      }
    });

    it("(f) dismisses open-time notice if a session ref is later adopted, and never emits two un-dismissed notices", async () => {
      const cleanHost = { home: join(dir, "dismiss-home"), env: {} };
      const { session, events, setAgent } = createCodexSession({
        agent: sampleCodexAgent({ agent_status: "idle", state_change_seq: 1, completion_seq: 0, agent_session: null }),
        argv: ["codex"],
        capabilities: () => capsWith(false),
        host: cleanHost,
      });

      try {
        await session.open({ cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true }, "skip");
        await session.live.reconcile();

        const emittedBefore = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        expect(emittedBefore).toHaveLength(1);

        // Late adoption dismisses the open-time notice automatically
        setAgent(
          sampleCodexAgent({
            agent_status: "done",
            state_change_seq: 2,
            completion_seq: 1,
            agent_session: { source: "tmux:codex", agent: "codex", kind: "id", value: "01a26a41-late-7000-8000-000000000010" },
          }),
        );
        await session.live.reconcile();

        const unDismissed = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && !e.notice.dismissed,
        );
        const dismissed = events.filter(
          (e) => e.type === "session.notice" && e.notice.id === "unresolved-session-ref" && e.notice.dismissed === true,
        );
        expect(unDismissed).toHaveLength(1);
        expect(dismissed).toHaveLength(1);
        expect(dismissed[0]).toMatchObject({
          type: "session.notice",
          notice: {
            id: "unresolved-session-ref",
            severity: "warning",
            title: CODEX_UNRESOLVED_SESSION_TITLE,
            dismissed: true,
          },
        });
      } finally {
        session.close();
      }
    });
  });
});
