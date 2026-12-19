import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { parseClaudeSnapshot } from "../server/harness/claude/adapter.js";

const line = (value: unknown) => JSON.stringify(value);

function assertValidTimeline(items: ReturnType<typeof parseClaudeSnapshot>["items"]) {
  for (const item of items) {
    expect(() => ProviderEventSchema.parse({ type: "timeline.item", sessionId: "test-session", item })).not.toThrow();
  }
}

describe("Claude search and fetch tool-call detail mapping", () => {
  it("maps Grep across running, files_with_matches (normal/empty/truncated), content (no numFiles!), count, and failed states", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T07:05:00.000Z", message: { role: "user", content: "Search code" } }),
      // 1. Grep files_with_matches (normal)
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T07:05:01.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-g1", name: "Grep", input: { pattern: "probe_marker" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T07:05:01.100Z",
        toolUseResult: { mode: "files_with_matches", filenames: ["sub/gamma.txt", "alpha.ts"], numFiles: 2, totalFiles: 2 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g1", content: "Found 2 files\nsub/gamma.txt\nalpha.ts" }] },
      }),
      // 2. Grep files_with_matches (truncated via appliedLimit + totalFiles > numFiles)
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "r1",
        timestamp: "2026-12-19T07:05:02.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-g2", name: "Grep", input: { pattern: "probe_marker", output_mode: "files_with_matches", head_limit: 1 } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r2",
        parentUuid: "a2",
        timestamp: "2026-12-19T07:05:02.100Z",
        toolUseResult: { mode: "files_with_matches", filenames: ["sub/gamma.txt"], numFiles: 1, totalFiles: 2, appliedLimit: 1 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g2", content: "Found 1 file limit: 1\nsub/gamma.txt" }] },
      }),
      // 3. Grep content mode (Claude writes bogus numFiles: 0, filenames: [] — MUST NOT emit numFiles!)
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "r2",
        timestamp: "2026-12-19T07:05:03.000Z",
        message: { id: "m3", role: "assistant", content: [{ type: "tool_use", id: "tu-g3", name: "Grep", input: { pattern: "GREETING", output_mode: "content", head_limit: 1 } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r3",
        parentUuid: "a3",
        timestamp: "2026-12-19T07:05:03.100Z",
        toolUseResult: {
          mode: "content",
          numFiles: 0,
          filenames: [],
          content: 'alpha.ts:1:export const GREETING = "hello_probe_marker";',
          numLines: 1,
          totalLines: 3,
          appliedLimit: 1,
        },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g3", content: 'alpha.ts:1:export const GREETING = "hello_probe_marker";\n\n[Showing results with pagination = limit: 1]' }] },
      }),
      // 4. Grep count mode
      line({
        type: "assistant",
        uuid: "a4",
        parentUuid: "r3",
        timestamp: "2026-12-19T07:05:04.000Z",
        message: { id: "m4", role: "assistant", content: [{ type: "tool_use", id: "tu-g4", name: "Grep", input: { pattern: "probe_marker", output_mode: "count" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r4",
        parentUuid: "a4",
        timestamp: "2026-12-19T07:05:04.100Z",
        toolUseResult: { mode: "count", numFiles: 2, filenames: [], content: "alpha.ts:1\nsub/gamma.txt:1", numMatches: 2 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g4", content: "alpha.ts:1\nsub/gamma.txt:1\n\nFound 2 total occurrences across 2 files." }] },
      }),
      // 5. Grep files_with_matches with 0 matches
      line({
        type: "assistant",
        uuid: "a5",
        parentUuid: "r4",
        timestamp: "2026-12-19T07:05:05.000Z",
        message: { id: "m5", role: "assistant", content: [{ type: "tool_use", id: "tu-g5", name: "Grep", input: { pattern: "NO_SUCH_TOKEN_XYZ", output_mode: "files_with_matches" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r5",
        parentUuid: "a5",
        timestamp: "2026-12-19T07:05:05.100Z",
        toolUseResult: { mode: "files_with_matches", filenames: [], numFiles: 0, totalFiles: 0 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g5", content: "No files found" }] },
      }),
      // 6. Grep failed (invalid regex)
      line({
        type: "assistant",
        uuid: "a6",
        parentUuid: "r5",
        timestamp: "2026-12-19T07:05:06.000Z",
        message: { id: "m6", role: "assistant", content: [{ type: "tool_use", id: "tu-g6", name: "Grep", input: { pattern: "[unclosed", output_mode: "content" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r6",
        parentUuid: "a6",
        timestamp: "2026-12-19T07:05:06.100Z",
        toolUseResult: "Error: Search failed — ripgrep rejected the pattern",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-g6", is_error: true, content: "Search failed — ripgrep rejected the pattern" }] },
      }),
      // 7. Grep still running (no tool_result yet)
      line({
        type: "assistant",
        uuid: "a7",
        parentUuid: "r6",
        timestamp: "2026-12-19T07:05:07.000Z",
        message: { id: "m7", role: "assistant", content: [{ type: "tool_use", id: "tu-g7", name: "Grep", input: { pattern: "pending_query", output_mode: "count" } }], stop_reason: "tool_use" },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:grep-test");
    assertValidTimeline(snap.items);
    const tools = snap.items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(7);

    // 1. files_with_matches
    expect(tools[0]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a1","tool",0]',
      callId: "tu-g1",
      name: "Grep",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "probe_marker",
        toolName: "grep",
        mode: "files_with_matches",
        filePaths: ["sub/gamma.txt", "alpha.ts"],
        numFiles: 2,
      },
    });

    // 2. files_with_matches truncated
    expect(tools[1]).toMatchObject({
      status: "completed",
      detail: {
        type: "search",
        query: "probe_marker",
        toolName: "grep",
        mode: "files_with_matches",
        filePaths: ["sub/gamma.txt"],
        numFiles: 1,
        truncated: true,
      },
    });

    // 3. content mode: NEVER emit numFiles or filePaths!
    expect(tools[2]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a3","tool",0]',
      callId: "tu-g3",
      name: "Grep",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "GREETING",
        toolName: "grep",
        mode: "content",
        content: 'alpha.ts:1:export const GREETING = "hello_probe_marker";',
        truncated: true,
      },
    });
    expect(tools[2]!.detail).not.toHaveProperty("numFiles");
    expect(tools[2]!.detail).not.toHaveProperty("filePaths");

    // 4. count mode
    expect(tools[3]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a4","tool",0]',
      callId: "tu-g4",
      name: "Grep",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "probe_marker",
        toolName: "grep",
        mode: "count",
        content: "alpha.ts:1\nsub/gamma.txt:1",
        numFiles: 2,
        numMatches: 2,
      },
    });

    // 5. zero matches
    expect(tools[4]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a5","tool",0]',
      callId: "tu-g5",
      name: "Grep",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "NO_SUCH_TOKEN_XYZ",
        toolName: "grep",
        mode: "files_with_matches",
        numFiles: 0,
      },
    });

    // 6. failed
    expect(tools[5]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a6","tool",0]',
      callId: "tu-g6",
      name: "Grep",
      status: "failed",
      error: "Search failed — ripgrep rejected the pattern",
      detail: {
        type: "search",
        query: "[unclosed",
        toolName: "grep",
        mode: "content",
      },
    });

    // 7. running
    expect(tools[6]).toEqual({
      type: "tool_call",
      id: 'claude:grep-test:["a7","tool",0]',
      callId: "tu-g7",
      name: "Grep",
      status: "running",
      error: null,
      detail: {
        type: "search",
        query: "pending_query",
        toolName: "grep",
        mode: "count",
      },
    });
  });

  it("maps Glob, WebSearch (heterogeneous results), and WebFetch across running, success, and failed states", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T07:05:50.000Z", message: { role: "user", content: "Fetch and search" } }),
      // Glob with matches
      line({
        type: "assistant",
        uuid: "a-glob1",
        parentUuid: "u1",
        timestamp: "2026-12-19T07:05:51.000Z",
        message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "tu-glob1", name: "Glob", input: { pattern: "**/*.ts" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r-glob1",
        parentUuid: "a-glob1",
        timestamp: "2026-12-19T07:05:51.100Z",
        toolUseResult: { filenames: ["alpha.ts", "beta.ts"], durationMs: 17, numFiles: 2, truncated: false, totalMatches: 2, countIsComplete: true },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-glob1", content: "alpha.ts\nbeta.ts" }] },
      }),
      // Glob with 0 matches
      line({
        type: "assistant",
        uuid: "a-glob2",
        parentUuid: "r-glob1",
        timestamp: "2026-12-19T07:05:52.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-glob2", name: "Glob", input: { pattern: "**/*.zzz" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r-glob2",
        parentUuid: "a-glob2",
        timestamp: "2026-12-19T07:05:52.100Z",
        toolUseResult: { filenames: [], durationMs: 14, numFiles: 0, truncated: false },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-glob2", content: "No files found" }] },
      }),
      // WebSearch with heterogeneous results (strings + nested content links + dup + non-http)
      line({
        type: "assistant",
        uuid: "a-ws",
        parentUuid: "r-glob2",
        timestamp: "2026-12-19T07:05:53.000Z",
        message: { id: "m3", role: "assistant", content: [{ type: "tool_use", id: "tu-ws", name: "WebSearch", input: { query: "RFC 2606 example.com" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r-ws",
        parentUuid: "a-ws",
        timestamp: "2026-12-19T07:05:58.000Z",
        toolUseResult: {
          query: "RFC 2606 example.com",
          results: [
            "Intro commentary.",
            {
              tool_use_id: "srvtoolu_1",
              content: [
                { title: "IANA Reserved Domains", url: "https://www.iana.org/domains/reserved.html" },
                { title: "Duplicate URL", url: "https://www.iana.org/domains/reserved.html" },
                { title: "Bad scheme", url: "javascript:alert(1)" },
                { title: "", url: "https://www.rfc-editor.org/info/rfc2606/" },
              ],
            },
            "Summary of RFC 2606.",
          ],
          durationSeconds: 5.6911978340000005,
          searchCount: 1,
        },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-ws", content: "fallback text" }] },
      }),
      // WebFetch success
      line({
        type: "assistant",
        uuid: "a-wf1",
        parentUuid: "r-ws",
        timestamp: "2026-12-19T07:05:59.000Z",
        message: { id: "m4", role: "assistant", content: [{ type: "tool_use", id: "tu-wf1", name: "WebFetch", input: { url: "https://example.com", prompt: "Return only the page title." } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r-wf1",
        parentUuid: "a-wf1",
        timestamp: "2026-12-19T07:06:00.000Z",
        toolUseResult: { bytes: 577, code: 200, codeText: "OK", result: "Example Domain", durationMs: 1675, url: "https://example.com" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-wf1", content: "Example Domain" }] },
      }),
      // WebFetch failed (preserves error, emits no bogus success fields even if object toolUseResult existed)
      line({
        type: "assistant",
        uuid: "a-wf2",
        parentUuid: "r-wf1",
        timestamp: "2026-12-19T07:06:01.000Z",
        message: { id: "m5", role: "assistant", content: [{ type: "tool_use", id: "tu-wf2", name: "WebFetch", input: { url: "https://nonexistent.invalid", prompt: "Return title" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r-wf2",
        parentUuid: "a-wf2",
        timestamp: "2026-12-19T07:06:02.000Z",
        toolUseResult: "Error: Socket is closed",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-wf2", is_error: true, content: "Socket is closed" }] },
      }),
      // WebFetch running
      line({
        type: "assistant",
        uuid: "a-wf3",
        parentUuid: "r-wf2",
        timestamp: "2026-12-19T07:06:03.000Z",
        message: { id: "m6", role: "assistant", content: [{ type: "tool_use", id: "tu-wf3", name: "WebFetch", input: { url: "https://example.org" } }], stop_reason: "tool_use" },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:search-fetch");
    assertValidTimeline(snap.items);
    const tools = snap.items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(6);

    expect(tools[0]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-glob1","tool",0]',
      callId: "tu-glob1",
      name: "Glob",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "**/*.ts",
        toolName: "glob",
        filePaths: ["alpha.ts", "beta.ts"],
        numFiles: 2,
        durationMs: 17,
        truncated: false,
      },
    });

    expect(tools[1]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-glob2","tool",0]',
      callId: "tu-glob2",
      name: "Glob",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "**/*.zzz",
        toolName: "glob",
        numFiles: 0,
        durationMs: 14,
        truncated: false,
      },
    });

    expect(tools[2]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-ws","tool",0]',
      callId: "tu-ws",
      name: "WebSearch",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "RFC 2606 example.com",
        toolName: "web_search",
        content: "Intro commentary.\n\nSummary of RFC 2606.",
        webResults: [
          { title: "IANA Reserved Domains", url: "https://www.iana.org/domains/reserved.html" },
          { title: "https://www.rfc-editor.org/info/rfc2606/", url: "https://www.rfc-editor.org/info/rfc2606/" },
        ],
        durationSeconds: 5.6911978340000005,
      },
    });

    expect(tools[3]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-wf1","tool",0]',
      callId: "tu-wf1",
      name: "WebFetch",
      status: "completed",
      error: null,
      detail: {
        type: "fetch",
        url: "https://example.com",
        prompt: "Return only the page title.",
        result: "Example Domain",
        code: 200,
        codeText: "OK",
        bytes: 577,
        durationMs: 1675,
      },
    });

    expect(tools[4]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-wf2","tool",0]',
      callId: "tu-wf2",
      name: "WebFetch",
      status: "failed",
      error: "Socket is closed",
      detail: {
        type: "fetch",
        url: "https://nonexistent.invalid",
        prompt: "Return title",
      },
    });

    expect(tools[5]).toEqual({
      type: "tool_call",
      id: 'claude:search-fetch:["a-wf3","tool",0]',
      callId: "tu-wf3",
      name: "WebFetch",
      status: "running",
      error: null,
      detail: {
        type: "fetch",
        url: "https://example.org",
      },
    });
  });

  it("does not cross-pollute entry-level toolUseResult across batched tool_result blocks", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T07:06:00.000Z", message: { role: "user", content: "Run batched tools" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T07:06:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-g", name: "Grep", input: { pattern: "alpha" } },
            { type: "tool_use", id: "tu-gl", name: "Glob", input: { pattern: "*.ts" } },
            { type: "tool_use", id: "tu-wf", name: "WebFetch", input: { url: "https://example.com" } },
          ],
          stop_reason: "tool_use",
        },
      }),
      // Single user entry with 3 tool_result blocks AND an entry-level toolUseResult that must NOT leak to any sibling!
      line({
        type: "user",
        uuid: "r-batch",
        parentUuid: "a1",
        timestamp: "2026-12-19T07:06:02.000Z",
        toolUseResult: {
          mode: "files_with_matches",
          filenames: ["leaked.ts"],
          numFiles: 99,
          durationMs: 42,
          code: 200,
          bytes: 123,
          result: "leaked result",
        },
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-g", content: "alpha.ts:1" },
            { type: "tool_result", tool_use_id: "tu-gl", content: "a.ts\nb.ts" },
            { type: "tool_result", tool_use_id: "tu-wf", content: "Example Body" },
          ],
        },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:batch");
    assertValidTimeline(snap.items);
    const tools = snap.items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(3);

    expect(tools[0]!.detail).toEqual({
      type: "search",
      query: "alpha",
      toolName: "grep",
      content: "alpha.ts:1",
    });
    expect(tools[1]!.detail).toEqual({
      type: "search",
      query: "*.ts",
      toolName: "glob",
      content: "a.ts\nb.ts",
    });
    expect(tools[2]!.detail).toEqual({
      type: "fetch",
      url: "https://example.com",
      result: "Example Body",
    });
  });

  it("falls back to unknown on missing/blank required fields, leaves ToolSearch/MCP unmapped, maps Task to sub_agent, and bounds large payloads", () => {
    const manyFiles = Array.from({ length: 250 }, (_, i) => `dir/${"x".repeat(2100)}-${i}.ts`);
    const manyLinks = Array.from({ length: 65 }, (_, i) => ({
      title: `Title ${"t".repeat(600)} ${i}`,
      url: `https://example.com/${i}/${"u".repeat(2100)}`,
    }));

    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T07:07:00.000Z", message: { role: "user", content: "Edge cases" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T07:07:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-blank-grep", name: "Grep", input: { pattern: "   " } },
            { type: "tool_use", id: "tu-blank-fetch", name: "WebFetch", input: { url: "" } },
            { type: "tool_use", id: "tu-nonstring-ws", name: "WebSearch", input: { query: 42 } },
            { type: "tool_use", id: "tu-toolsearch", name: "ToolSearch", input: { query: "select:WebFetch,WebSearch" } },
            { type: "tool_use", id: "tu-task", name: "Task", input: { description: "Explore", prompt: "search repo" } },
            { type: "tool_use", id: "tu-mcp", name: "mcp__github__search_code", input: { query: "foo" } },
            { type: "tool_use", id: "tu-bash-rg", name: "Bash", input: { command: "rg foo ." } },
          ],
          stop_reason: "tool_use",
        },
      }),
      // Large Glob + WebSearch + non-finite numbers
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "a1",
        timestamp: "2026-12-19T07:07:02.000Z",
        message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "tu-big-glob", name: "Glob", input: { pattern: "**/*" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r2",
        parentUuid: "a2",
        timestamp: "2026-12-19T07:07:02.100Z",
        toolUseResult: { filenames: manyFiles, numFiles: -1, durationMs: -5 },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-big-glob", content: "ok" }] },
      }),
      line({
        type: "assistant",
        uuid: "a3",
        parentUuid: "r2",
        timestamp: "2026-12-19T07:07:03.000Z",
        message: { id: "m3", role: "assistant", content: [{ type: "tool_use", id: "tu-big-ws", name: "WebSearch", input: { query: "lots" } }], stop_reason: "tool_use" },
      }),
      line({
        type: "user",
        uuid: "r3",
        parentUuid: "a3",
        timestamp: "2026-12-19T07:07:03.100Z",
        toolUseResult: { results: [{ content: manyLinks }], durationSeconds: Number.POSITIVE_INFINITY },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-big-ws", content: "ok" }] },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:edge");
    assertValidTimeline(snap.items);
    const byCallId = new Map(
      snap.items.filter((i) => i.type === "tool_call").map((t) => [t.callId, t]),
    );

    expect(byCallId.get("tu-blank-grep")?.detail.type).toBe("unknown");
    expect(byCallId.get("tu-blank-fetch")?.detail.type).toBe("unknown");
    expect(byCallId.get("tu-nonstring-ws")?.detail.type).toBe("unknown");
    expect(byCallId.get("tu-toolsearch")?.detail.type).toBe("unknown");
    expect(byCallId.get("tu-task")?.detail.type).toBe("sub_agent");
    expect(byCallId.get("tu-mcp")?.detail.type).toBe("unknown");
    expect(byCallId.get("tu-bash-rg")?.detail.type).toBe("shell");

    const bigGlob = byCallId.get("tu-big-glob")?.detail;
    expect(bigGlob?.type).toBe("search");
    if (bigGlob?.type === "search") {
      expect(bigGlob.filePaths).toHaveLength(200);
      expect(bigGlob.filePaths![0]!.length).toBeLessThanOrEqual(2048);
      expect(bigGlob.numFiles).toBeUndefined();
      expect(bigGlob.durationMs).toBeUndefined();
    }

    const bigWs = byCallId.get("tu-big-ws")?.detail;
    expect(bigWs?.type).toBe("search");
    if (bigWs?.type === "search") {
      expect(bigWs.webResults).toHaveLength(50);
      expect(bigWs.webResults![0]!.url.length).toBeLessThanOrEqual(2048);
      expect(bigWs.webResults![0]!.title.length).toBeLessThanOrEqual(512);
      expect(bigWs.durationSeconds).toBeUndefined();
    }
  });

  it("omits search output fields when toolUseResult reports interrupted: true", () => {
    const lines = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-19T07:08:00.000Z", message: { role: "user", content: "Interrupt search" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-19T07:08:01.000Z",
        message: {
          id: "m1",
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-int", name: "Glob", input: { pattern: "**/*.ts", path: "/repo" } }],
          stop_reason: "tool_use",
        },
      }),
      line({
        type: "user",
        uuid: "r1",
        parentUuid: "a1",
        timestamp: "2026-12-19T07:08:02.000Z",
        toolUseResult: { interrupted: true, filenames: ["leaked.ts"], numFiles: 1 },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-int", content: "Interrupted by user" }],
        },
      }),
    ];

    const snap = parseClaudeSnapshot(lines, "claude:interrupted");
    assertValidTimeline(snap.items);
    const tools = snap.items.filter((i) => i.type === "tool_call");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toEqual({
      type: "tool_call",
      id: 'claude:interrupted:["a1","tool",0]',
      callId: "tu-int",
      name: "Glob",
      status: "canceled",
      error: null,
      detail: {
        type: "search",
        query: "**/*.ts",
        toolName: "glob",
      },
    });
    expect(tools[0]!.detail).not.toHaveProperty("filePaths");
    expect(tools[0]!.detail).not.toHaveProperty("numFiles");
  });
});
