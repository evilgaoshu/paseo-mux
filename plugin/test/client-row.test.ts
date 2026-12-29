import { describe, expect, it } from "vitest";
import { overviewAgentSchema } from "../shared/rpc.js";
import { clockText, clockTextMs, cacheColdAtMs, classifyCache, cacheText, stateDurationText, tickIntervalMs } from "../client/time.js";
import { detailLines, formatBlockingSubprocess, rowTexts, rowTickIntervalMs } from "../client/row.js";
import type { FlatAgent } from "../client/view.js";
import { agentLabel, agentRowSummary, agentSpeech } from "../client/helpers.js";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const item = (extra: object = {}, id = "t1"): FlatAgent => ({
  agent: overviewAgentSchema.parse({
    terminalId: id, paneId: "p1", name: null, title: id, kind: "pi", harness: "Pi", provider: "mux-pi", status: "blocked", cwd: "/a",
    paseoAgentId: null, attachCommand: "x", attach: null, inputReady: null, canRestart: false, paneNumber: 1, ...extra,
  }),
  workspace: { id: "w1", number: 1, label: "proj", cwd: "/a" },
  tab: { id: "tab1", number: 1, label: "one" },
  tabPanes: 1,
});
const plain = (extra: object = {}, id = "sh1"): FlatAgent => item({ kind: null, harness: null, provider: null, status: "unknown", title: null, plain: true, isShell: true, program: "zsh", ...extra }, id);
const cache = (anchorAgoSec: number) => ({ provider: "anthropic" as const, anchorAt: new Date(NOW - anchorAgoSec * 1000).toISOString(), ttlSec: 300, ttlKnown: false });

describe("accessibility label", () => {
  it("does not change with the second-by-second countdown, only when the minute moves", () => {
    const a = item({ cache: cache(250) }); // 50 s left
    const opts = { compact: false, grouped: true };
    const one = rowTexts(a, "Fix tests", NOW, opts);
    const two = rowTexts(a, "Fix tests", NOW + 7000, opts);
    expect(two.speech).toBe(one.speech);
    expect(two.times).not.toBe(one.times); // the visible countdown does tick
    expect(one.speech).toContain("less than a minute");
  });

  it("matches visual state duration, last activity, and cache countdown without minute-boundary floor drift (#249)", () => {
    // Timestamp at :50, `nowMs` at :55 (59s after the minute boundary, 5m 5s elapsed).
    // Flooring `nowMs` to :00 before subtracting previously dropped up to 59.9s, yielding "4 minutes" vs visual "5m".
    const baseMs = Date.parse("2026-11-12T12:00:50.000Z");
    const now5m5s = Date.parse("2026-11-12T12:05:55.900Z");
    const now1m5s = Date.parse("2026-11-12T12:01:55.000Z");

    // 1. State duration (exact and lower-bound): visual and spoken agree across non-aligned timestamps.
    const exactIdle = item({ status: "idle", stateChangedAt: new Date(baseMs).toISOString(), stateChangedExact: true });
    const exact5m = rowTexts(exactIdle, "Worker", now5m5s, { compact: false, grouped: true, expanded: true });
    expect(exact5m.times).toContain("idle 5m");
    expect(exact5m.speech).toContain("idle for 5 minutes");
    expect(exact5m.speech).not.toContain("4 minutes");

    const exact1m = rowTexts(exactIdle, "Worker", now1m5s, { compact: false, grouped: true, expanded: true });
    expect(exact1m.times).toContain("idle 1m");
    expect(exact1m.speech).toContain("idle for 1 minute");
    expect(exact1m.speech).not.toContain("less than a minute");

    const boundIdle = item({ status: "idle", stateChangedAt: new Date(baseMs).toISOString(), stateChangedExact: false });
    const bound5m = rowTexts(boundIdle, "Worker", now5m5s, { compact: false, grouped: true, expanded: true });
    expect(bound5m.times).toContain("idle ≥ 5m");
    expect(bound5m.speech).toContain("idle for at least 5 minutes");

    const bound1m = rowTexts(boundIdle, "Worker", now1m5s, { compact: false, grouped: true, expanded: true });
    expect(bound1m.times).toContain("idle ≥ 1m");
    expect(bound1m.speech).toContain("idle for at least 1 minute");

    // 2. Last activity duration: visual "active 5m ago" / "active 1m ago" matches spoken wording.
    const activeRow = item({ status: "idle", lastActivityAt: new Date(baseMs).toISOString() });
    const active5m = rowTexts(activeRow, "Worker", now5m5s, { compact: false, grouped: true });
    expect(active5m.times).toBe("active 5m ago");
    expect(active5m.speech).toContain("active 5 minutes ago");

    const active1m = rowTexts(activeRow, "Worker", now1m5s, { compact: false, grouped: true });
    expect(active1m.times).toBe("active 1m ago");
    expect(active1m.speech).toContain("active 1 minute ago");

    // 3. Prompt cache countdown: anchor at 12:00:50 with 300s TTL -> coldAt = 12:05:50.
    // Flooring `nowMs` previously overestimated remaining time and even spoke future tense after cache went cold.
    const cachedRow = item({
      status: "idle",
      cache: { provider: "anthropic" as const, anchorAt: new Date(baseMs).toISOString(), ttlSec: 300, ttlKnown: false },
    });
    const warm2m55sLeft = rowTexts(cachedRow, "Worker", Date.parse("2026-11-12T12:02:55.000Z"), { compact: false, grouped: true });
    expect(warm2m55sLeft.times).toBe("cache cold in 2m (est.)");
    expect(warm2m55sLeft.speech).toContain("cache estimated cold in 2 minutes");

    const cooling55sLeft = rowTexts(cachedRow, "Worker", Date.parse("2026-11-12T12:04:55.000Z"), { compact: false, grouped: true });
    expect(cooling55sLeft.times).toBe("cache cold in 55s ⚠\uFE0E (est.)");
    expect(cooling55sLeft.speech).toContain("cache estimated cold in less than a minute");

    const cold5sAgo = rowTexts(cachedRow, "Worker", Date.parse("2026-11-12T12:05:55.000Z"), { compact: false, grouped: true });
    expect(cold5sAgo.times).toBe("cache cold just now (est.)");
    expect(cold5sAgo.speech).toContain("cache estimated cold less than a minute ago");

    const cold1m5sAgo = rowTexts(cachedRow, "Worker", Date.parse("2026-11-12T12:06:55.000Z"), { compact: false, grouped: true });
    expect(cold1m5sAgo.times).toBe("cache cold 1m ago (est.)");
    expect(cold1m5sAgo.speech).toContain("cache estimated cold 1 minute ago");

    // 4. Minute-bucket stability: sweeping 60 consecutive seconds inside [5m00s, 5m59s] produces one constant speech string,
    // transitioning only at the exact 6m00s duration boundary.
    const baselineSpeech = rowTexts(exactIdle, "Worker", baseMs + 5 * 60_000, { compact: false, grouped: true }).speech;
    for (let sec = 1; sec < 60; sec++) {
      expect(rowTexts(exactIdle, "Worker", baseMs + 5 * 60_000 + sec * 1000, { compact: false, grouped: true }).speech).toBe(baselineSpeech);
    }
    expect(rowTexts(exactIdle, "Worker", baseMs + 6 * 60_000, { compact: false, grouped: true }).speech).toContain("idle for 6 minutes");
  });
});

