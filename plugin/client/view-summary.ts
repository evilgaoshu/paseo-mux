import { classifyBackendHealth } from "./backend-health.js";
import { clockTextMs, formatSpan } from "./time.js";
import type { BackendKind, BackendsHealth } from "../shared/rpc.js";

export interface BackendSummaryOptions {
  /** Query error from the latest overview refresh; prevents showing a stale "Connected" status. */
  error?: unknown;
  /** True when the host or overview subscription is reconnecting past the anti-flicker grace window. */
  reconnecting?: boolean;
  /** Device timestamp (ms) of the last successful overview fetch. */
  lastUpdatedAt?: number | null;
  /** Reference device timestamp (ms) for deciding whether `lastUpdatedAt` is today or computing elapsed time. */
  nowMs?: number;
  /** Optional IANA time zone (for deterministic tests). */
  timeZone?: string;
}

/** The header's one-line backend status: which backends answered, coloured by whether anything enabled is down. */
export function backendSummary(
  connection: { status: "connected" } | { status: "unavailable" } | null | undefined,
  backends: BackendsHealth | undefined,
  options?: BackendSummaryOptions,
): { tone: "success" | "warning" | "danger" | "muted"; text: string } {
  if (!connection) {
    if (options?.error) return { tone: "danger", text: "Connection error" };
    return { tone: "muted", text: "Connecting…" };
  }
  if (options?.reconnecting) {
    const tone = connection.status === "connected" ? "warning" : "danger";
    if (typeof options.lastUpdatedAt === "number" && options.lastUpdatedAt > 0) {
      const span = formatSpan(((options.nowMs ?? Date.now()) - options.lastUpdatedAt) / 1000, true);
      return { tone, text: `Reconnecting… · updated ${span} ago` };
    }
    return { tone, text: "Reconnecting…" };
  }
  if (options?.error) {
    const updated =
      typeof options.lastUpdatedAt === "number" && options.lastUpdatedAt > 0
        ? clockTextMs(options.lastUpdatedAt, options.nowMs ?? Date.now(), options.timeZone)
        : null;
    return {
      tone: connection.status === "connected" ? "warning" : "danger",
      text: updated ? `May be stale · updated ${updated}` : "May be stale",
    };
  }
  if (connection.status !== "connected") return { tone: "danger", text: "No backend reachable" };
  if (!backends) return { tone: "success", text: "Connected" };
  const enabled: Array<{
    kind: BackendKind;
    label: string;
    health: NonNullable<BackendsHealth["herdrCore"] | BackendsHealth["rex"] | BackendsHealth["tmux"]>;
  }> = [];
  if (backends.herdrCore?.enabled) enabled.push({ kind: "herdr-core", label: "herdr-core", health: backends.herdrCore });
  if (backends.rex?.enabled) enabled.push({ kind: "rex", label: "Rex (Experimental)", health: backends.rex });
  if (backends.tmux.enabled) enabled.push({ kind: "tmux", label: "tmux", health: backends.tmux });
  const up = enabled.filter((entry) => entry.health.available).map((entry) => entry.label);
  const down = enabled.filter((entry) => classifyBackendHealth(entry.kind, entry.health).countsAsDown).length;
  if (down === 0) {
    return { tone: "success", text: up.join(" · ") || "Connected" };
  }
  return { tone: "warning", text: [up.join(" · ") || "Connected", `${down} down`].join(" · ") };
}
