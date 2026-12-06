import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openJsonlTranscript, parseJsonlRecords } from "../server/harness/jsonl-tail.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "jsonl-tail-test-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function parseSimple(lines: readonly string[], ctx: { updatedAt?: string }) {
  const records = parseJsonlRecords(lines);
  const items = records.map((rec) => ({
    id: `t:${rec.value.id}`,
    type: rec.value.role === "user" ? ("user_message" as const) : ("assistant_message" as const),
    text: String(rec.value.text ?? ""),
  }));
  const chainIds = records.map((rec) => String(rec.value.id));
  return {
    items,
    timestamps: {},
    updatedAt: ctx.updatedAt,
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: records.at(-1)?.value.role === "user" ? ("working" as const) : ("idle" as const),
    lastTurnEnd: records.at(-1)?.value.role === "assistant" ? ("completed" as const) : undefined,
    lastTurnEndId: records.at(-1)?.value.role === "assistant" ? String(records.at(-1)!.value.id) : undefined,
  };
}

describe("parseJsonlRecords & openJsonlTranscript", () => {
  it("skips blank, malformed, and non-object JSONL lines", () => {
    const parsed = parseJsonlRecords(["", "   ", '{"id":"1"}', "not-json", "[1,2,3]", '"str"', '{"id":"2"}']);
    expect(parsed.map((r) => ({ lineIndex: r.lineIndex, id: r.value.id }))).toEqual([
      { lineIndex: 2, id: "1" },
      { lineIndex: 6, id: "2" },
    ]);
  });

  it("returns an empty idle snapshot when the file does not yet exist, then tails once created", async () => {
    const file = join(dir, "session.jsonl");
    const reader = openJsonlTranscript({ path: file, parseSnapshot: parseSimple, pollMs: 50 });
    try {
      const s0 = await reader.snapshot();
      expect(s0.items).toEqual([]);
      expect(s0.turnState).toBe("idle");

      // Write first complete line plus a partial trailing line (no newline yet).
      await writeFile(file, '{"id":"u1","role":"user","text":"hello"}\n{"id":"a1","role":"ass');
      const s1 = await reader.snapshot();
      expect(s1.items).toEqual([{ id: "t:u1", type: "user_message", text: "hello" }]);
      expect(s1.turnState).toBe("working");
      expect(s1.extendsPrevious(s0)).toBe(true);

      // Finish the partial line.
      await appendFile(file, 'istant","text":"hi"}\n');
      const s2 = await reader.snapshot();
      expect(s2.items).toHaveLength(2);
      expect(s2.turnState).toBe("idle");
      expect(s2.lastTurnEnd).toBe("completed");
      expect(s2.extendsPrevious(s1)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("supports lazy path discovery via resolvePath (e.g. Codex rollout created on turn 1)", async () => {
    const file = join(dir, "rollout-2026-uuid.jsonl");
    let available = false;
    let calls = 0;
    const reader = openJsonlTranscript({
      resolvePath: async () => {
        calls++;
        return available ? file : null;
      },
      parseSnapshot: parseSimple,
      pollMs: 50,
    });
    try {
      const s0 = await reader.snapshot();
      expect(s0.items).toEqual([]);
      expect(s0.turnState).toBe("idle");
      expect(calls).toBe(1);

      await writeFile(file, '{"id":"u1","role":"user","text":"go"}\n');
      available = true;
      const s1 = await reader.snapshot();
      expect(s1.items).toEqual([{ id: "t:u1", type: "user_message", text: "go" }]);
      expect(calls).toBe(2);

      // Subsequent snapshots reuse the cached FileTail without calling resolvePath again.
      await reader.snapshot();
      expect(calls).toBe(2);
    } finally {
      reader.close();
    }
  });

  it("detects history divergence via extendsPrevious when earlier entries change", async () => {
    const file = join(dir, "branch.jsonl");
    const replacement = join(dir, "branch.replacement.jsonl");
    await writeFile(file, '{"id":"u1","role":"user","text":"one"}\n{"id":"a1","role":"assistant","text":"r1"}\n');
    const reader = openJsonlTranscript({ path: file, parseSnapshot: parseSimple, pollMs: 50 });
    try {
      const s1 = await reader.snapshot();
      // Atomic replacement with diverged entry IDs (simulates branch/rewind).
      await writeFile(replacement, '{"id":"u1","role":"user","text":"one"}\n{"id":"a2","role":"assistant","text":"r2"}\n{"id":"u2","role":"user","text":"two"}\n');
      await rename(replacement, file);
      const s2 = await reader.snapshot();
      expect(s2.extendsPrevious(s1)).toBe(false);
    } finally {
      reader.close();
    }
  });
});
