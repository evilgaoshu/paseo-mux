import { join } from "node:path";
import type { PastSession, PastSessionSupport } from "../past-session-types.js";
import {
  folderMatcher,
  isUuidSessionId,
  listNames,
  newestFiles,
  parseObject,
  pickerTitle,
  readFileEdges,
  ScanBudget,
} from "../kit/past-session-scan.js";
import { extractCodexUserMessageText } from "./message-text.js";
import { codexHome, extractCodexSessionIdFromRolloutFilename, readCodexPidSessionIds } from "./paths.js";

/** `session_meta` carries the base instructions (about 20 KB), and injected context comes before the first prompt. */
const HEAD_BYTES = 128 * 1024;
const TITLE_HEAD_BYTES = 512 * 1024;
/** `codex exec` and MCP runs were never interactive sessions. */
const NON_INTERACTIVE_SOURCES = new Set(["exec", "mcp"]);

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** Rollout files, newest day directory first; archived sessions are left out. */
async function rolloutCandidates(sessionsRoot: string, budget: ScanBudget): Promise<{ path: string; data: string }[]> {
  const found: { path: string; data: string }[] = [];
  const add = (dir: string, names: readonly string[]) => {
    for (const name of names) {
      const id = extractCodexSessionIdFromRolloutFilename(name);
      if (id && isUuidSessionId(id)) found.push({ path: join(dir, name), data: id });
    }
  };
  const subdirs = async (dir: string, pattern: RegExp) =>
    (budget.takeEntry() ? await listNames(dir) : []).filter((name) => pattern.test(name)).sort().reverse();
  add(sessionsRoot, await listNames(sessionsRoot));
  for (const year of await subdirs(sessionsRoot, /^\d{4}$/)) {
    for (const month of await subdirs(join(sessionsRoot, year), /^\d{2}$/)) {
      for (const day of await subdirs(join(sessionsRoot, year, month), /^\d{2}$/)) {
        if (!budget.takeEntry()) return found;
        const dir = join(sessionsRoot, year, month, day);
        add(dir, await listNames(dir));
      }
    }
  }
  return found;
}

function firstPrompt(lines: readonly string[]): string | null {
  for (const line of lines) {
    const entry = parseObject(line);
    const payload = record(entry?.payload);
    if (!payload) continue;
    let text: unknown;
    if (entry!.type === "response_item" && payload.type === "message" && payload.role === "user") text = extractCodexUserMessageText(payload.content, payload.internal_chat_message_metadata_passthrough);
    else if (entry!.type === "event_msg" && payload.type === "user_message") text = payload.message ?? payload.text;
    else if (entry!.type === "event_msg" && payload.type === "thread_goal_updated") {
      // A session started with `/goal` has no typed prompt: every message the model got is a hidden one.
      const objective = record(payload.goal)?.objective;
      if (typeof objective === "string") text = `/goal ${objective}`;
    }
    const title = pickerTitle(text);
    if (title) return title;
  }
  return null;
}

export const codexPastSessions: PastSessionSupport = {
  // Also `codex app-server`: the shared daemon has the sessions of every client open.
  processNames: ["codex"],
  // `codex resume` reads anything but a UUID as a session name.
  isSessionId: isUuidSessionId,
  async list({ cwd, host, limit, signal }) {
    const budget = new ScanBudget(undefined, signal);
    const inFolder = await folderMatcher(cwd);
    const files = await newestFiles(await rolloutCandidates(join(codexHome(host), "sessions"), budget), budget);
    const sessions: PastSession[] = [];
    const seen = new Set<string>();
    let more = false;
    for (const { path, mtimeMs, data: id } of files) {
      if (sessions.length >= limit) { more = true; break; }
      if (seen.has(id)) continue;
      const edges = await readFileEdges(path, budget, HEAD_BYTES);
      if (budget.exhausted) break;
      const first = edges?.head[0] ? parseObject(edges.head[0]) : null;
      const meta = first?.type === "session_meta" ? record(first.payload) : null;
      if (!edges || !meta || meta.id !== id || !inFolder(meta.cwd)) continue;
      // A sub-agent's `source` is an object naming its parent; older versions record none.
      if (meta.source !== undefined && (typeof meta.source !== "string" || NON_INTERACTIVE_SOURCES.has(meta.source))) continue;
      if (meta.thread_source === "subagent") continue;
      seen.add(id);
      let title = firstPrompt(edges.head);
      if (!title) {
        title = firstPrompt((await readFileEdges(path, budget, TITLE_HEAD_BYTES))?.head ?? []);
        if (budget.exhausted) break;
      }
      sessions.push({ id, ref: { kind: "id", value: id }, title, updatedAtMs: mtimeMs });
    }
    return { sessions, truncated: more || budget.exhausted };
  },
  // Codex keeps the rollout and its writer lock open while a session is loaded.
  openSessions: (process, { host }) => readCodexPidSessionIds(process.pid, host).catch(() => null),
};