describe("hostile times in the details sheet", () => {
  it("an out-of-range date never throws", () => {
    expect(() => clockText("+275760-09-13T00:00:00.000Z", NOW)).not.toThrow();
    expect(clockTextMs(8.64e15 + 300000, NOW)).toBeNull();
    expect(clockTextMs(Number.NaN, NOW)).toBeNull();
    const hostile = item({ cache: { provider: "anthropic", anchorAt: "+275760-09-13T00:00:00.000Z", ttlSec: 300, ttlKnown: false }, lastActivityAt: "+275760-09-13T00:00:00.000Z" });
    expect(cacheColdAtMs(hostile.agent.cache)).toBeNull();
    expect(() => detailLines(hostile, NOW)).not.toThrow();
  });
});

describe("place line", () => {
  it("uses the names a backend user knows, with no W/T/P codes, and shows a pane only when it is needed", () => {
    const withLongPath = item({ cwd: "/very/long/absolute/path/to/the/project" });
    const loneExpanded = rowTexts(withLongPath, "x", NOW, { compact: false, grouped: false, expanded: true });
    expect(loneExpanded.place).toBe("proj › one · …/the/project");
    expect(loneExpanded.pin).toBe(""); // the only pane in its tab: nothing to tell apart
    const loneCompact = rowTexts(withLongPath, "x", NOW, { compact: false, grouped: false });
    expect(loneCompact.place).toBe("proj › one"); // compact keeps the backend names only, no folder path
    expect(loneCompact.pin).toBe("");
    const shared = { ...item(), tabPanes: 2 };
    const row = rowTexts(shared, "x", NOW, { compact: false, grouped: false });
    expect(row.pin).toBe("pane 1");
    expect(row.place).not.toContain("pane");
    expect(rowTexts({ ...shared, agent: { ...shared.agent, paneNumber: null } }, "x", NOW, { compact: true, grouped: true }).pin).toBe("");
    for (const text of [row.place, row.pin, row.speech, loneExpanded.place, loneCompact.place]) expect(text).not.toMatch(/\b[WTP]\d/);
  });
  it("a pane the backend user named shows that name, even alone in its tab", () => {
    expect(rowTexts(item({ paneLabel: "logs" }), "x", NOW, { compact: false, grouped: true }).pin).toBe("logs");
    expect(rowTexts(item({ paneLabel: "logs" }), "x", NOW, { compact: false, grouped: true }).speech).toContain("pane logs");
  });
  it("a tab named by its number is not repeated", () => {
    const numbered = { ...item(), tab: { id: "t", number: 1, label: "1" } };
    expect(rowTexts(numbered, "x", NOW, { compact: false, grouped: true }).place).toBe("tab 1");
    expect(rowTexts(numbered, "x", NOW, { compact: true, grouped: true }).place).toContain("Blocked");
    expect(rowTexts(numbered, "x", NOW, { compact: true, grouped: true }).speech).toMatch(/tab 1$/);
  });
});

