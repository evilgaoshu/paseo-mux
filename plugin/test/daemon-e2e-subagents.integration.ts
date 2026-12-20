/**
 * End-to-end Sub-agent Timelines gate (PR 2):
 * Runs a deterministic zero-token fake Claude process (`test/support/fake-claude.cjs`) inside a real
 * isolated tmux pane driven through a real, isolated `paseo daemon` and `@getpaseo/client`.
 *
 * Covers:
 * 1. Bundled plugin loads cleanly and `mux-claude` negotiates `session.subsession`.
 * 2. Live sub-agent spawn: appending `Agent` `tool_use` + `async_launched` to the parent transcript
 *    and creating `<sessionDir>/subagents/agent-*.{meta.json,jsonl}` live causes Paseo to open the
 *    subsession (`status: "running"`), upsert `detail.childSessionId` onto the parent's `sub_agent`
 *    card, stream child items, and transition to `status: "completed"` on explicit completion evidence.
 * 3. Reopen / persistence dedup: `resumeAgent` on the same persisted handle replays the finished
 *    sub-agent cleanly with deterministic IDs and zero duplicate sub-agent entries.
 * 4. Daemon + plugin logs remain clean (zero schema violations or uncaught errors).
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ZodType, z } from "zod";
import { encodeClaudeCwd } from "../server/harness/claude/paths.js";
import { MUX_BIND_OPTION } from "../shared/model.js";
import { muxOverviewRpc, type OverviewAgent } from "../shared/rpc.js";
import { assertDaemonLogClean, assertPluginLogsClean } from "./support/e2e-log-gate.js";
import {
  writeIsolatedDaemonConfig,
  writeRexUnreachableStub,
  writeUnavailableAgentCliStubs,
} from "./support/e2e-sandbox.js";

const execFileAsync = promisify(execFile);
type DaemonClient = ReturnType<typeof createHostClient>;

const PLUGIN_ID = "paseo-mux";
const SETTINGS_ID = "mux-connection";
const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE_SRC = join(PLUGIN_DIR, "test", "support", "fake-claude.cjs");

function hasBinary(bin: string, args: string[]): boolean {
  const res = spawnSync(bin, args, { stdio: "ignore", timeout: 10_000 });
  return res.error === undefined && res.status === 0;
}

const hasPaseo = hasBinary("paseo", ["--version"]);
const hasTmux = hasBinary("tmux", ["-V"]);
const required = process.env.PASEO_MUX_E2E_REQUIRED === "1";
const runnable = hasPaseo && hasTmux;

if (!runnable && required) {
  throw new Error(`PASEO_MUX_E2E_REQUIRED=1 but ${hasPaseo ? "" : "paseo "}${hasTmux ? "" : "tmux "}is missing from PATH`);
}

const LEAKY_ENV_PREFIXES = ["PASEO_", "HC_", "HERDR_", "REX_", "TMUX", "FAKE_CLAUDE_", "CLAUDE_CODE_"];
const LEAKY_ENV_NAMES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "AGY_DATA_DIR", "ANTHROPIC_MODEL"];

function sandboxEnv(root: string, paseoHome: string, socket: string, binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (LEAKY_ENV_PREFIXES.some((p) => key.startsWith(p)) || LEAKY_ENV_NAMES.includes(key)) continue;
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "NODE_ENV") continue;
    env[key] = value;
  }
  const currentPath = env.PATH ?? "";
  return {
    ...env,
    PATH: currentPath ? `${binDir}${delimiter}${currentPath}` : binDir,
    PASEO_HOME: paseoHome,
    PASEO_LISTEN: socket,
    PASEO_RELAY_ENABLED: "false",
    HOME: join(root, "home"),
    XDG_RUNTIME_DIR: join(root, "xdg", "run"),
    XDG_STATE_HOME: join(root, "xdg", "state"),
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"),
    TMUX_TMPDIR: root,
    HC_SOCKET: join(root, "xdg", "run", "herdr-core", "e2e.sock"),
  };
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 25_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function j(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

describe.skipIf(!runnable)("paseo daemon + real tmux live sub-agent timelines (test:e2e:daemon)", () => {
  let root = "";
  let paseoHome = "";
  let workdir = "";
  let socket = "";
  let env: NodeJS.ProcessEnv = {};
  let daemon: ChildProcess | undefined;
  let daemonLog = "";
  let client!: DaemonClient;

  const invoke = (method: string, input: unknown) => client.invokePluginRpc(PLUGIN_ID, method, input);
  const call = async <I extends ZodType, O extends ZodType>(
    contract: PluginRpcContract<I, O>,
    input: z.input<I>,
  ): Promise<z.output<O>> => contract.output.parse(await invoke(contract.name, contract.input.parse(input))) as z.output<O>;

  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/pmx-sub-"));
    paseoHome = join(root, "paseo");
    workdir = join(root, "work");
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    socket = join(root, "d.sock");
    daemonLog = join(root, "daemon.out");

    for (const dir of [
      paseoHome,
      workdir,
      homeDir,
      binDir,
      join(root, "xdg", "run"),
      join(root, "xdg", "state"),
      join(root, "xdg", "config"),
      join(root, "xdg", "data"),
      join(root, "xdg", "cache"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    await writeIsolatedDaemonConfig(paseoHome);
    await writeRexUnreachableStub(binDir);
    await writeUnavailableAgentCliStubs(binDir, { exclude: ["claude"] });

    // Deterministic fake `claude` binary: `#!<binDir>/node` + source so `isClaudeProcess` detects `argv[1]=.../bin/claude`.
    const nodeLink = join(binDir, "node");
    await symlink(process.execPath, nodeLink);
    const fakeSource = await readFile(FAKE_CLAUDE_SRC, "utf8");
    const fakeClaudeBin = join(binDir, "claude");
    await writeFile(fakeClaudeBin, `#!${nodeLink}\n${fakeSource}`, "utf8");
    await chmod(fakeClaudeBin, 0o755);

    env = sandboxEnv(root, paseoHome, socket, binDir);

    const out = openSync(daemonLog, "a");
    daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], {
      env,
      cwd: root,
      stdio: ["ignore", out, out],
      detached: true,
    });
    closeSync(out);
    let exited: string | null = null;
    daemon.once("exit", (code, signal) => {
      exited = `code=${code} signal=${signal}`;
    });

    await waitFor(
      "daemon socket",
      () => {
        if (exited) throw new Error(`paseo daemon exited early (${exited})`);
        return existsSync(socket) ? true : undefined;
      },
      60_000,
    ).catch(async (error) => {
      throw new Error(`${(error as Error).message}\n${await readFile(daemonLog, "utf8").catch(() => "")}`);
    });

    client = createHostClient(`unix://${socket}`, { clientId: "paseo-mux-e2e-subagents", clientType: "cli" });
    await waitFor("daemon connection", async () => {
      await client.connect();
      return true;
    });

    const staged = join(root, "plugin-src");
    await cp(PLUGIN_DIR, staged, { recursive: true, filter: (src) => basename(src) !== "node_modules" && basename(src) !== "dist" });
    const installed = await client.installDirectoryPlugin(staged);
    expect(installed).toMatchObject({ id: PLUGIN_ID, enabled: true, status: "running" });
    expect(installed.error ?? null).toBeNull();

    const read = (await invoke(`settings.${SETTINGS_ID}.read`, {})) as { revision: string; values: Record<string, unknown> };
    const saved = (await invoke(`settings.${SETTINGS_ID}.write`, {
      revision: read.revision,
      values: { ...read.values, backendMode: "tmux", enableClaude: true, enableCodex: false, enableAgy: false, enablePi: false, enableGeneric: false },
    })) as { status: string };
    expect(saved.status).toBe("saved");
  }, 90_000);

  afterAll(async () => {
    try {
      await client?.close();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    try {
      await execFileAsync("tmux", ["kill-server"], { env, timeout: 5_000 });
    } catch {
      // No tmux server left.
    }
    if (daemon?.pid) {
      try {
        process.kill(-daemon.pid, "SIGTERM");
      } catch {
        // Already exited.
      }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && groupAlive(daemon.pid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (groupAlive(daemon.pid)) {
        try {
          process.kill(-daemon.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
    if (root) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);

  it("streams live sub-agents in real Paseo daemon + tmux, links parent card, completes on evidence, and deduplicates across reopen", async () => {
    // 1. Start fake Claude inside a real isolated tmux session.
    const fakeSessionId = "e2e-sub-sess-1";
    await execFileAsync(
      "tmux",
      ["new-session", "-d", "-s", "subtest", "-c", workdir, `${join(root, "bin", "claude")} --resume ${fakeSessionId}`],
      { env, timeout: 10_000 },
    );

    const overviewAgent = await waitFor<OverviewAgent>(
      "fake claude detected in tmux overview",
      async () => {
        const ov = await call(muxOverviewRpc, {});
        for (const ws of ov.workspaces) {
          for (const tab of ws.tabs) {
            for (const a of tab.agents) {
              if (a.kind === "claude") return a;
            }
          }
        }
        return undefined;
      },
      15_000,
    );

    // 2. Bind running pane via muxBind and signal chat ready so replay-live flushes.
    const created = await client.createAgent({
      provider: "mux-claude",
      cwd: workdir,
      providerOptions: {
        [MUX_BIND_OPTION]: {
          terminalId: overviewAgent.terminalId,
          paneId: overviewAgent.terminalId,
        },
      },
    });
    const agentId = created.id;
    await invoke("mux.chat.ready", { terminalId: overviewAgent.terminalId });

    // Locate fake Claude's real transcript path in sandbox ~/.claude/projects/<encoded>/.
    const projectDir = join(root, "home", ".claude", "projects", encodeClaudeCwd(workdir));
    const parentTranscript = join(projectDir, `${fakeSessionId}.jsonl`);
    const subagentsDir = join(projectDir, fakeSessionId, "subagents");
    await waitFor("fake claude transcript exists", () => (existsSync(parentTranscript) ? true : undefined), 10_000);

    // 3. Emit a live parent Agent spawn + async_launched tool_result + live running child files.
    await appendFile(
      parentTranscript,
      `${[
        j({ type: "user", uuid: "p-u1", parentUuid: null, isSidechain: false, message: { role: "user", content: "Delegate work" } }),
        j({
          type: "assistant", uuid: "p-a1", parentUuid: "p-u1", isSidechain: false,
          message: { id: "pm1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu-e2e-1", name: "Agent", input: { subagent_type: "Explore", description: "Inspect E2E files" } }] },
        }),
        j({
          type: "user", uuid: "p-r1", parentUuid: "p-a1", isSidechain: false,
          toolUseResult: { isAsync: true, status: "async_launched", agentId: "ae2e1" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-e2e-1", content: "Async agent launched" }] },
        }),
      ].join("\n")}\n`,
    );
    await mkdir(subagentsDir, { recursive: true });
    await writeFile(
      join(subagentsDir, "agent-ae2e1.meta.json"),
      j({ agentType: "Explore", description: "Inspect E2E files", toolUseId: "toolu-e2e-1", spawnDepth: 1, requestShape: "background" }),
    );
    await writeFile(
      join(subagentsDir, "agent-ae2e1.jsonl"),
      `${j({ type: "user", uuid: "c-u1", parentUuid: null, isSidechain: true, message: { role: "user", content: "Check files now" } })}\n`,
    );

    // Verify Paseo exposes the live running sub-agent!
    const liveSub = await waitFor(
      "live running sub-agent listed by Paseo daemon",
      async () => {
        const list = await client.listProviderSubagents(agentId);
        return list.subagents.find((s) => s.toolCallId === "toolu-e2e-1" && s.status === "running");
      },
      15_000,
    );
    expect(liveSub.title).toBe("Explore");

    // Verify parent timeline `sub_agent` card received live `childSessionId`!
    const linkedToolCall = await waitFor(
      "parent sub_agent card linked with childSessionId",
      async () => {
        const tl = await client.fetchAgentTimeline(agentId);
        return tl.entries.find((e) => {
          const item = e.item as { type?: string; callId?: string; detail?: { type?: string; childSessionId?: string } };
          return item.type === "tool_call" && item.callId === "toolu-e2e-1" && item.detail?.type === "sub_agent" && Boolean(item.detail.childSessionId);
        });
      },
      10_000,
    );
    expect(linkedToolCall).toBeDefined();

    // 4. Stream completion in child JSONL + meta.json `finished: true` + parent `<task-notification>`.
    await appendFile(
      join(subagentsDir, "agent-ae2e1.jsonl"),
      `${j({ type: "assistant", uuid: "c-a1", parentUuid: "c-u1", isSidechain: true, message: { id: "cm1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "E2E sub-agent result verified" }] } })}\n`,
    );
    await writeFile(
      join(subagentsDir, "agent-ae2e1.meta.json"),
      j({ agentType: "Explore", description: "Inspect E2E files", toolUseId: "toolu-e2e-1", spawnDepth: 1, requestShape: "background", finished: true }),
    );
    await appendFile(
      parentTranscript,
      `${j({ type: "user", uuid: "p-tn1", parentUuid: "p-r1", isSidechain: false, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification><task-id>ae2e1</task-id><tool-use-id>toolu-e2e-1</tool-use-id><status>completed</status></task-notification>" } })}\n`,
    );

    const completedSub = await waitFor(
      "sub-agent completed in Paseo daemon",
      async () => {
        const list = await client.listProviderSubagents(agentId);
        return list.subagents.find((s) => s.toolCallId === "toolu-e2e-1" && s.status === "completed");
      },
      15_000,
    );
    expect(completedSub.id).toBe(liveSub.id);

    const hasSubagentText = (payload: Awaited<ReturnType<DaemonClient["fetchProviderSubagentTimeline"]>>, text: string) =>
      payload.rows.some((row) => JSON.stringify(row).includes(text));

    const subTimeline = await client.fetchProviderSubagentTimeline(agentId, completedSub.id);
    expect(hasSubagentText(subTimeline, "E2E sub-agent result verified")).toBe(true);

    // 5. Reopen / restore via `resumeAgent`: verify deterministic subagent ID and ZERO duplicates!
    const agentSnap = await client.fetchAgent(agentId);
    const persistence = agentSnap?.agent?.persistence;
    expect(persistence).toBeDefined();
    await client.deleteAgent(agentId);
    const resumed = await client.resumeAgent(persistence!);
    const reopenedList = await waitFor(
      "reopened sub-agent list populated",
      async () => {
        const list = await client.listProviderSubagents(resumed.id);
        return list.subagents.length > 0 ? list : undefined;
      },
      15_000,
    );
    expect(reopenedList.subagents).toHaveLength(1);
    expect(reopenedList.subagents[0]?.toolCallId).toBe("toolu-e2e-1");
    expect(reopenedList.subagents[0]?.status).toBe("completed");
    const reopenedTimeline = await client.fetchProviderSubagentTimeline(resumed.id, reopenedList.subagents[0]!.id);
    expect(hasSubagentText(reopenedTimeline, "E2E sub-agent result verified")).toBe(true);

    // 6. Verify daemon and plugin logs have no uncaught errors or schema failures.
    assertPluginLogsClean(await client.getPluginLogs(PLUGIN_ID));
    await assertDaemonLogClean({ paseoHome, daemonOutPath: daemonLog });
  }, 60_000);
});
