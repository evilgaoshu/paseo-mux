import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { AgentPidSessionContext } from "../../backend/agent-probes.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import type { PastSession, PastSessionSupport } from "../past-session-types.js";
import {
  folderMatcher,
  isUuidSessionId,
  listNames,
  newestFiles,
  pickerTitle,
  readFileEdges,
  ScanBudget,
} from "../kit/past-session-scan.js";
import { piCompanionInstallStatus } from "./companion-install.js";
import { piSessionDir } from "./session-path.js";
import { piUserText } from "./to-provider-items.js";
import { parsePiEntryLine, parsePiHeader, piTitle, record, type PiEntry } from "./transcript.js";

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 64 * 1024;

function promptText(entry: PiEntry): string | null {
  const message = entry.type === "message" ? record(entry.message) : undefined;
  if (message?.role !== "user") return null;
  if (!Array.isArray(message.content)) return pickerTitle(piUserText(message.content));
  for (const block of message.content) {
    const text = record(block)?.type === "text" ? pickerTitle(piUserText(record(block)?.text)) : null;
    if (text) return text;
  }
  return null;
}

export function createPiPastSessions(
  readPidSessionRef: (pid: number, ctx?: AgentPidSessionContext) => Promise<AgentSessionRef | null>,
): PastSessionSupport {
  return {
    processNames: ["pi"],
    // `--session` accepts an id prefix, so only a full id is taken, and Pi is then given the file it belongs to.
    isSessionId: isUuidSessionId,
    async unavailableReason({ env, home }) {
      if ((await piCompanionInstallStatus(env as NodeJS.ProcessEnv, home)).state === "current") return null;
      return "Resuming a Pi session needs the current Pi input companion, which tells Mux which session each running Pi has open. Install or update it in Settings → Plugins → Mux → Pi input companion.";
    },
    unknownHint: "It runs without the current Pi input companion, or without a saved session.",
    async list({ cwd, host, limit, signal }) {
      const budget = new ScanBudget(undefined, signal);
      const inFolder = await folderMatcher(cwd);
      const dir = await realpath(await piSessionDir({ cwd, home: host.home, env: host.env as NodeJS.ProcessEnv, signal })).catch(() => null);
      if (!dir) return { sessions: [], truncated: false };
      const candidates = (await listNames(dir)).filter((name) => name.endsWith(".jsonl")).map((name) => ({ path: join(dir, name), data: null }));
      const sessions: PastSession[] = [];
      const copies = new Set<string>();
      let more = false;
      for (const { path, mtimeMs } of await newestFiles(candidates, budget)) {
        if (sessions.length >= limit) { more = true; break; }
        const edges = await readFileEdges(path, budget, HEAD_BYTES, TAIL_BYTES);
        if (budget.exhausted) break;
        const header = parsePiHeader(edges?.head[0] ?? "");
        if (!edges || !header || !isUuidSessionId(header.id) || !inFolder(header.cwd)) continue;
        if (sessions.some((session) => session.id === header.id)) { copies.add(header.id); continue; }
        const entries = [...edges.head.slice(1), ...edges.tail].flatMap((line, index) => parsePiEntryLine(line, index + 1) ?? []);
        let title = piTitle(entries) ?? null;
        for (const entry of entries) title ??= promptText(entry);
        sessions.push({ id: header.id, ref: { kind: "path", value: path }, title: pickerTitle(title), updatedAtMs: mtimeMs });
      }
      // Two files with one id: which one was meant can't be told.
      return { sessions: sessions.filter((session) => !copies.has(session.id)), truncated: more || budget.exhausted };
    },
    // Pi overwrites its command line, so only the companion can tell. It also answers null for a Pi without a session file.
    async openSessions(process, { host }) {
      const ref = await readPidSessionRef(process.pid, host).catch(() => null);
      return ref ? [ref.value, await realpath(ref.value).catch(() => ref.value)] : null;
    },
  };
}