describe("panes with no agent", () => {
  it("say what they run, never an agent status, and carry no time facts", () => {
    const shell = plain();
    const wide = rowTexts(shell, "zsh", NOW, { compact: false, grouped: true });
    expect(wide.times).toBe("");
    expect(wide.speech).toContain("zsh, shell");
    expect(wide.speech).not.toMatch(/blocked|working|idle|unknown/);
    expect(rowTexts(shell, "zsh", NOW, { compact: true, grouped: true }).place).toBe("Shell · one");
    const program = plain({ isShell: false, program: "vim" });
    expect(rowTexts(program, "vim", NOW, { compact: true, grouped: true }).place).toBe("vim · one");
    expect(rowTexts(plain({ isShell: false, program: null }), "x", NOW, { compact: true, grouped: true }).place).toBe("Terminal · one");
  });
  it("the inline details name the program and never invents agent facts", () => {
    const lines = detailLines(plain(), NOW);
    expect(lines).toContainEqual({ label: "Running", value: "zsh (shell)" });
    expect(lines.map((line) => line.label)).toEqual(["Running", "Folder", "Pane ID", "Terminal"]);

    const sameIds = detailLines(plain({ terminalId: "rex:block:1", paneId: "rex:block:1", pid: 24216, tty: "/dev/ttys017" }), NOW);
    expect(sameIds).toContainEqual({ label: "Process", value: "PID 24216 · /dev/ttys017" });
    expect(sameIds).toContainEqual({ label: "Pane ID", value: "rex:block:1" });
    expect(sameIds.some((line) => line.label === "Terminal")).toBe(false);
  });
  it("the label falls back to the program name", () => {
    expect(agentLabel({ title: null, name: null, kind: null, terminalId: "t-1", program: "zsh" })).toBe("zsh");
  });
});

describe("wording", () => {
  it("a state first seen just now reads as a lower bound, like later ones", () => {
    expect(stateDurationText(new Date(NOW - 10_000).toISOString(), false, NOW)).toBe("<1m");
    expect(stateDurationText(new Date(NOW - 52 * 60_000).toISOString(), false, NOW)).toBe("≥ 52m");
  });
  it("a cache that went cold a moment ago does not say 0s ago", () => {
    const state = classifyCache(cache(301), "idle", NOW);
    expect(cacheText(state, false)).toBe("cache cold just now (est.)");
  });
  it("the accessibility label carries how long the agent has been in its state", () => {
    const exact = item({ stateChangedAt: new Date(NOW - 3 * 60_000).toISOString(), stateChangedExact: true });
    expect(rowTexts(exact, "x", NOW, { compact: false, grouped: true }).speech).toContain("blocked for 3 minutes");
    const bound = item({ stateChangedAt: new Date(NOW - 3 * 60_000).toISOString(), stateChangedExact: false });
    expect(rowTexts(bound, "x", NOW, { compact: false, grouped: true }).speech).toContain("blocked for at least 3 minutes");
  });
});

