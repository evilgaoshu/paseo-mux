import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildShellHookScript } from "../scripts/install-tmux-hooks.mjs";
import { extractSessionRefFromArgv, resolveLayeredSessionRef } from "../server/backend/session-ref.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { readHcPersistedResumeRef, readHcPersistedResumeState, resolveHcSessionRef } from "../server/herdr-core/session-resolve.js";
import { createRexClient } from "../server/rex/client.js";
import { extractResumeRecords } from "../server/rex/parse.js";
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
});
