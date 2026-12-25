import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { LocalProcess } from "../server/backend/local-processes.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import type { PastSessionSupport } from "../server/harness/past-session-types.js";
import { createResolver } from "../server/harness/resolve.js";
import type { HarnessAdapter } from "../server/harness/types.js";
import type { ManagementContext } from "../server/rpc-context.js";
import { registerPastSessionsRpc } from "../server/rpc-past-sessions.js";
import { muxPastSessionsRpc } from "../shared/past-sessions.js";
import { mockBackendRequest } from "./fake-backend.js";
import { makeFakeAdapter } from "./fake-harness.js";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
let cwd: string;
beforeEach(async () => { cwd = await realpath(await mkdtemp(join(tmpdir(), "rpc-past-"))); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); vi.restoreAllMocks(); });

const agent = (terminal: string, session: string): AgentInfo => ({
  terminal_id: terminal, pane_id: `pane-${terminal}`, agent: "fake", name: null, cwd, agent_status: "idle", workspace_id: "w", tab_id: "t", focused: false,
  agent_session: { source: "herdr:fake", agent: "fake", kind: "id", value: session }, revision: 1,
}) as AgentInfo;

function setup(options: { open?: Record<number, string[] | null>; agents?: AgentInfo[] | Error; support?: Partial<PastSessionSupport>; adapter?: Partial<HarnessAdapter>; enabled?: boolean } = {}) {
  const list = vi.fn(async () => ({ sessions: [1, 2, 3].map((n) => ({ id: id(n), ref: { kind: "id" as const, value: id(n) }, title: `Title ${n}`, updatedAtMs: 1000 * (10 - n) })), truncated: true }));
  const adapter: HarnessAdapter = {
    ...makeFakeAdapter(),
    resumeArgs: (ref) => ["--resume", ref.value],
    pastSessions: { processNames: ["fake"], isSessionId: () => true, list, openSessions: async ({ pid }) => options.open?.[pid] ?? null, ...options.support },
    ...options.adapter,
  };
  const request = mockBackendRequest(async (method) => {
    if (method !== "agent.list") throw new Error(method);
    if (options.agents instanceof Error) throw options.agents;
    return { type: "agent_list", agents: options.agents ?? [] };
  });
  let handler!: (input: unknown, ctx: unknown) => Promise<unknown>;
  const ctx = {
    deps: { harnesses: [adapter], readSettings: async () => ({ backendMode: "auto", enabled: () => options.enabled ?? true }) },
    resolver: createResolver([adapter]), backend: { resolve: async () => ({ req: request }) },
    check: async (path: string) => path, home: () => "/h", hostContext: () => ({ home: "/h", env: {} }),
  } as unknown as ManagementContext;
  registerPastSessionsRpc({ handle: ((_rpc: unknown, fn: typeof handler) => { handler = fn; }) as never }, ctx, {
    listProcesses: async () => Object.keys(options.open ?? {}).map((pid): LocalProcess => ({ pid: Number(pid), ppid: 1, name: "fake", argv: ["fake"] })),
    processAlive: () => true,
  });
  const call = async (input: object = {}): Promise<z.infer<typeof muxPastSessionsRpc.output>> =>
    muxPastSessionsRpc.output.parse(await handler({ provider: "mux-fake", cwd, ...input }, { paseo: { agents: { list: async () => { throw new Error("offline"); } } } }));
  return { call, list };
}

it("lists sessions with title, time and whether each can be resumed", async () => {
  const { call, list } = setup({ open: { 7: [id(2)] }, agents: [agent("t1", id(3)), agent("hc:remote/t2", id(1))] });
  const result = await call();
  expect(result).toMatchObject({ truncated: true, unavailable: null });
  expect(result.sessions.map(({ id: session, title, use }) => [session, title, use])).toEqual([
    [id(1), "Title 1", "free"], [id(2), "Title 2", "running"], [id(3), "Title 3", "running"],
  ]);
  expect(result.sessions[0]).toMatchObject({ refusal: null, updatedAt: new Date(9000).toISOString() });
  expect(result.sessions[1]).toMatchObject({ pane: null, refusal: expect.stringContaining("PID 7") });
  expect(result.sessions[2]).toMatchObject({ pane: { terminalId: "t1", paneId: "pane-t1", cwd, agentId: null }, refusal: expect.any(String) });
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ cwd, limit: 30 }));
});

it("an unreadable process makes the others unknown, and an unreachable backend changes nothing about that", async () => {
  const { call } = setup({ open: { 7: null }, agents: new Error("backend down") });
  const { sessions } = await call();
  expect(sessions.map((session) => session.use)).toEqual(["unknown", "unknown", "unknown"]);
  expect(sessions[0]!.refusal).toMatch(/couldn't tell/);
});

it("says why an agent has no list, and never lists for one that is off", async () => {
  expect(await setup({ adapter: { pastSessions: undefined } }).call()).toMatchObject({ sessions: [], unavailable: expect.any(String) });
  expect(await setup().call({ provider: "mux-other" })).toMatchObject({ sessions: [], unavailable: expect.any(String) });
  const missing = setup({ support: { unavailableReason: async () => "Install the helper." } });
  expect(await missing.call()).toMatchObject({ sessions: [], unavailable: "Install the helper." });
  expect(missing.list).not.toHaveBeenCalled();
  await expect(setup({ enabled: false }).call()).rejects.toThrow(/turned off/);
});

it("never logs titles or ids", async () => {
  const lines: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => { lines.push(args.map(String).join(" ")); });
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
  await setup({ open: { 7: null }, agents: [agent("t1", id(3))] }).call();
  vi.restoreAllMocks();
  expect(lines.join("\n")).not.toMatch(/Title|00000000-0000/);
});