describe("tick interval", () => {
  it("goes fast as soon as a countdown is in its last two minutes, slow otherwise, and null when empty", () => {
    const warm = classifyCache(cache(200), "idle", NOW); // 100 s left
    const far = classifyCache(cache(10), "idle", NOW);
    expect(tickIntervalMs([far])).toBe(15000);
    expect(tickIntervalMs([far, warm])).toBe(1000);
    expect(tickIntervalMs([])).toBeNull();
  });

  it("derives per-row leaf tick intervals for visible times and live screen-reader speech without ticking static rows", () => {
    expect(rowTickIntervalMs(plain().agent, NOW, true)).toBeNull();
    expect(rowTickIntervalMs(item().agent, NOW, false)).toBeNull();
    // Degraded and read-only rows without live timestamps/cache schedule no timer.
    expect(rowTickIntervalMs(item({ status: "blocked", inputMode: "degraded" }).agent, NOW, true)).toBeNull();
    expect(rowTickIntervalMs(item({ status: "idle", inputReady: false }).agent, NOW, false)).toBeNull();
    // Degraded and read-only rows WITH live timestamps/cache tick only at 60s for VoiceOver accessibilityLabel (never 1 Hz).
    expect(rowTickIntervalMs(item({ status: "blocked", inputMode: "degraded", cache: cache(255) }).agent, NOW, true)).toBe(60000);
    expect(rowTickIntervalMs(item({ status: "blocked", inputReady: false, lastActivityAt: new Date(NOW - 30_000).toISOString(), cache: cache(255) }).agent, NOW, false)).toBe(60000);
    // Blocked + cooling cache displays the countdown -> 1 Hz under 120s.
    expect(rowTickIntervalMs(item({ status: "blocked", lastActivityAt: new Date(NOW - 60_000).toISOString(), cache: cache(255) }).agent, NOW, true)).toBe(1000);
    // Idle + cooling cache displays lastActivityAt (not the cache countdown) -> slow 15s tick.
    expect(rowTickIntervalMs(item({ status: "idle", lastActivityAt: new Date(NOW - 60_000).toISOString(), cache: cache(255) }).agent, NOW, true)).toBe(15000);
    // State duration / session start fallbacks -> slow 15s tick.
    expect(rowTickIntervalMs(item({ status: "working", stateChangedAt: new Date(NOW - 120_000).toISOString() }).agent, NOW, true)).toBe(15000);
    expect(rowTickIntervalMs(item({ status: "idle", sessionStartedAt: new Date(NOW - 3600_000).toISOString() }).agent, NOW, true)).toBe(15000);
    // Cache-only fallback: warm <120s ticks at 1 Hz; warm >=120s at 15s; compact cold drops to 60s (for live speech), wide cold ticks at 15s; in-use/unknown are static.
    expect(rowTickIntervalMs(item({ status: "idle", cache: cache(200) }).agent, NOW, true)).toBe(1000);
    expect(rowTickIntervalMs(item({ status: "idle", cache: cache(10) }).agent, NOW, true)).toBe(15000);
    expect(rowTickIntervalMs(item({ status: "idle", cache: cache(400) }).agent, NOW, true)).toBe(60000);
    expect(rowTickIntervalMs(item({ status: "idle", cache: cache(400) }).agent, NOW, false)).toBe(15000);
    expect(rowTickIntervalMs(item({ status: "working", cache: cache(255) }).agent, NOW, false)).toBeNull();
  });
});

