import type { BackendHealthReason, BackendKind, BackendsHealth } from "../shared/rpc.js";
import type { StatusTone } from "./helpers.js";

/** User-facing status label for a single terminal backend row. */
export type BackendStatusLabel =
  | "Connected"
  | "Available"
  | "Not installed"
  | "Not running"
  | "Failed"
  | "Unavailable"
  | "Disabled";

/** Minimal backend health entry shape shared by `mux.overview` and `mux.diagnostics`. */
export interface BackendHealthEntryLike {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly reason?: BackendHealthReason;
  readonly configured?: boolean;
  readonly wasAvailable?: boolean;
  readonly error?: string | null;
}

/** Semantic classification of a backend's health state shared by header, BackendsSheet, and Settings Health Check. */
export interface BackendHealthClassification {
  readonly statusLabel: BackendStatusLabel;
  readonly tone: Extract<StatusTone, "success" | "warning" | "danger" | "muted">;
  readonly countsAsDown: boolean;
  readonly isError: boolean;
  readonly isWarning: boolean;
  readonly isLegacyUnavailable: boolean;
}

/** Human-readable description of the configured backend discovery mode. */
export function backendModeLabel(mode: BackendsHealth["mode"]): string {
  switch (mode) {
    case "auto":
      return "Auto (herdr-core + Rex (Experimental) + tmux)";
    case "herdr-core":
      return "herdr-core only";
    case "rex":
      return "Rex (Experimental) only";
    case "tmux":
      return "tmux only";
  }
}

/**
 * Classifies one backend's health entry without guessing user intent on the client:
 * - Disabled backends are always muted and never count as down.
 * - Available backends are success (`Available` for tmux, `Connected` for daemon-backed backends).
 * - Older daemons omitting `reason` keep exact legacy `Unavailable` / `danger` / `countsAsDown: true` semantics.
 * - Newer daemons supplying `reason` read `configured` and `wasAvailable` directly from the server:
 *   explicitly configured backends (`configured`), herdr-core once it has answered during this plugin run
 *   (`wasAvailable`), and `failed` probes warn and count as down. Other `not_installed` / `not_running`
 *   backends stay muted and do not count as down, including Rex and tmux that were available earlier
 *   (that context stays in `formatUnavailableBackendDetail`).
 */
export function classifyBackendHealth(
  backend: BackendKind,
  entry: BackendHealthEntryLike,
): BackendHealthClassification {
  if (!entry.enabled) {
    return {
      statusLabel: "Disabled",
      tone: "muted",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    };
  }
  if (entry.available) {
    return {
      statusLabel: backend === "tmux" ? "Available" : "Connected",
      tone: "success",
      countsAsDown: false,
      isError: false,
      isWarning: false,
      isLegacyUnavailable: false,
    };
  }
  if (entry.reason === undefined) {
    return {
      statusLabel: "Unavailable",
      tone: "danger",
      countsAsDown: true,
      isError: true,
      isWarning: false,
      isLegacyUnavailable: true,
    };
  }
  // `auto` configures nothing, so without `wasAvailable` a herdr-core that stops would take its panes with it silently.
  // By backend kind, like the labels above: `capabilities()` describes pane operations, not whether an outage matters.
  const expected = Boolean(entry.configured) || (backend === "herdr-core" && Boolean(entry.wasAvailable));
  switch (entry.reason) {
    case "not_installed":
      return {
        statusLabel: "Not installed",
        tone: expected ? "warning" : "muted",
        countsAsDown: expected,
        isError: false,
        isWarning: expected,
        isLegacyUnavailable: false,
      };
    case "not_running":
      return {
        statusLabel: "Not running",
        tone: expected ? "warning" : "muted",
        countsAsDown: expected,
        isError: false,
        isWarning: expected,
        isLegacyUnavailable: false,
      };
    case "failed":
    case "ready":
      return {
        statusLabel: "Failed",
        tone: "warning",
        countsAsDown: true,
        isError: false,
        isWarning: true,
        isLegacyUnavailable: false,
      };
  }
}

/** Detail line for an unavailable backend, noting when it was previously connected in this run. */
export function formatUnavailableBackendDetail(
  entry: Pick<BackendHealthEntryLike, "error" | "wasAvailable">,
): string | null {
  const detail = entry.error?.trim() || null;
  if (entry.wasAvailable) {
    if (!detail) return "Was connected earlier";
    if (!/was connected earlier/i.test(detail)) return `Was connected earlier · ${detail}`;
  }
  return detail;
}
