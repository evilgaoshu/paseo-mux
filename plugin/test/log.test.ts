import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLogger,
  extractErrorCode,
  hashShort,
  isDebugEnabledFor,
  LogRateLimiter,
  MAX_LOG_VALUE_CHARS,
  MAX_RATE_LIMIT_KEYS,
  resetLogRateLimitsForTests,
  safeFileName,
  type LogLevel,
} from "../server/log.js";
import { auditPluginLogs } from "./support/e2e-log-gate.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetLogRateLimitsForTests();
});

describe("structured logger (server/log.ts)", () => {
  it("formats single-line prefix and key=value fields across all levels", () => {
    const entries: Array<{ level: LogLevel; line: string }> = [];
    const log = createLogger("prompt", {
      sink: (level, line) => entries.push({ level, line }),
      isDebugEnabled: () => true,
    });

    expect(log.debug("check", { paneId: "tmux:%1", count: 2, ok: true, extra: null, skipped: undefined })).toBe(true);
    expect(log.info("accepted", { adapter: "fake", elapsedMs: 12 })).toBe(true);
    expect(log.warn("rejected", { reason: "draft_present" })).toBe(true);
    expect(log.error("unexpected", { code: "EIO" })).toBe(true);

    expect(entries).toEqual([
      {
        level: "debug",
        line: "[paseo-mux:prompt] level=debug event=check paneId=tmux:%1 count=2 ok=true extra=null",
      },
      {
        level: "info",
        line: "[paseo-mux:prompt] level=info event=accepted adapter=fake elapsedMs=12",
      },
      {
        level: "warn",
        line: "[paseo-mux:prompt] level=warn event=rejected reason=draft_present",
      },
      {
        level: "error",
        line: "[paseo-mux:prompt] level=error event=unexpected code=EIO",
      },
    ]);
  });

  it("routes debug/info/warn to console.log (stdout) and error to console.error (stderr)", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const log = createLogger("session", { isDebugEnabled: () => true });
    log.debug("tick", { n: 1 });
    log.info("opened", { paneId: "hc:t1" });
    log.warn("disconnected", { code: "timeout" });
    log.error("crash", { code: "unknown_error" });

    expect(logSpy).toHaveBeenCalledTimes(3);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0]?.[0]).toContain("level=debug");
    expect(logSpy.mock.calls[1]?.[0]).toContain("level=info");
    expect(logSpy.mock.calls[2]?.[0]).toContain("level=warn");
    expect(errSpy.mock.calls[0]?.[0]).toContain("level=error");
  });

  it("sanitizes ANSI, control chars, newlines, length cap, quoting, and identifiers", () => {
    const lines: string[] = [];
    const log = createLogger("bad subsystem!", {
      sink: (_level, line) => lines.push(line),
    });

    log.info("bad event!", {
      ansi: "\u001b[31mred\u001b[0m\u001b]0;win\u0007ok",
      multiline: "line1\r\nline2\tline3\x00\x07\x7f",
      longVal: "a".repeat(200),
      withEq: "a=b",
      withQuote: 'say "hi" \\ there',
      empty: "",
      nonFinite: Number.NaN,
      "bad key!": "should-be-dropped",
    });

    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\r");
    expect(line).not.toContain("\u001b");
    expect(line).toContain("[paseo-mux:unknown]");
    expect(line).toContain("event=invalid_event");
    expect(line).toContain("ansi=redok");
    expect(line).toContain('multiline="line1  line2 line3"');
    expect(line).toContain(`longVal=${"a".repeat(MAX_LOG_VALUE_CHARS)}`);
    expect(line).not.toContain("a".repeat(MAX_LOG_VALUE_CHARS + 1));
    expect(line).toContain('withEq="a=b"');
    expect(line).toContain('withQuote="say \\"hi\\" \\\\ there"');
    expect(line).toContain('empty=""');
    expect(line).toContain("nonFinite=null");
    expect(line).not.toContain("should-be-dropped");
  });

  it("gates debug logs behind PASEO_MUX_DEBUG env var without consuming rate-limit budget", () => {
    expect(isDebugEnabledFor("prompt", {})).toBe(false);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "" })).toBe(false);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "0" })).toBe(false);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "false" })).toBe(false);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "1" })).toBe(true);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "true" })).toBe(true);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "*" })).toBe(true);
    expect(isDebugEnabledFor("prompt", { PASEO_MUX_DEBUG: "dedup, prompt" })).toBe(true);
    expect(isDebugEnabledFor("PROMPT", { PASEO_MUX_DEBUG: "prompt" })).toBe(true);
    expect(isDebugEnabledFor("session", { PASEO_MUX_DEBUG: "dedup, prompt" })).toBe(false);

    const lines: string[] = [];
    const env: Record<string, string | undefined> = { PASEO_MUX_DEBUG: "dedup" };
    const limiter = new LogRateLimiter();
    const log = createLogger("prompt", {
      sink: (_level, line) => lines.push(line),
      env,
      rateLimiter: limiter,
    });

    expect(log.debug("skipped", { a: 1 }, { key: "k1", maxInWindow: 1 })).toBe(false);
    expect(lines).toHaveLength(0);
    expect(limiter.size).toBe(0);

    env.PASEO_MUX_DEBUG = "prompt";
    expect(log.debug("emitted", { a: 2 }, { key: "k1", maxInWindow: 1 })).toBe(true);
    expect(lines).toHaveLength(1);
    expect(limiter.size).toBe(1);
  });

  it("rate-limits per key, reports suppressed=<N> on next window, evicts oldest key, and resets for tests", () => {
    let nowMs = 1_000;
    const lines: string[] = [];
    const log = createLogger("dedup", {
      sink: (_level, line) => lines.push(line),
      now: () => nowMs,
    });

    // maxInWindow = 2, windowMs = 10_000
    expect(log.warn("miss", { n: 1 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(log.warn("miss", { n: 2 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(log.warn("miss", { n: 3 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(false);
    expect(log.warn("miss", { n: 4 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(false);
    expect(lines).toHaveLength(2);

    // Independent key is unaffected.
    expect(log.warn("miss", { n: 1 }, { key: "k2", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(lines).toHaveLength(3);

    // Advance into next window -> allowed with suppressed=2, then reset.
    nowMs += 10_000;
    expect(log.warn("miss", { n: 5 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(lines[3]).toContain("n=5 suppressed=2");

    expect(log.warn("miss", { n: 6 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(lines[4]).not.toContain("suppressed=");

    // Suppress again, then verify resetLogRateLimitsForTests clears persistent logger state.
    expect(log.warn("miss", { n: 7 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(false);
    resetLogRateLimitsForTests();
    expect(log.warn("miss", { n: 8 }, { key: "k1", windowMs: 10_000, maxInWindow: 2 })).toBe(true);
    expect(lines.at(-1)).not.toContain("suppressed=");
  });

  it("evicts oldest key when rate limiter reaches MAX_RATE_LIMIT_KEYS", () => {
    const limiter = new LogRateLimiter();
    for (let i = 0; i < MAX_RATE_LIMIT_KEYS; i++) {
      expect(limiter.check(`key-${i}`, 1_000, 60_000, 1).allowed).toBe(true);
    }
    expect(limiter.size).toBe(MAX_RATE_LIMIT_KEYS);

    // key-0 is currently saturated; inserting one more key evicts key-0.
    expect(limiter.check("key-0", 1_001, 60_000, 1).allowed).toBe(false);
    expect(limiter.check("key-overflow", 1_002, 60_000, 1).allowed).toBe(true);
    expect(limiter.size).toBe(MAX_RATE_LIMIT_KEYS);
    // key-0 was evicted so it starts fresh.
    expect(limiter.check("key-0", 1_003, 60_000, 1).allowed).toBe(true);
  });

  it("extracts privacy-safe error codes, short hashes, and safe filenames", () => {
    expect(extractErrorCode(Object.assign(new Error("secret details"), { code: "ENOENT" }))).toBe("ENOENT");
    expect(extractErrorCode({ code: "hc_timeout" })).toBe("hc_timeout");
    expect(extractErrorCode({ code: "code with spaces" })).toBe("unknown_error");
    expect(extractErrorCode({ code: "x".repeat(49) })).toBe("unknown_error");
    expect(extractErrorCode({ code: "TypeError" })).toBe("unknown_error");
    expect(extractErrorCode({ code: "ZodError" })).toBe("unknown_error");
    expect(extractErrorCode(new TypeError("secret message"))).toBe("unknown_error");
    expect(extractErrorCode(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe("timeout");
    expect(extractErrorCode(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe("aborted");
    expect(extractErrorCode(new DOMException("aborted", "AbortError"))).toBe("aborted");
    expect(extractErrorCode(new DOMException("timed out", "TimeoutError"))).toBe("timeout");
    expect(extractErrorCode("raw secret string")).toBe("unknown_error");
    expect(extractErrorCode(null)).toBe("unknown_error");

    const expectedHash = createHash("sha256").update("session-abc").digest("hex").slice(0, 8);
    expect(hashShort("session-abc")).toBe(expectedHash);
    expect(hashShort("session-abc")).toMatch(/^[0-9a-f]{8}$/);

    expect(safeFileName("/Users/alice/secret-project/session-1.jsonl")).toBe("session-1.jsonl");
    expect(safeFileName("C:\\Users\\alice\\secret\\rollout.jsonl")).toBe("rollout.jsonl");
    expect(safeFileName(`/tmp/dir/${"x".repeat(100)}.jsonl`)).toHaveLength(64);
    expect(safeFileName("/tmp/dir/\u001b[31mfile\nname\u001b[0m.jsonl")).toBe("file name.jsonl");
    expect(safeFileName("")).toBe("unknown");
    expect(safeFileName("/")).toBe("unknown");
  });

  it("emits debug/info/warn lines compatible with auditPluginLogs (0 violations), while error trips stderr", () => {
    const captured: Array<{ stream: "stdout" | "stderr"; message: string }> = [
      { stream: "stdout", message: "Plugin ready" },
    ];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      captured.push({ stream: "stdout", message: String(msg) });
    });
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      captured.push({ stream: "stderr", message: String(msg) });
    });

    const log = createLogger("prompt", { isDebugEnabled: () => true });
    log.debug("probe", { paneId: "tmux:%1" });
    log.info("delivery_accepted", { paneId: "tmux:%1", elapsedMs: 14 });
    log.warn("delivery_failed", {
      code: extractErrorCode(new TypeError("secret failure")),
      reason: "not_written",
    });

    expect(auditPluginLogs(captured)).toEqual([]);

    log.error("unexpected_failure", { code: extractErrorCode(new Error("boom")) });
    const violations = auditPluginLogs(captured);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("plugin.stderr");
  });
});
