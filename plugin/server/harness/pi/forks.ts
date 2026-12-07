import { dirname, join } from "node:path";
import type { NativeFork } from "../types.js";
import {
  inPiForkRoot,
  isOfficialPiRef,
  normalizePiSessionPath,
  piAgentDir,
  piScanBudget,
  piSessionDir,
  readPiHeader,
  scanPiFiles,
  type PiPathContext,
  type PiSessionRef,
  type ResolvedPiSession,
} from "./session-path.js";

export interface PiForkContext extends PiPathContext {
  /** Session references from the same pinned backend daemon, if available. */
  officialRefs?: readonly PiSessionRef[];
}

export async function findPiForks(
  locator: ResolvedPiSession,
  signal?: AbortSignal,
  context?: PiForkContext,
): Promise<NativeFork[]> {
  const parent = normalizePiSessionPath(locator.path);
  if (!parent) return [];
  try {
    const check = piScanBudget(signal ?? context?.signal);
    check();
    const parentHeader = await readPiHeader(parent);
    if (!parentHeader || (locator.expectedSessionId && parentHeader.id !== locator.expectedSessionId)) return [];
    const siblings = dirname(parent);
    const roots = context ? [siblings, await piSessionDir(context)] : [siblings];
    const profileRoot = context ? join(piAgentDir(context), "sessions") : undefined;
    const visited = new Set([parent]);
    const matches: NativeFork[] = [];

    async function consider(path: string) {
      if (visited.has(path)) return;
      visited.add(path);
      const header = await readPiHeader(path);
      if (!header?.parentSession || header.id === parentHeader?.id || normalizePiSessionPath(header.parentSession) !== parent) return;
      matches.push({ path, sessionId: header.id });
    }

    for await (const path of scanPiFiles(siblings, false, check)) await consider(path);
    for (const ref of context?.officialRefs ?? []) {
      check();
      if (ref.kind !== "path" || !isOfficialPiRef(ref)) continue;
      const path = normalizePiSessionPath(ref.value);
      if (path && inPiForkRoot(path, roots, profileRoot)) await consider(path);
    }
    check();
    return matches.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    return [];
  }
}