describe("compact vs expanded row view", () => {
  const rich = () => item({
    status: "idle",
    cwd: "/work/other/repo",
    lastActivityAt: new Date(NOW - 3 * 60_000).toISOString(),
    stateChangedAt: new Date(NOW - 12 * 60_000).toISOString(),
    stateChangedExact: true,
    sessionStartedAt: new Date(NOW - 2 * 3600_000).toISOString(),
    model: "anthropic/claude-sonnet",
    cache: cache(120), // 3m left (warm, not alerting)
  });

  it("compact (default) shows names and one time fact, omitting model, folder path and extra times", () => {
    const compactDefault = rowTexts(rich(), "Fix tests", NOW, { compact: false, grouped: true });
    const compactExplicit = rowTexts(rich(), "Fix tests", NOW, { compact: false, grouped: true, expanded: false });
    expect(compactDefault).toEqual(compactExplicit);
    expect(compactDefault.place).toBe("one");
    expect(compactDefault.times).toBe("active 3m ago");
    expect(compactDefault.times).not.toContain("·");
    expect(compactDefault.times).not.toContain("anthropic");
    expect(compactDefault.alert).toBe(false);
  });

  it("expanded shows all inline facts, model and folder path", () => {
    const expanded = rowTexts(rich(), "Fix tests", NOW, { compact: false, grouped: true, expanded: true });
    expect(expanded.place).toBe("one · …/other/repo");
    expect(expanded.times).toContain("active 3m ago");
    expect(expanded.times).toContain("idle 12m");
    expect(expanded.times).toContain("cache cold in 3m (est.)");
    expect(expanded.times).toContain("started 2h ago");
    expect(expanded.times).toContain("anthropic/claude-sonnet");
  });

  it("compact prioritizes a blocked cooling cache alert so warning tone matches the shown fact", () => {
    const alerting = item({
      status: "blocked",
      lastActivityAt: new Date(NOW - 4 * 60_000).toISOString(),
      stateChangedAt: new Date(NOW - 5 * 60_000).toISOString(),
      cache: cache(255), // 45s left -> cooling
    });
    const wide = rowTexts(alerting, "Approve", NOW, { compact: false, grouped: true, expanded: false });
    expect(wide.alert).toBe(true);
    expect(wide.times).toBe("cache cold in 45s ⚠\uFE0E (est.)");
    const narrow = rowTexts(alerting, "Approve", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrow.alert).toBe(true);
    expect(narrow.times).toBe("cache 45s⚠\uFE0E est.");
    expect(narrow.place).toBe("Blocked · one"); // phone compact drops state duration from place

    // Without lastActivityAt, the inlineStateDur guard must still keep the cache alert in times (not state duration in head).
    const alertingNoActivity = item({
      status: "blocked",
      stateChangedAt: new Date(NOW - 5 * 60_000).toISOString(),
      stateChangedExact: true,
      cache: cache(255),
    });
    const wideAlertOnly = rowTexts(alertingNoActivity, "Approve", NOW, { compact: false, grouped: true, expanded: false });
    expect(wideAlertOnly.headSuffix).toBeNull();
    expect(wideAlertOnly.times).toBe("cache cold in 45s ⚠\uFE0E (est.)");
    expect(wideAlertOnly.alert).toBe(true);
    const narrowAlertOnly = rowTexts(alertingNoActivity, "Approve", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrowAlertOnly.place).toBe("Blocked · one");
    expect(narrowAlertOnly.headSuffix).toBeNull();
    expect(narrowAlertOnly.times).toBe("cache 45s⚠\uFE0E est.");
    expect(narrowAlertOnly.alert).toBe(true);

    // When read-only is also true on a blocked cooling-cache phone row (no lastActivityAt), read-only wins and is spoken.
    const roAlertingNoActivity = item({
      status: "blocked",
      inputReady: false,
      stateChangedAt: new Date(NOW - 5 * 60_000).toISOString(),
      stateChangedExact: true,
      cache: cache(255),
    });
    const narrowRoAlert = rowTexts(roAlertingNoActivity, "Approve", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrowRoAlert.place).toBe("Blocked · one");
    expect(narrowRoAlert.times).toBe("read-only");
    expect(narrowRoAlert.alert).toBe(true);
    expect(narrowRoAlert.speech).toContain("read-only, input unavailable");
  });

  it("compact shows a short warning-tone read-only marker when input is unavailable", () => {
    const ro = item({
      status: "idle",
      inputReady: false,
      lastActivityAt: new Date(NOW - 3 * 60_000).toISOString(),
      stateChangedAt: new Date(NOW - 12 * 60_000).toISOString(),
      cache: cache(255),
    });
    const wide = rowTexts(ro, "Old Pi", NOW, { compact: false, grouped: true, expanded: false });
    expect(wide.times).toBe("read-only");
    expect(wide.alert).toBe(true);
    expect(wide.speech).toContain("read-only, input unavailable");
    const narrow = rowTexts(ro, "Old Pi", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrow.place).toBe("Idle · one");
    expect(narrow.times).toBe("read-only");
    expect(narrow.alert).toBe(true);
    expect(narrow.speech).toContain("read-only, input unavailable");
    // Expanded shows the full Read-only notice separately, so times keeps normal facts and alert reflects cache only.
    const expanded = rowTexts(ro, "Old Pi", NOW, { compact: false, grouped: true, expanded: true });
    expect(expanded.times).toContain("active 3m ago");
    expect(expanded.times).not.toContain("read-only");
    expect(expanded.alert).toBe(false);
    expect(expanded.speech).toContain("read-only, input unavailable");
  });

  it("compact shows a warning-tone degraded marker when running in backend fallback without companion, and details explain it", () => {
    const degraded = item({
      status: "idle",
      inputReady: false,
      inputMode: "degraded",
      lastActivityAt: new Date(NOW - 3 * 60_000).toISOString(),
      stateChangedAt: new Date(NOW - 12 * 60_000).toISOString(),
    });
    const wide = rowTexts(degraded, "Pi fallback", NOW, { compact: false, grouped: true, expanded: false });
    expect(wide.times).toBe("degraded (fallback)");
    expect(wide.alert).toBe(true);
    expect(wide.speech).toContain("degraded, backend fallback without companion");

    const narrow = rowTexts(degraded, "Pi fallback", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrow.place).toBe("Idle · one");
    expect(narrow.times).toBe("degraded");
    expect(narrow.alert).toBe(true);

    const details = detailLines(degraded, NOW);
    expect(details).toContainEqual({
      label: "Input",
      value: expect.stringMatching(/Degraded.*backend fallback/i),
    });

    const companion = detailLines(item({ inputReady: true, inputMode: "companion" }), NOW);
    expect(companion).toContainEqual({
      label: "Input",
      value: expect.stringMatching(/Companion connected/i),
    });
  });

  it("lists background shells in Details only when the footer reported at least one (#543)", () => {
    const labels = (extra: object) => detailLines(item(extra), NOW).filter((line) => line.label === "Background shells");
    expect(labels({ backgroundShellCount: 1 })).toEqual([{ label: "Background shells", value: "1 shell (from the terminal footer)" }]);
    expect(labels({ backgroundShellCount: 3 })).toEqual([{ label: "Background shells", value: "3 shells (from the terminal footer)" }]);
    // Known none, unknown (omitted) and older servers add no line.
    expect(labels({ backgroundShellCount: 0 })).toEqual([]);
    expect(labels({})).toEqual([]);
    // A footer that names only a total of mixed tasks (#709).
    const mixed = detailLines(item({ backgroundTaskCount: 4 }), NOW).filter((line) => line.label.startsWith("Background"));
    expect(mixed).toEqual([{ label: "Background tasks", value: "4 background tasks (from the terminal footer)" }]);
  });

  it("says after Idle or Finished what still runs in the background, and only then", () => {
    const text = (extra: object, compact: boolean, expanded = false) =>
      rowTexts(item(extra), "x", NOW, { compact, grouped: true, expanded });
    const shells = { status: "idle", backgroundShellCount: 2 };
    expect(text(shells, true).place).toBe("Idle · 2 shells · one");
    expect(text(shells, true, true).place).toBe("Idle · 2 shells · one");
    // Wide rows put the status word in front of `place` themselves.
    expect(text(shells, false).place).toMatch(/^2 shells · /);
    expect(text(shells, false, true).place).toMatch(/^2 shells · /);
    expect(text(shells, true).speech).toContain("idle, 2 shells running");
    expect(text({ status: "done", finishedUnseen: true, backgroundTaskCount: 4 }, true).place).toBe("Finished · 4 background tasks · one");
    for (const quiet of [
      { status: "working", backgroundShellCount: 2 },
      { status: "blocked", backgroundTaskCount: 2 },
      { status: "idle", backgroundShellCount: 0, backgroundTaskCount: 0 },
      { status: "idle" },
      { status: "idle", plain: true, backgroundShellCount: 2 },
    ]) {
      const row = text(quiet, true);
      expect(`${row.place} ${row.speech}`, JSON.stringify(quiet)).not.toMatch(/shell|background/);
    }
  });

  it("falls back to inline state duration without repeating status on wide or compact rows, then session start, then cache, then empty", () => {
    const stateOnly = item({
      status: "working",
      stateChangedAt: new Date(NOW - 7 * 60_000).toISOString(),
      stateChangedExact: true,
      sessionStartedAt: new Date(NOW - 3600_000).toISOString(),
    });
    const wideStateOnly = rowTexts(stateOnly, "x", NOW, { compact: false, grouped: true, expanded: false });
    expect(wideStateOnly.headSuffix).toBe("7m");
    expect(wideStateOnly.times).toBe("");
    const narrowStateOnly = rowTexts(stateOnly, "x", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrowStateOnly.place).toBe("Working 7m · one");
    expect(narrowStateOnly.headSuffix).toBeNull();
    expect(narrowStateOnly.times).toBe("");

    const lowerBoundBlocked = item({
      status: "blocked",
      stateChangedAt: new Date(NOW - 4 * 60_000).toISOString(),
      stateChangedExact: false,
    });
    const wideBound = rowTexts(lowerBoundBlocked, "x", NOW, { compact: false, grouped: true, expanded: false });
    expect(wideBound.headSuffix).toBe("≥ 4m");
    expect(wideBound.times).toBe("");
    const narrowBound = rowTexts(lowerBoundBlocked, "x", NOW, { compact: true, grouped: true, expanded: false });
    expect(narrowBound.place).toBe("Blocked ≥ 4m · one");
    expect(narrowBound.headSuffix).toBeNull();
    expect(narrowBound.times).toBe("");

    const startOnly = item({ status: "idle", sessionStartedAt: new Date(NOW - 3600_000).toISOString() });
    const wideStart = rowTexts(startOnly, "x", NOW, { compact: false, grouped: true, expanded: false });
    expect(wideStart.headSuffix).toBeNull();
    expect(wideStart.times).toBe("started 1h ago");
    expect(rowTexts(startOnly, "x", NOW, { compact: true, grouped: true, expanded: false }).times).toBe("started 1h");

    const cacheOnly = item({ status: "idle", cache: cache(120) });
    expect(rowTexts(cacheOnly, "x", NOW, { compact: false, grouped: true, expanded: false }).times).toBe("cache cold in 3m (est.)");

    const plainWide = rowTexts(plain(), "zsh", NOW, { compact: false, grouped: true, expanded: false });
    expect(plainWide.headSuffix).toBeNull();
    expect(plainWide.times).toBe("");
  });

  it("phone compact omits state duration from place, while phone expanded keeps it and both active + cache", () => {
    const compactPhone = rowTexts(rich(), "Fix tests", NOW, { compact: true, grouped: true, expanded: false });
    expect(compactPhone.place).toBe("Idle · one");
    expect(compactPhone.times).toBe("active 3m");

    const expandedPhone = rowTexts(rich(), "Fix tests", NOW, { compact: true, grouped: true, expanded: true });
    expect(expandedPhone.place).toBe("Idle 12m · one");
    expect(expandedPhone.times).toBe("active 3m · cache 3m est.");
  });
});

