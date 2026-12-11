import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentInfoResultSchema, AgentListResultSchema } from "../server/backend/protocol.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../server/herdr-core/transport.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

interface MockHcCall {
  method: string;
  params: Record<string, unknown>;
}

const NEVER_REPLY = Symbol("NEVER_REPLY");

async function startMockHcServer(
  handler: (
    method: string,
    params: Record<string, unknown>,
    socket: Socket,
  ) => Promise<unknown> | unknown,
): Promise<{
  socketPath: string;
  calls: MockHcCall[];
  sockets: Socket[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "hc-targeted-lookup-"));
  const socketPath = join(dir, "default.sock");
  const calls: MockHcCall[] = [];
  const sockets: Socket[] = [];

  const server: Server = createServer((sock) => {
    sockets.push(sock);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: req.method, params: req.params ?? {} });
        if (req.method === "hello") {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { generation: 1, version: "0.1.23" } }) + "\n");
          continue;
        }
        void Promise.resolve()
          .then(() => handler(req.method, req.params ?? {}, sock))
          .then(
            (result) => {
              if (result === NEVER_REPLY) return;
              if (!sock.destroyed) {
                sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
              }
            },
            (err: unknown) => {
              const e = err as { kind?: string; message?: string };
              if (!sock.destroyed) {
                sock.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    error: { code: -32000, message: e.message ?? String(err), data: { kind: e.kind ?? "hc_error" } },
                  }) + "\n",
                );
              }
            },
          );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { socketPath, calls, sockets };
}

function makeAgentTerm(overrides: Record<string, unknown> = {}) {
  return {
    address: "t1",
    pid: 500,
    cwd: "/repo",
    state: "live",
    turn: 4,
    reported: true,
    title: "Claude Code",
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "paseo.name": "my-agent-name" },
    status: { app: "claude-code", state: "idle" },
    foreground: { pid: 501, name: "claude", argv: ["claude"], cwd: "/repo" },
    ...overrides,
  };
}

function makeShellTerm(overrides: Record<string, unknown> = {}) {
  return {
    address: "t1",
    pid: 500,
    cwd: "/repo",
    state: "live",
    turn: 0,
    reported: false,
    title: "zsh",
    labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
    status: null,
    foreground: { pid: 500, name: "zsh", argv: ["-zsh"], cwd: "/repo" },
    ...overrides,
  };
}

