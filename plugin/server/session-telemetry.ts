import { homedir } from "node:os";
import type { ProviderMetric, ProviderUsage } from "@getpaseo/plugin/server/provider";
import type { QuotaSnapshot, TranscriptSnapshot } from "./harness/types.js";
import { formatQuotaMetrics } from "./quota.js";
import type { MuxHarnessSession } from "./session.js";

/**
 * Minimum spacing of passive quota disk reads (`adapter.readQuota`) driven by transcript snapshots. Quota is a display
 * row, not a correctness input: between reads the last result is re-shown, and a manual refresh always reads at once.
 */
export const PASSIVE_QUOTA_READ_INTERVAL_MS = 15_000;

function shortModelName(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m.toFixed(0) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${tokens >= 100_000 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return `${Math.round(tokens)}`;
}

/** Emits deduped `session.usage` and `session.metrics` (including throttled passive quota reads) for one session. */
export class SessionTelemetry {
  private emittedUsageKey: string | null = null;
  private emittedMetricsKey: string | null = null;
  private quotaError: string | null = null;
  /** Last passive quota read (`adapter.readQuota`) and when it finished; `null` until the first read. */
  private passiveQuota: { quota: QuotaSnapshot | null; readAt: number } | null = null;
  private passiveQuotaReading = false;
  private passiveQuotaRereadQueued = false;
  /** Base rows (Model/Thinking/Context) of the latest metrics that show the passive quota; `null` when they show another source. */
  private passiveMetricsBase: ProviderMetric[] | null = null;
  private lastPassiveSnapshot: TranscriptSnapshot | null = null;

  constructor(private readonly session: MuxHarnessSession) {}

  /** Re-read passive quota (or apply a freshly fetched snapshot or concise error) and push updated `session.metrics` immediately. */
  refreshQuotaMetrics(quota?: QuotaSnapshot | null, options?: { error?: string | null }): void {
    if (options && "error" in options) {
      this.quotaError = options.error?.trim() || null;
    } else if (quota) {
      this.quotaError = null;
    }
    this.publishTelemetry(this.session.state.snapshot, quota, quota === undefined && !(options && "error" in options));
  }

  /** Emit deduped `session.usage` (context window meter) and optional `session.metrics` (model/thinking/context/quota popover). */
  publishSnapshotTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota?: QuotaSnapshot | null): void {
    this.publishTelemetry(snapshot, explicitQuota, false);
  }

  private publishTelemetry(snapshot: TranscriptSnapshot | null, explicitQuota: QuotaSnapshot | null | undefined, forceQuotaRead: boolean): void {
    const session = this.session;
    if (session.isAborted) return;
    const raw = snapshot?.usage;
    const usage: ProviderUsage = {};
    if (raw) {
      if (typeof raw.inputTokens === "number" && Number.isFinite(raw.inputTokens) && raw.inputTokens >= 0) usage.inputTokens = raw.inputTokens;
      if (typeof raw.cachedInputTokens === "number" && Number.isFinite(raw.cachedInputTokens) && raw.cachedInputTokens >= 0) usage.cachedInputTokens = raw.cachedInputTokens;
      if (typeof raw.outputTokens === "number" && Number.isFinite(raw.outputTokens) && raw.outputTokens >= 0) usage.outputTokens = raw.outputTokens;
      if (typeof raw.totalCostUsd === "number" && Number.isFinite(raw.totalCostUsd) && raw.totalCostUsd >= 0) usage.totalCostUsd = raw.totalCostUsd;
      if (typeof raw.contextWindowUsedTokens === "number" && Number.isFinite(raw.contextWindowUsedTokens) && raw.contextWindowUsedTokens >= 0) {
        usage.contextWindowUsedTokens = raw.contextWindowUsedTokens;
      }
      if (typeof raw.contextWindowMaxTokens === "number" && Number.isFinite(raw.contextWindowMaxTokens) && raw.contextWindowMaxTokens > 0) {
        usage.contextWindowMaxTokens = raw.contextWindowMaxTokens;
      }
    }
    // Use the cached/live model contextWindow only when the transcript reports usage but no window, or just a guess.
    const windowUnreported = usage.contextWindowMaxTokens === undefined || raw?.contextWindowMaxInferred === true;
    if (Object.keys(usage).length > 0 && windowUnreported && snapshot?.model) {
      const cached = session.config.contextWindowForModel(snapshot.model);
      if (cached !== undefined) {
        usage.contextWindowMaxTokens = cached;
      }
    }
    if (Object.keys(usage).length > 0) {
      const usageKey = JSON.stringify(usage);
      if (usageKey !== this.emittedUsageKey) {
        this.emittedUsageKey = usageKey;
        session.emit({ type: "session.usage", sessionId: session.sessionId, usage });
      }
    }
    if (session.deps.negotiatedCapabilities?.includes("session.metrics")) {
      const baseMetrics: ProviderMetric[] = [];
      const published = session.config.publishedConfig();
      const displayModel = published.authoritative ? published.model : (published.model ?? snapshot?.model);
      const displayThinking = published.authoritative
        ? published.thinkingOption
        : published.thinkingOption !== undefined
          ? published.thinkingOption
          : snapshot?.thinkingLevel !== undefined
            ? (snapshot.thinkingLevel === null ? "off" : snapshot.thinkingLevel)
            : undefined;
      if (displayModel) baseMetrics.push({ label: "Model", value: shortModelName(displayModel) });
      if (displayThinking !== undefined) baseMetrics.push({ label: "Thinking", value: displayThinking });
      if (usage.contextWindowUsedTokens !== undefined) {
        const used = `${raw?.contextWindowUsedEstimated ? "~" : ""}${formatTokenCount(usage.contextWindowUsedTokens)}`;
        if (usage.contextWindowMaxTokens !== undefined && usage.contextWindowMaxTokens > 0) {
          const pct = Math.min(100, Math.round((usage.contextWindowUsedTokens / usage.contextWindowMaxTokens) * 100));
          const tone: ProviderMetric["tone"] = pct >= 90 ? "danger" : pct >= 75 ? "warning" : "default";
          baseMetrics.push({
            label: "Context",
            value: `${used} / ${formatTokenCount(usage.contextWindowMaxTokens)} (${pct}%)`,
            tone,
          });
        } else {
          // Unknown/proxy models without a reliable upper bound still surface used token count in the
          // Context Window popover without fabricating a max limit.
          baseMetrics.push({
            label: "Context",
            value: `${used} tokens`,
          });
        }
      }
      const directQuota = explicitQuota ?? snapshot?.quota;
      const inlineQuota = directQuota ? formatQuotaMetrics(directQuota) : null;
      if (inlineQuota && inlineQuota.length > 0) {
        this.quotaError = null;
        this.passiveMetricsBase = null;
        // A fetched snapshot is the freshest quota there is; later snapshot-driven rows start from it.
        if (explicitQuota) this.passiveQuota = { quota: explicitQuota, readAt: session.now() };
        this.emitMetrics(baseMetrics, [...inlineQuota, ...this.refreshHintRows()]);
      } else if (explicitQuota === null && this.quotaError) {
        this.passiveMetricsBase = null;
        this.emitMetrics(baseMetrics, this.fallbackQuotaRows());
      } else if (typeof session.adapter.readQuota === "function") {
        // Model/Thinking/Context go out at once with the last passive quota rows, so streaming emits one
        // `session.metrics` per real change instead of a base-only event and then base+quota for every snapshot.
        this.passiveMetricsBase = baseMetrics;
        this.lastPassiveSnapshot = snapshot;
        this.emitMetrics(baseMetrics, this.passiveQuotaRows());
        this.readPassiveQuota(forceQuotaRead);
      } else {
        this.passiveMetricsBase = null;
        this.emitMetrics(baseMetrics, []);
      }
    }
  }

  private fallbackQuotaRows(): ProviderMetric[] {
    if (this.quotaError) return [{ label: "Quota", value: this.quotaError, tone: "warning" }];
    return this.session.adapter.quotaEmptyHint ? [{ label: "Quota", value: this.session.adapter.quotaEmptyHint }] : [];
  }

  private refreshHintRows(): ProviderMetric[] {
    return this.session.adapter.quotaRefreshHint
      ? [{ label: "Refresh", value: this.session.adapter.quotaRefreshHint }]
      : [];
  }

  /** Rows for the last passive read, re-formatted now so expired windows drop out; none before the first read. */
  private passiveQuotaRows(): ProviderMetric[] {
    if (!this.passiveQuota) return [];
    const rows = formatQuotaMetrics(this.passiveQuota.quota);
    return rows.length > 0 ? [...rows, ...this.refreshHintRows()] : this.fallbackQuotaRows();
  }

  private emitMetrics(baseMetrics: ProviderMetric[], quotaRows: ProviderMetric[]): void {
    const metrics = [...baseMetrics, ...quotaRows];
    if (metrics.length === 0) return;
    const metricsKey = JSON.stringify(metrics);
    if (metricsKey !== this.emittedMetricsKey) {
      this.emittedMetricsKey = metricsKey;
      this.session.emit({ type: "session.metrics", sessionId: this.session.sessionId, metrics });
    }
  }

  /**
   * Passive quota disk read, at most one in flight and at most one per {@link PASSIVE_QUOTA_READ_INTERVAL_MS} unless
   * forced (manual refresh). When it lands, the metrics are re-emitted with the newest base rows if they still show the
   * passive quota.
   */
  private readPassiveQuota(force: boolean): void {
    const session = this.session;
    const readQuota = session.adapter.readQuota;
    if (typeof readQuota !== "function") return;
    if (this.passiveQuotaReading) {
      if (force) this.passiveQuotaRereadQueued = true;
      return;
    }
    if (!force && this.passiveQuota && session.now() - this.passiveQuota.readAt < PASSIVE_QUOTA_READ_INTERVAL_MS) return;
    this.passiveQuotaReading = true;
    const generation = session.state.generation;
    const host = session.deps.host ?? { home: homedir(), env: process.env };
    const snapshot = this.lastPassiveSnapshot;
    const settle = (quota: QuotaSnapshot | null) => {
      if (!session.current(generation)) return;
      this.passiveQuota = { quota, readAt: session.now() };
      if (formatQuotaMetrics(quota).length > 0) this.quotaError = null;
      if (this.passiveMetricsBase) this.emitMetrics(this.passiveMetricsBase, this.passiveQuotaRows());
    };
    void Promise.resolve()
      .then(() => readQuota.call(session.adapter, { snapshot, host }))
      .then((quota) => settle(quota ?? null), () => settle(null))
      .finally(() => {
        this.passiveQuotaReading = false;
        if (this.passiveQuotaRereadQueued && !session.isAborted) {
          this.passiveQuotaRereadQueued = false;
          this.readPassiveQuota(true);
        }
      });
  }
}