describe("names that only repeat the row", () => {
  it("drop a tab named after the program and a pane titled like the row", () => {
    const pi = { ...item({ kind: "pi", harness: "Pi", title: "π - tmp", paneLabel: "π - tmp" }), tab: { id: "tab1", number: 1, label: "pi" }, tabPanes: 2 };
    const texts = rowTexts(pi, "π - tmp", NOW, { compact: false, grouped: true });
    expect(texts.place).toBe("");
    expect(texts.pin).toBe("");
  });
  it("keep names that add something", () => {
    const named = { ...item({ paneLabel: "logs" }), tab: { id: "tab1", number: 1, label: "tests" }, tabPanes: 2 };
    const texts = rowTexts(named, "Fix tests", NOW, { compact: false, grouped: true });
    expect(texts.place).toBe("tests");
    expect(texts.pin).toBe("logs");
  });
});

describe("finished-unseen wording", () => {
  it("shows Finished in compact status head and speaks finished, unseen for idle/done unseen agents", () => {
    for (const status of ["idle", "done"] as const) {
      const unseen = item({ status, finishedUnseen: true });
      const compactRow = rowTexts(unseen, "Refactor", NOW, { compact: true, grouped: true });
      expect(compactRow.place).toBe("Finished · one");
      expect(compactRow.speech).toContain("Refactor, finished, unseen");

      const expandedRow = rowTexts(unseen, "Refactor", NOW, { compact: true, grouped: true, expanded: true });
      expect(expandedRow.place).toBe("Finished · one");
      expect(expandedRow.speech).toContain("finished, unseen");
    }
  });

  it("keeps raw status wording when seen, working, blocked, or plain", () => {
    const seen = item({ status: "done", finishedUnseen: false });
    const seenRow = rowTexts(seen, "Refactor", NOW, { compact: true, grouped: true });
    expect(seenRow.place).toBe("Done · one");
    expect(seenRow.speech).not.toContain("finished, unseen");

    const working = item({ status: "working", finishedUnseen: true });
    const workingRow = rowTexts(working, "Refactor", NOW, { compact: true, grouped: true });
    expect(workingRow.place).toBe("Working · one");
    expect(workingRow.speech).not.toContain("finished, unseen");

    const blocked = item({ status: "blocked", finishedUnseen: true });
    const blockedRow = rowTexts(blocked, "Refactor", NOW, { compact: true, grouped: true });
    expect(blockedRow.place).toBe("Blocked · one");
    expect(blockedRow.speech).not.toContain("finished, unseen");

    const plainRow = rowTexts(plain({ finishedUnseen: true }), "zsh", NOW, { compact: true, grouped: true });
    expect(plainRow.place).toBe("Shell · one");
    expect(plainRow.speech).not.toContain("finished, unseen");
  });

  it("formats and displays blockingSubprocess hints on Working panes only, preserving alert priority", () => {
    expect(formatBlockingSubprocess({ command: "npm test", elapsedSec: 42 })).toBe("npm test · 42s");
    expect(formatBlockingSubprocess({ command: "cargo build", elapsedSec: 135 })).toBe("cargo build · 2m 15s");
    expect(formatBlockingSubprocess({ command: "make", elapsedSec: 3660 })).toBe("make · 1h 1m");
    expect(formatBlockingSubprocess({ command: "sleep", elapsedSec: null })).toBe("sleep");
    expect(formatBlockingSubprocess(null)).toBeNull();

    const working = item({
      status: "working",
      blockingSubprocess: { command: "npm test", elapsedSec: 42 },
    });
    expect(rowTexts(working, "Fix tests", NOW, { compact: false, grouped: true }).times).toBe("npm test · 42s");
    expect(rowTexts(working, "Fix tests", NOW, { compact: true, grouped: true }).times).toBe("npm test · 42s");
    expect(rowTexts(working, "Fix tests", NOW, { compact: false, grouped: true, expanded: true }).times).toContain("npm test · 42s");
    expect(detailLines(working, NOW)).toContainEqual({ label: "Running", value: "npm test · 42s" });

    // Idle and plain panes never display a blockingSubprocess hint.
    const idle = item({
      status: "idle",
      blockingSubprocess: { command: "npm test", elapsedSec: 42 },
    });
    expect(rowTexts(idle, "Fix tests", NOW, { compact: false, grouped: true }).times).not.toContain("npm test");
    expect(detailLines(idle, NOW).some((line) => line.label === "Running")).toBe(false);

    // Input alerts (degraded/read-only) still win compact line-2 priority over the subprocess hint.
    const degradedWorking = item({
      status: "working",
      inputMode: "degraded",
      inputReady: false,
      blockingSubprocess: { command: "npm test", elapsedSec: 42 },
    });
    expect(rowTexts(degradedWorking, "Fix tests", NOW, { compact: false, grouped: true }).times).toBe("degraded (fallback)");
  });
});

