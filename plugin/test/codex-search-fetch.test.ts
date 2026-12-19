import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);

function assertFullAndIncrementalParity(lines: readonly string[], namespace: string) {
  const full = parseCodexSnapshot(lines, { namespace });
  for (const item of full.items) {
    expect(() => ProviderEventSchema.parse({ type: "timeline.item", sessionId: "test-session", item })).not.toThrow();
  }

  const parser = createCodexIncrementalParser({ namespace });
  const state = parser.createState({ path: "/tmp/codex-search-fetch.jsonl" });
  for (let i = 0; i < lines.length; i++) {
    parser.fold(state, [lines[i]!], i, { path: "/tmp/codex-search-fetch.jsonl" });
    expect(
      parser.toSnapshot(state, { path: "/tmp/codex-search-fetch.jsonl" }),
      `incremental parity at line ${i}`,
    ).toEqual(parseCodexSnapshot(lines.slice(0, i + 1), { namespace }));
  }

  return full;
}

describe("Codex search and fetch tool-call detail mapping (Path A + Path B)", () => {
  it("maps Path A response_item web_search_call actions (snake_case, camelCase, untyped, fallback) and folds status updates onto one item ID", () => {
    const lines = [
      line({ timestamp: "2026-12-19T07:08:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      // 1. Lifecycle fold: in_progress -> searching -> completed reuses first ordinal's item ID with zero duplicates
      line({
        timestamp: "2026-12-19T07:08:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-life", status: "in_progress", action: { type: "other" } },
      }),
      line({
        timestamp: "2026-12-19T07:08:01.500Z",
        ordinal: 2,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-life", status: "searching", action: { type: "search", queries: ["  ", "RFC 2606"] } },
      }),
      line({
        timestamp: "2026-12-19T07:08:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-life", status: "completed", action: { type: "search", queries: ["  ", "RFC 2606"] } },
      }),
      // 2. open_page (snake_case) -> fetch
      line({
        timestamp: "2026-12-19T07:08:03.000Z",
        ordinal: 4,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-open", status: "completed", action: { type: "open_page", url: "https://example.com" } },
      }),
      // 3. find_in_page (snake_case) -> search + valid url annotation
      line({
        timestamp: "2026-12-19T07:08:04.000Z",
        ordinal: 5,
        type: "response_item",
        payload: {
          type: "web_search_call",
          id: "ws-find",
          status: "completed",
          action: { type: "find_in_page", pattern: "More information", url: "https://example.com/page" },
        },
      }),
      // 4. findInPage (camelCase) with non-http url -> search without invalid annotation
      line({
        timestamp: "2026-12-19T07:08:05.000Z",
        ordinal: 6,
        type: "response_item",
        payload: {
          type: "web_search_call",
          call_id: "ws-find-camel",
          status: "completed",
          action: { type: "findInPage", query: "hello", url: "javascript:alert(1)" },
        },
      }),
      // 5. Failed lifecycle fold: in_progress with action -> failed omitting action preserves detail & reuses ID
      line({
        timestamp: "2026-12-19T07:08:06.000Z",
        ordinal: 7,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-fail", status: "in_progress", action: { type: "openPage", url: "https://nonexistent.invalid" } },
      }),
      line({
        timestamp: "2026-12-19T07:08:06.500Z",
        ordinal: 8,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-fail", status: "failed", error: "DNS lookup failed" },
      }),
      // 6. Missing/blank required fields & `other` -> unknown
      line({
        timestamp: "2026-12-19T07:08:07.000Z",
        ordinal: 9,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-bad-open", status: "completed", action: { type: "open_page", url: "   " } },
      }),
      line({
        timestamp: "2026-12-19T07:08:08.000Z",
        ordinal: 10,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-bad-find", status: "completed", action: { type: "find_in_page", url: "https://example.com" } },
      }),
      line({
        timestamp: "2026-12-19T07:08:09.000Z",
        ordinal: 11,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-other", status: "completed", action: { type: "other" } },
      }),
      line({ timestamp: "2026-12-19T07:08:10.000Z", ordinal: 12, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    // Check intermediate running state while ws-life is `searching`
    const midSnap = parseCodexSnapshot(lines.slice(0, 3), { namespace: "codex:path-a" });
    expect(midSnap.turnState).toBe("working");
    expect(midSnap.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:path-a:[1,"web_search","ws-life"]',
        callId: 'codex:path-a:[1,"web_search","ws-life"]',
        name: "web_search",
        status: "running",
        error: null,
        detail: { type: "search", query: "RFC 2606", toolName: "web_search" },
      },
    ]);

    const full = assertFullAndIncrementalParity(lines, "codex:path-a");
    expect(full.turnState).toBe("idle");
    expect(full.items).toHaveLength(8);

    expect(full.items[0]).toEqual({
      type: "tool_call",
      id: 'codex:path-a:[1,"web_search","ws-life"]',
      callId: 'codex:path-a:[1,"web_search","ws-life"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: { type: "search", query: "RFC 2606", toolName: "web_search" },
    });
    expect(full.items[1]).toEqual({
      type: "tool_call",
      id: 'codex:path-a:[4,"web_search","ws-open"]',
      callId: 'codex:path-a:[4,"web_search","ws-open"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: { type: "fetch", url: "https://example.com" },
    });
    expect(full.items[2]).toEqual({
      type: "tool_call",
      id: 'codex:path-a:[5,"web_search","ws-find"]',
      callId: 'codex:path-a:[5,"web_search","ws-find"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "More information",
        toolName: "web_search",
        annotations: ["https://example.com/page"],
      },
    });
    expect(full.items[3]).toEqual({
      type: "tool_call",
      id: 'codex:path-a:[6,"web_search","ws-find-camel"]',
      callId: 'codex:path-a:[6,"web_search","ws-find-camel"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: { type: "search", query: "hello", toolName: "web_search" },
    });
    expect(full.items[4]).toEqual({
      type: "tool_call",
      id: 'codex:path-a:[7,"web_search","ws-fail"]',
      callId: 'codex:path-a:[7,"web_search","ws-fail"]',
      name: "web_search",
      status: "failed",
      error: "DNS lookup failed",
      detail: { type: "fetch", url: "https://nonexistent.invalid" },
    });
    expect(full.items[5]).toMatchObject({ id: 'codex:path-a:[9,"web_search","ws-bad-open"]', detail: { type: "unknown" } });
    expect(full.items[6]).toMatchObject({ id: 'codex:path-a:[10,"web_search","ws-bad-find"]', detail: { type: "unknown" } });
    expect(full.items[7]).toMatchObject({ id: 'codex:path-a:[11,"web_search","ws-other"]', detail: { type: "unknown" } });
  });

  it("cancels running web_search_call on turn_aborted in both full and incremental paths", () => {
    const lines = [
      line({ timestamp: "2026-12-19T07:08:00.000Z", ordinal: 0, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      line({
        timestamp: "2026-12-19T07:08:01.000Z",
        ordinal: 1,
        type: "response_item",
        payload: { type: "web_search_call", id: "ws-abort", status: "searching", action: { type: "search", query: "aborted" } },
      }),
      line({ timestamp: "2026-12-19T07:08:02.000Z", ordinal: 2, type: "event_msg", payload: { type: "turn_aborted", turn_id: "t1" } }),
    ];

    const full = assertFullAndIncrementalParity(lines, "codex:abort-ws");
    expect(full.turnState).toBe("idle");
    expect(full.items).toEqual([
      {
        type: "tool_call",
        id: 'codex:abort-ws:[1,"web_search","ws-abort"]',
        callId: 'codex:abort-ws:[1,"web_search","ws-abort"]',
        name: "web_search",
        status: "canceled",
        error: null,
        detail: { type: "search", query: "aborted", toolName: "web_search" },
      },
    ]);
  });

  it("maps Path B event_msg item_completed Extension web.search (search, openPage, findInPage, error) while leaving outer custom_tool_call IDs untouched", () => {
    const manyResults = Array.from({ length: 60 }, (_, i) => ({
      type: "text_result",
      title: `Result ${i}`,
      url: `https://example.org/doc/${i}`,
    }));

    const lines = [
      line({ timestamp: "2026-12-19T07:08:04.000Z", ordinal: 0, type: "session_meta", payload: { id: "s-ext" } }),
      line({ timestamp: "2026-12-19T07:08:05.000Z", ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      // Outer code-mode exec call (must keep its exact ID and NOT be parsed as search)
      line({
        timestamp: "2026-12-19T07:08:09.842Z",
        ordinal: 14,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          id: "ctc_1",
          status: "completed",
          call_id: "call_exec_1",
          name: "exec",
          input: 'const r = await tools.web__run({search_query:[{q:"RFC 2606 example.com"}]});',
        },
      }),
      // Non-web Extension & CommandExecution item_completed must be ignored
      line({
        timestamp: "2026-12-19T07:08:10.000Z",
        ordinal: 15,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: { type: "CommandExecution", id: "exec-cmd", command: ["/bin/zsh", "-lc", "rg foo ."], status: "completed" },
        },
      }),
      line({
        timestamp: "2026-12-19T07:08:10.500Z",
        ordinal: 151,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: { type: "Extension", kind: "other.ext", id: "exec-other" },
        },
      }),
      // 1. Extension web.search -> search with results + dedup + cap + durationMs
      line({
        timestamp: "2026-12-19T07:08:12.194Z",
        ordinal: 16,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: {
            type: "Extension",
            kind: "web.search",
            id: "exec-23316060",
            query: "RFC 2606 example.com",
            action: { type: "search", query: "RFC 2606 example.com", queries: null },
            results: [
              { type: "text_result", title: "RFC 2606", url: "https://datatracker.ietf.org/doc/rfc2606/" },
              { type: "text_result", title: "Duplicate", url: "https://datatracker.ietf.org/doc/rfc2606/" },
              { type: "text_result", title: "Invalid", url: "ftp://files.example.com" },
              ...manyResults,
            ],
          },
          started_at_ms: 1797664089907,
          completed_at_ms: 1797664092194,
        },
      }),
      line({
        timestamp: "2026-12-19T07:08:12.196Z",
        ordinal: 17,
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "call_exec_1", output: "ok" },
      }),
      // 2. Extension web.search -> openPage (success)
      line({
        timestamp: "2026-12-19T07:09:54.912Z",
        ordinal: 20,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: {
            type: "Extension",
            kind: "web.search",
            id: "exec-open-1",
            query: "https://example.com",
            action: { type: "openPage", url: "https://example.com" },
            results: [
              {
                type: "text_result",
                domain: "example.com",
                ref_id: "turn0view0",
                snippet: "Total lines: 2",
                title: "Example Domain",
                url: "https://example.com/",
              },
            ],
          },
          started_at_ms: 1797664192939,
          completed_at_ms: 1797664194912,
        },
      }),
      // 3. Extension web.search -> findInPage
      line({
        timestamp: "2026-12-19T07:10:00.004Z",
        ordinal: 21,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: {
            type: "Extension",
            kind: "web.search",
            id: "exec-find-1",
            query: "'More information'",
            action: { type: "findInPage", url: null, pattern: "More information" },
            results: [
              {
                type: "text_result",
                domain: "example.com",
                ref_id: "turn1view0",
                snippet: "Total lines: 1",
                title: "Example Domain",
                url: "https://example.com/",
              },
            ],
          },
          started_at_ms: 1797664197925,
          completed_at_ms: 1797664200004,
        },
      }),
      // 4. Extension web.search -> openPage with Internal Error text result + invalid negative timestamps
      line({
        timestamp: "2026-12-19T07:10:07.285Z",
        ordinal: 26,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: {
            type: "Extension",
            kind: "web.search",
            id: "exec-open-err",
            query: "https://nonexistent.invalid",
            action: { type: "openPage", url: "https://nonexistent.invalid" },
            results: [{ type: "text_result", ref_id: "turn2view0", title: "Internal Error" }],
          },
          started_at_ms: 2000,
          completed_at_ms: 1000, // invalid negative duration -> must omit durationMs!
        },
      }),
      // 5. Extension web.search -> explicit failed status
      line({
        timestamp: "2026-12-19T07:10:08.000Z",
        ordinal: 27,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "t1",
          item: {
            type: "Extension",
            kind: "web.search",
            id: "exec-fail-1",
            status: "failed",
            error: "Upstream search unavailable",
            query: "outage",
            action: { type: "search", query: "outage" },
            results: [{ type: "text_result", title: "Should not emit", url: "https://example.com" }],
          },
          started_at_ms: 1000,
          completed_at_ms: 2000,
        },
      }),
      line({ timestamp: "2026-12-19T07:10:09.000Z", ordinal: 28, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
    ];

    const full = assertFullAndIncrementalParity(lines, "codex:path-b");
    expect(full.turnState).toBe("idle");
    expect(full.items).toHaveLength(6);

    // Outer custom_tool_call keeps exact existing ID and unknown detail
    expect(full.items[0]).toMatchObject({
      type: "tool_call",
      id: 'codex:path-b:[14,"tool","call_exec_1"]',
      name: "exec",
      status: "completed",
      detail: { type: "unknown" },
    });

    // 1. search (capped at 50 webResults, deduped, valid http(s) only, durationMs = 2287)
    expect(full.items[1]).toMatchObject({
      type: "tool_call",
      id: 'codex:path-b:[16,"web_search","exec-23316060"]',
      name: "web_search",
      status: "completed",
      detail: {
        type: "search",
        query: "RFC 2606 example.com",
        toolName: "web_search",
        durationMs: 2287,
      },
    });
    if (full.items[1]?.type === "tool_call" && full.items[1].detail.type === "search") {
      expect(full.items[1].detail.webResults).toHaveLength(50);
      expect(full.items[1].detail.webResults![0]).toEqual({
        title: "RFC 2606",
        url: "https://datatracker.ietf.org/doc/rfc2606/",
      });
    }

    // 2. openPage -> fetch
    expect(full.items[2]).toEqual({
      type: "tool_call",
      id: 'codex:path-b:[20,"web_search","exec-open-1"]',
      callId: 'codex:path-b:[20,"web_search","exec-open-1"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "fetch",
        url: "https://example.com",
        result: "Example Domain\nTotal lines: 2",
        durationMs: 1973,
      },
    });

    // 3. findInPage -> search
    expect(full.items[3]).toEqual({
      type: "tool_call",
      id: 'codex:path-b:[21,"web_search","exec-find-1"]',
      callId: 'codex:path-b:[21,"web_search","exec-find-1"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "More information",
        toolName: "web_search",
        webResults: [{ title: "Example Domain", url: "https://example.com/" }],
        durationMs: 2079,
      },
    });

    // 4. openPage with Internal Error + omitted invalid durationMs
    expect(full.items[4]).toEqual({
      type: "tool_call",
      id: 'codex:path-b:[26,"web_search","exec-open-err"]',
      callId: 'codex:path-b:[26,"web_search","exec-open-err"]',
      name: "web_search",
      status: "completed",
      error: null,
      detail: {
        type: "fetch",
        url: "https://nonexistent.invalid",
        result: "Internal Error",
      },
    });

    // 5. explicit failed Extension web.search emits no bogus webResults or durationMs
    expect(full.items[5]).toEqual({
      type: "tool_call",
      id: 'codex:path-b:[27,"web_search","exec-fail-1"]',
      callId: 'codex:path-b:[27,"web_search","exec-fail-1"]',
      name: "web_search",
      status: "failed",
      error: "Upstream search unavailable",
      detail: {
        type: "search",
        query: "outage",
        toolName: "web_search",
      },
    });
  });
});
