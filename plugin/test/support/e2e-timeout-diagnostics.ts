// Shared timeout diagnostics for daemon E2E integration tests (#436).
// IMPORTANT: Keep this module strictly Node-only (zero `playwright` imports, even `import type`,
// and zero DOM globals) so `tsconfig.json` (`test/typecheck-boundary.test.ts`) stays clean.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MuxOverview } from "../../shared/rpc.js";

const execFileAsync = promisify(execFile);

const DEFAULT_DIAGNOSTIC_PER_CALL_TIMEOUT_MS = 4_000;
const DEFAULT_DIAGNOSTIC_OVERALL_BUDGET_MS = 15_000;
const OUTER_ON_TIMEOUT_CAP_MS = 20_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) {
    throw new Error(`diagnostic timeout budget exhausted before ${label}`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface WaitForTimeoutInfo {
  label: string;
  timeoutMs: number;
  elapsedMs: number;
  attempts: number;
  lastError: unknown;
}

export interface WaitForOptions {
  intervalMs?: number;
  onTimeout?: (info: WaitForTimeoutInfo) => Promise<string> | string;
}

export async function waitForWithDiagnostics<T>(
  label: string,
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 30_000,
  options?: WaitForOptions,
): Promise<T> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const intervalMs = options?.intervalMs ?? 200;
  let attempts = 0;
  let lastError: unknown;
  while (Date.now() < deadline) {
    attempts += 1;
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const elapsedMs = Date.now() - startedAt;
  let diagnostics = "";
  if (options?.onTimeout) {
    try {
      diagnostics = await withTimeout(
        Promise.resolve(options.onTimeout({ label, timeoutMs, elapsedMs, attempts, lastError })),
        OUTER_ON_TIMEOUT_CAP_MS,
        "onTimeout diagnostics",
      );
    } catch (diagError) {
      diagnostics = `[diagnostics collection failed: ${String(diagError)}]`;
    }
  }
  const suffix = diagnostics ? `\n--- timeout diagnostics ---\n${diagnostics}\n--- end timeout diagnostics ---` : "";
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}${suffix}`);
}

export function summarizeOverviewForDiagnostics(overview: MuxOverview | undefined): unknown {
  if (!overview) return null;
  return {
    connection: overview.connection,
    backends: overview.backends,
    workspaces: overview.workspaces.map((ws) => ({
      backend: ws.backend,
      workspaceId: ws.workspaceId,
      number: ws.number,
      label: ws.label,
      cwd: ws.cwd,
      status: ws.status,
      focused: ws.focused,
      tabs: ws.tabs.map((tab) => ({
        tabId: tab.tabId,
        number: tab.number,
        label: tab.label,
        status: tab.status,
        focused: tab.focused,
        agents: tab.agents.map((a) => ({
          backend: a.backend,
          terminalId: a.terminalId,
          paneId: a.paneId,
          paseoAgentId: a.paseoAgentId,
          duplicateChatIds: a.duplicateChatIds,
          kind: a.kind,
          harness: a.harness,
          provider: a.provider,
          plain: a.plain,
          status: a.status,
          program: a.program,
          isShell: a.isShell,
          pid: a.pid ?? null,
          tty: a.tty ?? null,
          name: a.name,
          title: a.title,
          cwd: a.cwd,
          sessionRef: a.sessionRef,
          closeIdentity: a.closeIdentity ?? null,
          stateChangeSeq: a.stateChangeSeq,
          stateChangedAt: a.stateChangedAt,
        })),
      })),
    })),
  };
}

function collectNumericPids(value: unknown, out: Set<number>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectNumericPids(item, out);
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (/pid$/i.test(key) && typeof val === "number" && Number.isInteger(val) && val > 1) {
      out.add(val);
    } else if (val && typeof val === "object") {
      collectNumericPids(val, out);
    }
  }
}

async function tailFile(path: string, maxLines: number): Promise<string> {
  try {
    const content = await readFile(path, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const slice = lines.slice(-maxLines);
    return `[${path}: showing ${slice.length}/${lines.length} lines]\n${slice.join("\n")}`;
  } catch (error) {
    return `[${path}: unreadable (${String(error)})]`;
  }
}

async function collectProcessSnapshot(seedPids: ReadonlySet<number>, sandboxRoot?: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid=,tty=,stat=,comm=,args="], {
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const rows: Array<{ pid: number; ppid: number; line: string }> = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const match = /^(\d+)\s+(\d+)\s+/.exec(trimmed);
      if (!match) continue;
      rows.push({ pid: Number(match[1]), ppid: Number(match[2]), line: trimmed });
    }
    const interesting = new Set<number>(seedPids);
    if (sandboxRoot) {
      for (const row of rows) {
        if (row.line.includes(sandboxRoot)) interesting.add(row.pid);
      }
    }
    // Expand descendants of any interesting PID.
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of rows) {
        if (interesting.has(row.ppid) && !interesting.has(row.pid)) {
          interesting.add(row.pid);
          grew = true;
        }
      }
    }
    const matched = rows.filter((row) => interesting.has(row.pid)).map((row) => row.line);
    return matched.length > 0
      ? `PID PPID PGID TTY STAT COMM ARGS\n${matched.join("\n")}`
      : "(no matching processes found)";
  } catch (error) {
    return `(ps failed: ${String(error)})`;
  }
}

function truncateText(text: string, maxLines: number, maxChars: number): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const tail = lines.slice(-maxLines).join("\n");
  return tail.length > maxChars ? `...${tail.slice(-maxChars)}` : tail;
}

export interface DiagnosticClient {
  fetchAgent(agentId: string): Promise<unknown>;
  fetchAgents(): Promise<unknown>;
  fetchAgentTimeline?(agentId: string): Promise<unknown>;
  getPluginLogs(pluginId: string): Promise<unknown>;
}

const SESSION_EVENT_RE = /session_frozen|occupant_replaced|session_disconnected|paseo-mux:session/i;

function extractMatchingLines(text: string, pattern: RegExp, maxMatches = 40): string[] {
  const matches: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (pattern.test(line)) matches.push(line);
  }
  return matches.slice(-maxMatches);
}

async function grepFile(path: string, pattern: RegExp, maxMatches = 40): Promise<string> {
  try {
    const content = await readFile(path, "utf8");
    const matches = extractMatchingLines(content, pattern, maxMatches);
    return matches.length > 0 ? `[${path}: ${matches.length} matching lines]\n${matches.join("\n")}` : `[${path}: 0 matches]`;
  } catch (error) {
    return `[${path}: unreadable (${String(error)})]`;
  }
}

function summarizeTimelineForDiagnostics(timeline: unknown): unknown {
  if (!timeline || typeof timeline !== "object") return timeline;
  const obj = timeline as { entries?: unknown[]; items?: unknown[] };
  const list = Array.isArray(obj.entries) ? obj.entries : Array.isArray(obj.items) ? obj.items : null;
  if (!list) return timeline;
  return { total: list.length, tail: list.slice(-20) };
}

export interface HerdrCoreOverviewTimeoutDiagnosticsParams {
  info: WaitForTimeoutInfo;
  expectedAgentIds: readonly string[];
  expectedWorkspaceId?: string;
  lastOverview: MuxOverview | undefined;
  fetchOverview?: () => Promise<MuxOverview>;
  hc: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  client: DiagnosticClient;
  pluginId: string;
  paseoHome: string;
  daemonLogPath: string;
  sandboxRoot?: string;
  maxLogLines?: number;
  perCallTimeoutMs?: number;
  overallBudgetMs?: number;
}

export async function collectHerdrCoreOverviewTimeoutDiagnostics(
  params: HerdrCoreOverviewTimeoutDiagnosticsParams,
): Promise<string> {
  const maxLogLines = params.maxLogLines ?? 60;
  const perCallTimeoutMs = params.perCallTimeoutMs ?? DEFAULT_DIAGNOSTIC_PER_CALL_TIMEOUT_MS;
  const budgetDeadline = Date.now() + (params.overallBudgetMs ?? DEFAULT_DIAGNOSTIC_OVERALL_BUDGET_MS);
  const sections: string[] = [];
  const seedPids = new Set<number>();

  const runBounded = <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const remaining = budgetDeadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new Error(`diagnostic budget exhausted before ${label}`));
    }
    return withTimeout(fn(), Math.min(perCallTimeoutMs, remaining), label);
  };

  sections.push(
    `[summary] ${JSON.stringify({
      label: params.info.label,
      timeoutMs: params.info.timeoutMs,
      elapsedMs: params.info.elapsedMs,
      attempts: params.info.attempts,
      lastError: params.info.lastError ? String(params.info.lastError) : null,
      expectedWorkspaceId: params.expectedWorkspaceId ?? null,
      expectedAgentIds: params.expectedAgentIds,
    })}`,
  );

  // 1. Last mux.overview (or a fresh one if the loop never got one).
  let overviewToDump = params.lastOverview;
  let overviewSource = "last_poll";
  if (!overviewToDump && params.fetchOverview) {
    try {
      overviewToDump = await runBounded("mux.overview", () => params.fetchOverview!());
      overviewSource = "fresh_on_timeout";
    } catch (error) {
      sections.push(`[mux.overview] fresh fetch failed: ${String(error)}`);
    }
  }
  if (overviewToDump) {
    collectNumericPids(overviewToDump, seedPids);
    sections.push(
      `[mux.overview (${overviewSource})]\n${JSON.stringify(summarizeOverviewForDiagnostics(overviewToDump), null, 2)}`,
    );
  } else {
    sections.push("[mux.overview] <none>");
  }

  // 2. Direct herdr-core CLI state against the isolated sandbox socket (`hc`).
  const expectedSpace =
    params.expectedWorkspaceId?.startsWith("hc:ws:") ? params.expectedWorkspaceId.slice("hc:ws:".length) : undefined;
  try {
    const { stdout } = await runBounded("hc server status", () => params.hc(["server", "status", "--json"]));
    const parsed = JSON.parse(stdout) as unknown;
    collectNumericPids(parsed, seedPids);
    sections.push(`[hc server status --json]\n${JSON.stringify(parsed, null, 2)}`);
  } catch (error) {
    sections.push(`[hc server status --json] failed: ${String(error)}`);
  }

  let hcAddresses: string[] = [];
  try {
    const { stdout } = await runBounded("hc ls --all", () => params.hc(["ls", "--all", "--json"]));
    const parsed = JSON.parse(stdout) as { terminals?: Array<{ address?: string }> } | Array<{ address?: string }>;
    collectNumericPids(parsed, seedPids);
    sections.push(`[hc ls --all --json]\n${JSON.stringify(parsed, null, 2)}`);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.terminals) ? parsed.terminals : [];
    hcAddresses = list
      .map((t) => (typeof t?.address === "string" ? t.address : ""))
      .filter((addr): addr is string => addr.length > 0)
      .slice(0, 16);
  } catch (error) {
    sections.push(`[hc ls --all --json] failed: ${String(error)}`);
  }

  if (hcAddresses.length > 0) {
    const details: Array<{ address: string; inExpectedWorkspace?: boolean; get?: unknown; screenTail?: string; error?: string }> = [];
    for (const address of hcAddresses) {
      if (Date.now() >= budgetDeadline) {
        details.push({ address, error: "skipped: diagnostic budget exhausted" });
        continue;
      }
      try {
        const { stdout } = await runBounded(`hc get ${address}`, () => params.hc(["get", address, "--json"]));
        const getObj = JSON.parse(stdout) as { labels?: Record<string, string> };
        collectNumericPids(getObj, seedPids);
        let screenTail: string | undefined;
        try {
          const readRes = await runBounded(`hc read ${address}`, () => params.hc(["read", address]));
          screenTail = truncateText(readRes.stdout, 20, 1200);
        } catch (readErr) {
          screenTail = `(hc read failed: ${String(readErr)})`;
        }
        details.push({
          address,
          ...(expectedSpace ? { inExpectedWorkspace: getObj?.labels?.["herdr.space"] === expectedSpace } : {}),
          get: getObj,
          screenTail,
        });
      } catch (error) {
        details.push({ address, error: String(error) });
      }
    }
    sections.push(`[hc get + read]\n${JSON.stringify(details, null, 2)}`);
  }

  // 3. Local process snapshot for herdr-core / sandbox PIDs.
  try {
    sections.push(
      `[ps snapshot]\n${await runBounded("ps snapshot", () => collectProcessSnapshot(seedPids, params.sandboxRoot))}`,
    );
  } catch (error) {
    sections.push(`[ps snapshot]\n(skipped: ${String(error)})`);
  }

  // 4. Paseo client agents (expected agents, timelines, + summary of all agents).
  const fetchedAgents: Record<string, unknown> = {};
  const fetchedTimelines: Record<string, unknown> = {};
  for (const agentId of params.expectedAgentIds) {
    try {
      fetchedAgents[agentId] = await runBounded(`fetchAgent(${agentId})`, () => params.client.fetchAgent(agentId));
    } catch (error) {
      fetchedAgents[agentId] = { error: String(error) };
    }
    if (params.client.fetchAgentTimeline) {
      const fetchTimeline = params.client.fetchAgentTimeline.bind(params.client);
      try {
        fetchedTimelines[agentId] = summarizeTimelineForDiagnostics(
          await runBounded(`fetchAgentTimeline(${agentId})`, () => fetchTimeline(agentId)),
        );
      } catch (error) {
        fetchedTimelines[agentId] = { error: String(error) };
      }
    }
  }
  sections.push(`[client.fetchAgent]\n${JSON.stringify(fetchedAgents, null, 2)}`);
  if (params.client.fetchAgentTimeline) {
    sections.push(`[client.fetchAgentTimeline]\n${JSON.stringify(fetchedTimelines, null, 2)}`);
  }

  try {
    const allAgents = await runBounded("fetchAgents", () => params.client.fetchAgents());
    sections.push(`[client.fetchAgents]\n${JSON.stringify(allAgents, null, 2)}`);
  } catch (error) {
    sections.push(`[client.fetchAgents] failed: ${String(error)}`);
  }

  // 5. Plugin logs (session/freeze matches across all entries + tail of stdout/stderr entries).
  try {
    const rawLogs = await runBounded("getPluginLogs", () => params.client.getPluginLogs(params.pluginId));
    if (Array.isArray(rawLogs)) {
      const sessionMatches = rawLogs.filter((entry) => SESSION_EVENT_RE.test(JSON.stringify(entry)));
      sections.push(
        `[plugin logs: session/freeze matches (${sessionMatches.length}/${rawLogs.length})]\n${JSON.stringify(sessionMatches.slice(-40), null, 2)}`,
      );
      const slice = rawLogs.slice(-maxLogLines);
      sections.push(
        `[plugin logs tail (${slice.length}/${rawLogs.length})]\n${JSON.stringify(slice, null, 2)}`,
      );
    } else {
      sections.push(`[plugin logs]\n${JSON.stringify(rawLogs, null, 2)}`);
    }
  } catch (error) {
    sections.push(`[plugin logs] failed: ${String(error)}`);
  }

  // 6. Daemon log files (fast local reads; always collected even if RPC/CLI budget ran out).
  const daemonLogFile = join(params.paseoHome, "daemon.log");
  sections.push(`[daemon.log session/freeze matches]\n${await grepFile(daemonLogFile, SESSION_EVENT_RE)}`);
  sections.push(`[daemon.out session/freeze matches]\n${await grepFile(params.daemonLogPath, SESSION_EVENT_RE)}`);
  sections.push(`[daemon.log tail]\n${await tailFile(daemonLogFile, maxLogLines)}`);
  sections.push(`[daemon.out tail]\n${await tailFile(params.daemonLogPath, maxLogLines)}`);

  return sections.join("\n\n");
}