describe("detailLines Pane/Terminal deduplication (QA-25)", () => {
  it("shows only one Pane ID line when paneId and terminalId are identical across herdr-core, Rex, and tmux", () => {
    for (const id of ["hc:t1", "hc:homelab/t3", "rex:block:b1", "rex:box/block:b2", "tmux:%1"]) {
      const lines = detailLines(item({ paneId: id, terminalId: id }, id), NOW);
      expect(lines.filter((l) => l.label === "Pane ID")).toEqual([{ label: "Pane ID", value: id }]);
      expect(lines.filter((l) => l.label === "Terminal")).toEqual([]);
    }
  });

  it("keeps both Pane ID and Terminal lines when paneId and terminalId differ", () => {
    const lines = detailLines(item({ paneId: "p1", terminalId: "t1" }, "t1"), NOW);
    expect(lines.filter((l) => l.label === "Pane ID")).toEqual([{ label: "Pane ID", value: "p1" }]);
    expect(lines.filter((l) => l.label === "Terminal")).toEqual([{ label: "Terminal", value: "t1" }]);
  });
});

describe("overview pendingDecision and lastReply helpers (#280)", () => {
  it("agentRowSummary selects trimmed pendingDecision for blocked, lastReply for finished/idle/done, and null otherwise", () => {
    expect(
      agentRowSummary(
        item({
          status: "blocked",
          pendingDecision: { kind: "approval", summary: "  Allow git push?  ", observedAt: "2026-11-12T11:59:00Z" },
          lastReply: { text: "Earlier reply", at: null },
        }).agent,
      ),
    ).toEqual({ kind: "decision", text: "Allow git push?" });

    expect(
      agentRowSummary(
        item({
          status: "blocked",
          pendingDecision: null,
          lastReply: { text: "Earlier reply", at: null },
        }).agent,
      ),
    ).toBeNull();

    expect(
      agentRowSummary(
        item({
          status: "idle",
          finishedUnseen: true,
          lastReply: { text: "  Finished refactoring.  ", at: "2026-11-12T11:59:00Z" },
        }).agent,
      ),
    ).toEqual({ kind: "reply", text: "Finished refactoring." });

    expect(
      agentRowSummary(
        item({
          status: "done",
          finishedUnseen: false,
          lastReply: { text: "Done!", at: null },
        }).agent,
      ),
    ).toEqual({ kind: "reply", text: "Done!" });

    expect(
      agentRowSummary(
        item({
          status: "working",
          pendingDecision: { kind: "approval", summary: "Ignored", observedAt: "2026-11-12T11:59:00Z" },
          lastReply: { text: "Ignored", at: null },
        }).agent,
      ),
    ).toBeNull();

    expect(
      agentRowSummary(
        plain({
          status: "blocked",
          pendingDecision: { kind: "approval", summary: "Ignored", observedAt: "2026-11-12T11:59:00Z" },
          lastReply: { text: "Ignored", at: null },
        }).agent,
      ),
    ).toBeNull();

    expect(
      agentRowSummary(
        item({
          status: "idle",
          lastReply: { text: "   ", at: null },
        }).agent,
      ),
    ).toBeNull();
  });

  it("agentSpeech announces approval decisions, question decisions, and last replies", () => {
    const noCache = classifyCache(null, "blocked", NOW);

    const approval = item({
      status: "blocked",
      pendingDecision: { kind: "approval", summary: "Run rm -rf tmp", observedAt: "2026-11-12T11:59:00Z" },
    });
    expect(agentSpeech(approval, "Worker", noCache, NOW)).toContain("needs approval: Run rm -rf tmp");

    const question = item({
      status: "blocked",
      pendingDecision: { kind: "question", summary: "Keep existing migrations?", observedAt: "2026-11-12T11:59:00Z" },
    });
    expect(agentSpeech(question, "Worker", noCache, NOW)).toContain("needs answer: Keep existing migrations?");

    const reply = item({
      status: "idle",
      finishedUnseen: true,
      lastReply: { text: "Updated schema and tests.", at: "2026-11-12T11:59:00Z" },
    });
    const replySpeech = agentSpeech(reply, "Worker", classifyCache(null, "idle", NOW), NOW);
    expect(replySpeech).toContain("finished, unseen");
    expect(replySpeech).toContain("last reply: Updated schema and tests.");
  });
});
