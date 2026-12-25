import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { agyBrainRoot, agyDataDir, agyTranscriptCandidates, readAgyPidSessionIds } from "./paths.js";
import { cleanAgyUserContent } from "./to-provider-items.js";

const CACHE_MAX_BYTES = 16 * 1024 * 1024;
const HEAD_BYTES = 128 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

async function readJson(path: string, budget: ScanBudget): Promise<Record<string, unknown>> {
  const edges = await readFileEdges(path, budget, CACHE_MAX_BYTES);
  return record(edges && parseObject(edges.head.join("\n")));
}

function workspacePath(uri: unknown): string | null {
  try {
    return typeof uri === "string" && uri.startsWith("file://") ? fileURLToPath(uri) : null;
  } catch {
    return null;
  }
}

/**
 * Conversations of the folder, id -> title. agy keeps no folder in the transcript, so this reads its two JSON caches: the
 * metadata of every conversation (agy rewrites it when it starts) and the latest conversation of each folder. The SQLite
 * database next to them is never opened, because even a read-only connection creates files beside it.
 */
async function conversationsOf(cwd: string, dataDir: string, budget: ScanBudget): Promise<Map<string, string | null>> {
  const inFolder = await folderMatcher(cwd);
  const found = new Map<string, string | null>();
  const metadata = record((await readJson(join(dataDir, "cache", "conversation_metadata.json"), budget)).conversations);
  for (const [id, value] of Object.entries(metadata)) {
    const entry = record(value);
    const summary = record(entry.summary);
    if (!isUuidSessionId(id) || entry.is_internal === true) continue;
    if (summary.Internal === true || summary.Archived === true || summary.Cloud === true || summary.Bot === true) continue;
    if (!Array.isArray(summary.WorkspaceURIs) || !summary.WorkspaceURIs.some((uri) => inFolder(workspacePath(uri)))) continue;
    found.set(id, pickerTitle(summary.Title) ?? pickerTitle(summary.Preview));
  }
  for (const [folder, id] of Object.entries(await readJson(join(dataDir, "cache", "last_conversations.json"), budget))) {
    if (typeof id === "string" && isUuidSessionId(id) && !(id in metadata) && inFolder(folder)) found.set(id, null);
  }
  return found;
}

async function firstPrompt(path: string, budget: ScanBudget): Promise<string | null> {
  for (const line of (await readFileEdges(path, budget, HEAD_BYTES))?.head ?? []) {
    const entry = parseObject(line);
    if (entry?.type !== "USER_INPUT" || typeof entry.content !== "string") continue;
    const title = pickerTitle(cleanAgyUserContent(entry.content));
    if (title) return title;
  }
  return null;
}

export const agyPastSessions: PastSessionSupport = {
  processNames: ["agy"],
  isSessionId: isUuidSessionId,
  async list({ cwd, host, limit, signal }) {
    const budget = new ScanBudget(undefined, signal);
    const titles = await conversationsOf(cwd, agyDataDir(host), budget);
    const children = new Set<string>();
    const candidates: { path: string; data: string }[] = [];
    for (const id of titles.keys()) {
      if (!budget.takeEntry()) break;
      const paths = agyTranscriptCandidates(id, host)!;
      candidates.push({ path: paths.full, data: id }, { path: paths.compact, data: id });
      // A parent records each sub-agent conversation it started as `<child id>.json`.
      for (const name of await listNames(join(agyBrainRoot(host), id, ".system_generated", "subagents"))) children.add(name.replace(/\.json$/, ""));
    }
    const sessions: PastSession[] = [];
    const seen = new Set<string>();
    let more = false;
    // Without a transcript the chat would have no history.
    for (const { path, mtimeMs, data: id } of await newestFiles(candidates, budget)) {
      if (children.has(id) || seen.has(id)) continue;
      if (sessions.length >= limit) { more = true; break; }
      seen.add(id);
      const title = titles.get(id) ?? (await firstPrompt(path, budget));
      if (budget.exhausted) break;
      sessions.push({ id, ref: { kind: "id", value: id }, title, updatedAtMs: mtimeMs });
    }
    return { sessions, truncated: more || budget.exhausted };
  },
  // agy holds a lock per open conversation.
  openSessions: (process, { host }) => readAgyPidSessionIds(process.pid, { ...host, fresh: true }).catch(() => null),
};
