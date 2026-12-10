import { useEffect, useState } from "react";

/**
 * Paseo agent IDs whose chat is open, foregrounded and focused on this client right now (see `MuxChatViewer`).
 *
 * The overview masks `finishedUnseen` for these agents at read time (`useOverview`'s `select`) instead of writing an
 * optimistic clear into the query cache: a cache write can be overwritten by any overview response computed before the
 * daemon handled `mux.pane.seen`, while a read-time mask holds for as long as the chat is actually being viewed and needs
 * no `cancelQueries` (which would abort the refetch that the same focus/foreground event just started).
 */
const counts = new Map<string, number>();
let snapshot: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = new Set(counts.keys());
  for (const listener of listeners) listener();
}

/** Marks `agentId` as viewed until the returned release is called (idempotent; nested viewers are reference counted). */
export function markAgentViewed(agentId: string): () => void {
  counts.set(agentId, (counts.get(agentId) ?? 0) + 1);
  publish();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (counts.get(agentId) ?? 1) - 1;
    if (next > 0) counts.set(agentId, next);
    else counts.delete(agentId);
    publish();
  };
}

/** Current set of viewed agent IDs (a new object on every change; stable otherwise). */
export function viewedAgentIds(): ReadonlySet<string> {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-renders when the set of viewed agent IDs changes. */
export function useViewedAgentIds(): ReadonlySet<string> {
  const [current, setCurrent] = useState(viewedAgentIds);
  useEffect(() => {
    // Catch a change between render and subscribe, then follow every later one.
    setCurrent(viewedAgentIds());
    return subscribe(() => setCurrent(viewedAgentIds()));
  }, []);
  return current;
}
