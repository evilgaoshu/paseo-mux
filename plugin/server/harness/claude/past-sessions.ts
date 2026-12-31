import { join } from "node:path";
import type { PastSession, PastSessionSupport } from "../past-session-types.js";
import {
  folderMatcher,
  isSameDirectory,
  isUuidSessionId,
  listNames,
  newestFiles,
  parseObject,
  pickerTitle,
  readFileEdges,
  ScanBudget,
} from "../kit/past-session-scan.js";
import { claudeConfigDir, claudeProjectsDir, encodeClaudeCwd, readClaudePidSessionId } from "./paths.js";
import { claudeGoalPrompt } from "./recorded-prompt.js";
import { extractUserPromptText } from "./transcript-entry.js";

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;

function readSession(lines: readonly string[], inFolder: (cwd: unknown) => boolean): { title: string | null } | null {
  let recordedHere = false;
  let conversation = false;
  let prompt: string | null = null;
  let named: string | null = null;
  let generated: string | null = null;
  let previous: Record<string, unknown> | undefined;
  for (const [lineIndex, line] of lines.entries()) {
    const raw = parseObject(line);
    if (!raw || typeof raw.type !== "string") continue;
    // A sub-agent transcript is marked on every message.
    if (raw.isSidechain === true) return null;
    // `/a/b-c` and `/a/b/c` share one project directory, so the folder recorded in the file decides.
    if (inFolder(raw.cwd)) recordedHere = true;
    if (raw.type === "custom-title") named = pickerTitle(raw.customTitle) ?? named;
    else if (raw.type === "ai-title") generated = pickerTitle(raw.aiTitle) ?? generated;
    else if (raw.type === "summary") generated = pickerTitle(raw.summary) ?? generated;
    else if (raw.type === "assistant") conversation = true;
    else if (raw.type === "user") {
      const goalPrompt = claudeGoalPrompt(raw, previous);
      const text = extractUserPromptText({ lineIndex, id: `line-${lineIndex}`, type: "user", raw, goalPrompt });
      if (text !== undefined) conversation = true;
      prompt ??= pickerTitle(text);
    }
    if (typeof raw.uuid === "string") previous = raw;
  }
  // Claude Code has nothing to resume in a file without a message.
  return recordedHere && conversation ? { title: named ?? generated ?? prompt } : null;
}

export const claudePastSessions: PastSessionSupport = {
  processNames: ["claude"],
  // `--resume` treats anything but a UUID as a search term or a session name.
  isSessionId: isUuidSessionId,
  async list({ cwd, host, limit, signal }) {
    const budget = new ScanBudget(undefined, signal);
    const inFolder = await folderMatcher(cwd);
    const dir = join(claudeProjectsDir(host), encodeClaudeCwd(cwd));
    // Only the files directly in the project directory: sub-agent transcripts are named `agent-*` or live deeper.
    const candidates = (await listNames(dir)).flatMap((name) => {
      const id = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : "";
      return isUuidSessionId(id) ? [{ path: join(dir, name), data: id }] : [];
    });
    const sessions: PastSession[] = [];
    let more = false;
    for (const { path, mtimeMs, data: id } of await newestFiles(candidates, budget)) {
      if (sessions.length >= limit) { more = true; break; }
      const edges = await readFileEdges(path, budget, HEAD_BYTES, TAIL_BYTES);
      if (budget.exhausted) break;
      const found = edges && readSession([...edges.head, ...edges.tail], inFolder);
      if (found) sessions.push({ id, ref: { kind: "id", value: id }, title: found.title, updatedAtMs: mtimeMs });
    }
    return { sessions, truncated: more || budget.exhausted };
  },
  async openSessions(process, { cwd, host }) {
    const env = await process.env();
    // Sessions live in the config directory, so a process with another one has none of these open.
    if (env && !(await isSameDirectory(claudeConfigDir({ home: env.HOME ?? host.home, env, cwd: (await process.cwd()) ?? undefined }), claudeConfigDir(host)))) {
      return [];
    }
    const id = await readClaudePidSessionId(process.pid, host).catch(() => null);
    if (id !== null) return [id];
    // No readable record (it is starting, or too old to write one). Claude Code only opens sessions of its own folder.
    const processCwd = await process.cwd();
    return processCwd !== null && processCwd !== cwd ? [] : null;
  },
};