describe("HerdrCoreClient targeted lookup via terminal.get", () => {
  it("agent.list({ terminal_id: 'hc:t1' }) uses terminal.get with zero terminal.list calls when a live agent exists", async () => {
    const srv = await startMockHcServer((method, params) => {
      if (method === "terminal.get") {
        if (params.terminal === "t1") return makeAgentTerm({ address: "t1" });
        if (params.terminal === "box/t7") return makeAgentTerm({ address: "box/t7", cwd: "/remote" });
        throw { kind: "not_found", message: "not found" };
      }
      if (method === "terminal.list") {
        throw new Error("terminal.list must not be called for live targeted lookup");
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    const local = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "hc:t1" }));
    expect(local.agents).toHaveLength(1);
    expect(local.agents[0]).toMatchObject({ pane_id: "hc:t1", terminal_id: "hc:t1", agent: "claude", name: "my-agent-name" });

    const remote = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "hc:box/t7" }));
    expect(remote.agents).toHaveLength(1);
    expect(remote.agents[0]).toMatchObject({ pane_id: "hc:box/t7", terminal_id: "hc:box/t7", agent: "claude" });

    expect(srv.calls.filter((c) => c.method === "terminal.get").map((c) => c.params)).toEqual([
      { terminal: "t1" },
      { terminal: "box/t7" },
    ]);
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);
  });

  it("agent.list({ terminal_id: 'hc:t1' }) falls back to terminal.list on not_found, finished terminal, missing address, or plain shell", async () => {
    const recoveredAgent = makeAgentTerm({ address: "t2", labels: { "herdr.space": "sp1", "herdr.tab": "tb1", "paseo.name": "moved" } });
    let getBehavior: "not_found" | "finished" | "shell" | "null" = "not_found";

    const srv = await startMockHcServer((method) => {
      if (method === "terminal.get") {
        if (getBehavior === "not_found") throw { kind: "not_found", message: "terminal t1 gone" };
        if (getBehavior === "finished") return makeAgentTerm({ address: "t1", state: "finished" });
        if (getBehavior === "shell") return makeShellTerm({ address: "t1" });
        return null;
      }
      if (method === "terminal.list") {
        return { terminals: [recoveredAgent] };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    for (const mode of ["not_found", "finished", "shell", "null"] as const) {
      getBehavior = mode;
      const beforeList = srv.calls.filter((c) => c.method === "terminal.list").length;
      const result = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "hc:t1" }));
      expect(result.agents.map((a) => a.pane_id)).toEqual(["hc:t2"]);
      expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(beforeList + 1);
    }
  });

  it("agent.list({ terminal_id: 'hc:t1' }) propagates timeout, transport, and abort errors without falling back to terminal.list", async () => {
    let mode: "timeout" | "transport" | "rpc_error" = "transport";

    const srv = await startMockHcServer((method, _params, sock) => {
      if (method === "terminal.get") {
        if (mode === "timeout") return NEVER_REPLY;
        if (mode === "transport") {
          sock.destroy();
          return NEVER_REPLY;
        }
        throw { kind: "hc_error", message: "daemon overloaded" };
      }
      if (method === "terminal.list") {
        return { terminals: [makeAgentTerm({ address: "t1" })] };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    // 1. Pre-aborted signal propagates immediately (0 RPC calls, 0 terminal.list).
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client.request("agent.list", { terminal_id: "hc:t1" }, { signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // 2. Transport error propagates without falling back to terminal.list.
    mode = "transport";
    await expect(client.request("agent.list", { terminal_id: "hc:t1" })).rejects.toThrow(/socket closed/i);
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // 3. Non-not_found RPC error propagates without falling back to terminal.list.
    mode = "rpc_error";
    await expect(client.request("agent.list", { terminal_id: "hc:t1" })).rejects.toMatchObject({ code: "hc_error" });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // 4. In-flight abort propagates without falling back to terminal.list.
    mode = "timeout";
    const inFlightAbort = new AbortController();
    const abortingCall = client.request("agent.list", { terminal_id: "hc:t1" }, { signal: inFlightAbort.signal });
    await vi.waitFor(() => expect(srv.calls.filter((c) => c.method === "terminal.get").length).toBeGreaterThanOrEqual(3));
    inFlightAbort.abort();
    await expect(abortingCall).rejects.toMatchObject({ code: "aborted" });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // 5. Timeout on terminal.get propagates without falling back to terminal.list.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timedOutCall = client.request("agent.list", { terminal_id: "hc:t1" });
    const expectation = expect(timedOutCall).rejects.toThrow(/timed out.*terminal\.get/i);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 10);
    await expectation;
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);
  });

  it("agent.get('hc:t1') uses terminal.get with 0 terminal.list calls, while agent.get('my-agent-name') still uses terminal.list", async () => {
    let getMode: "live" | "not_found" | "finished" | "shell" = "live";
    const srv = await startMockHcServer((method, params) => {
      if (method === "terminal.get") {
        if (params.terminal !== "t1") throw { kind: "not_found", message: "not found" };
        if (getMode === "not_found") throw { kind: "not_found", message: "not found" };
        if (getMode === "finished") return makeAgentTerm({ address: "t1", state: "finished" });
        if (getMode === "shell") return makeShellTerm({ address: "t1" });
        return makeAgentTerm({ address: "t1" });
      }
      if (method === "terminal.list") {
        return { terminals: [makeAgentTerm({ address: "t1" })] };
      }
      if (method === "terminal.send") {
        return { turn: 5, started: true };
      }
      if (method === "terminal.label") {
        return { ok: true };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    // Direct hc: pane ID lookup -> terminal.get only (0 terminal.list).
    const byId = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "hc:t1" }));
    expect(byId.agent).toMatchObject({ pane_id: "hc:t1", name: "my-agent-name", agent: "claude" });
    expect(srv.calls.filter((c) => c.method === "terminal.get")).toHaveLength(1);
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // agent.prompt and agent.rename with hc: target also avoid terminal.list.
    await client.request("agent.prompt", { target: "hc:t1", text: "ping" });
    await client.request("agent.rename", { target: "hc:t1", name: "renamed" });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // not_found / finished / plain shell on hc: target -> BackendError("agent_not_found"), 0 terminal.list.
    for (const mode of ["not_found", "finished", "shell"] as const) {
      getMode = mode;
      await expect(client.request("agent.get", { target: "hc:t1" })).rejects.toMatchObject({ code: "agent_not_found" });
    }
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);

    // Name lookup -> uses terminal.list (never calls terminal.get with the agent name).
    const getsBeforeName = srv.calls.filter((c) => c.method === "terminal.get").length;
    const byName = AgentInfoResultSchema.parse(await client.request("agent.get", { target: "my-agent-name" }));
    expect(byName.agent).toMatchObject({ pane_id: "hc:t1", name: "my-agent-name" });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(1);
    expect(srv.calls.filter((c) => c.method === "terminal.get")).toHaveLength(getsBeforeName);
  });

  it("agent.get('hc:t1') propagates non-not_found errors without falling back to terminal.list", async () => {
    let mode: "rpc_error" | "transport" = "rpc_error";
    const srv = await startMockHcServer((method, _params, sock) => {
      if (method === "terminal.get") {
        if (mode === "transport") {
          sock.destroy();
          return NEVER_REPLY;
        }
        throw { kind: "hc_error", message: "daemon busy" };
      }
      if (method === "terminal.list") {
        return { terminals: [makeAgentTerm({ address: "t1" })] };
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    await expect(client.request("agent.get", { target: "hc:t1" })).rejects.toMatchObject({ code: "hc_error" });
    mode = "transport";
    await expect(client.request("agent.get", { target: "hc:t1" })).rejects.toThrow(/socket closed/i);
    const ac = new AbortController();
    ac.abort();
    await expect(client.request("agent.get", { target: "hc:t1" }, { signal: ac.signal })).rejects.toMatchObject({
      code: "aborted",
    });
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);
  });

  it("regression: targeted agent.list({ terminal_id: 'hc:t1' }) succeeds quickly even when terminal.list hangs/times out", async () => {
    const srv = await startMockHcServer((method, params) => {
      if (method === "terminal.list") {
        // Simulate a hung full-cluster SSH terminal.list that would time out after 5000ms.
        return NEVER_REPLY;
      }
      if (method === "terminal.get" && params.terminal === "t1") {
        return makeAgentTerm({ address: "t1" });
      }
      throw { kind: "not_found", message: "not found" };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {} });
    cleanups.push(() => client.dispose());

    const started = Date.now();
    const res = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "hc:t1" }));
    const elapsedMs = Date.now() - started;

    expect(res.agents).toHaveLength(1);
    expect(res.agents[0]?.pane_id).toBe("hc:t1");
    expect(elapsedMs).toBeLessThan(1000);
    expect(srv.calls.filter((c) => c.method === "terminal.get")).toHaveLength(1);
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(0);
  });

  it("keeps existing terminal.list behavior when terminal_id is omitted or not a valid hc pane address", async () => {
    const srv = await startMockHcServer((method) => {
      if (method === "terminal.list") {
        return { terminals: [makeAgentTerm({ address: "t1" })] };
      }
      if (method === "terminal.get") {
        throw new Error("terminal.get should not be called");
      }
      throw { kind: "unknown_method", message: method };
    });

    const client = createHerdrCoreClient({ socketPath: srv.socketPath, home: tmpdir(), env: {}, snapshotCacheTtlMs: 0 });
    cleanups.push(() => client.dispose());

    const all = AgentListResultSchema.parse(await client.request("agent.list", {}));
    expect(all.agents).toHaveLength(1);
    const invalidId = AgentListResultSchema.parse(await client.request("agent.list", { terminal_id: "hc:ws:sp1" }));
    expect(invalidId.agents).toHaveLength(1);
    expect(srv.calls.filter((c) => c.method === "terminal.list")).toHaveLength(2);
    expect(srv.calls.filter((c) => c.method === "terminal.get")).toHaveLength(0);
  });
});
