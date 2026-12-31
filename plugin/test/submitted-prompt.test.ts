import { describe, expect, it } from "vitest";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { unwrapClaudePrompt } from "../server/harness/claude/recorded-prompt.js";
import {
  correlateSubmittedQueue,
  findSubmittedRow,
  matchSubmittedText,
  userRowsSince,
  type SubmittedPrompt,
} from "../server/submitted-prompt.js";

const wrap = (body: string, id = "6d15", closeId = id) =>
  `<pasted_content id="${id}">\n${body}\n</pasted_content id="${closeId}">\n`;
const match = (submitted: string, recorded: string, pastedImages = 0) =>
  matchSubmittedText({ text: submitted, pastedImages }, recorded, claudeAdapter);

describe("unwrapClaudePrompt", () => {
  const unwrap = (recorded: string, pastedImages = 0) => unwrapClaudePrompt(recorded, { pastedImages });

  it("removes one paste wrapper that spans the whole message", () => {
    expect(unwrap(wrap("line one\n\n  line two"))).toBe("line one\n\n  line two");
    expect(unwrap(wrap(wrap("inner", "aaaa").trimEnd(), "bbbb"))).toBe(wrap("inner", "aaaa").trimEnd());
    // A tag pair inside the paste stays, even with the wrapper's own id.
    expect(unwrap(wrap(`a\n</pasted_content id="6d15">\nb`))).toBe(`a\n</pasted_content id="6d15">\nb`);
  });

  it.each([
    ["mismatched ids", wrap("body", "6d15", "7e26").trimEnd()],
    ["no closing tag", `<pasted_content id="6d15">\nbody`],
    ["no opening tag", `body\n</pasted_content id="6d15">`],
    ["no id", "<pasted_content>\nbody\n</pasted_content>"],
    ["a closing tag without the id", `<pasted_content id="6d15">\nbody\n</pasted_content>`],
    ["tags that share a line with the body", `<pasted_content id="6d15">body</pasted_content id="6d15">`],
    ["text before the wrapper", `note\n${wrap("body").trimEnd()}`],
    ["text after the wrapper", `${wrap("body")}note`],
  ])("keeps a message with %s", (_name, recorded) => {
    expect(unwrap(recorded)).toBe(recorded);
  });

  it("reads an escaped tag inside the wrapper both as recorded and without the backslash, and nowhere else", () => {
    const escaped = `a\n<\\pasted_content id="7e26">\nold\n<\\/pasted_content id="7e26">\nb`;
    const plain = `a\n<pasted_content id="7e26">\nold\n</pasted_content id="7e26">\nb`;
    expect(unwrap(wrap(escaped))).toEqual([escaped, plain]);
    expect(unwrap(escaped)).toBe(escaped);
    expect(unwrap(`note\n${wrap(escaped).trimEnd()}`)).toBe(`note\n${wrap(escaped).trimEnd()}`);
  });

  it("removes exactly the leading image chips Paseo's images account for", () => {
    expect(unwrap("[Image #1] explain", 1)).toBe("explain");
    expect(unwrap("[Image #3][Image #4]\nexplain", 2)).toBe("explain");
    expect(unwrap(`[Image #1]${wrap("long")}`, 1)).toBe("long");
    expect(unwrap("[Image #1] explain", 0)).toBe("[Image #1] explain");
    expect(unwrap("[Image #1] explain", 2)).toBe("[Image #1] explain");
    expect(unwrap("[Image #1] [Image #2] explain", 1)).toBe("[Image #2] explain");
    expect(unwrap("explain [Image #1]", 1)).toBe("explain [Image #1]");
  });
});

describe("matchSubmittedText", () => {
  it("tells an exact record from one that only differs by what the CLI added", () => {
    expect(match("hello\nworld", "hello\nworld")).toBe("exact");
    expect(match("hello\nworld", wrap("hello\nworld"))).toBe("equivalent");
    expect(match("hello\nworld\n", wrap("hello\nworld\n"))).toBe("equivalent");
    // Claude Code 2.1.345 puts a blank line before the wrapper even when nothing precedes the paste.
    expect(match("hello\nworld", `\n\n${wrap("hello\nworld")}`)).toBe("equivalent");
    expect(match("explain", "[Image #1] explain", 1)).toBe("equivalent");
  });

  it("matches a paste with tags of its own, whether or not the CLI escaped them in the record", () => {
    const sent = `summary\n<pasted_content id="7e26">\nold\n</pasted_content id="7e26">\nnow fix it`;
    // Claude Code 2.1.358 escapes them; 2.1.339 and 2.1.346 do not.
    const escaped = sent.replace("<pasted", "<\\pasted").replace("</pasted", "<\\/pasted");
    expect(match(sent, `\n\n${wrap(escaped)}`)).toBe("equivalent");
    expect(match(sent, wrap(sent))).toBe("equivalent");
    expect(match(sent, wrap(escaped.replace("fix it", "drop it")))).toBeNull();
    // Without the CLI's wrapper the backslashes are somebody's own text.
    expect(match(sent, escaped)).toBeNull();
    // A prompt typed with the backslashes keeps them, and is not the prompt without them.
    expect(match(escaped, wrap(escaped))).toBe("equivalent");
    expect(match(escaped, escaped)).toBe("exact");
    expect(match(escaped, wrap(sent))).toBeNull();
  });

  it("ignores line-ending style, outer whitespace and invisible characters", () => {
    expect(match("a\r\nb\rc\n", "a\nb\nc")).toBe("equivalent");
    expect(match("zero\u200bwidth \u200e\ufeffmark", "zerowidth mark")).toBe("equivalent");
    expect(match("team \u{1f468}\u200d\u{1f469}", "team \u{1f468}\u{1f469}")).toBe("equivalent");
  });

  it("does not match prompts whose real content differs", () => {
    expect(match("run the tests", wrap("run the test"))).toBeNull();
    expect(match("run the tests", wrap("run the tests\nthen deploy"))).toBeNull();
    expect(match("if a:\n  b\n  c", wrap("if a:\n  b\nc"))).toBeNull();
    expect(match("one two", wrap("one\ntwo"))).toBeNull();
    expect(match("flag \u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}", "flag \u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}")).toBeNull();
    expect(match("heart \u2764\ufe0f", "heart \u2764")).toBeNull();
    expect(match("run the tests", wrap("run the tests", "6d15", "7e26"))).toBeNull();
  });

  it("keeps markers the user typed: they must be in the record too", () => {
    const quoted = wrap("quoted").trimEnd();
    expect(match(quoted, quoted)).toBe("exact");
    expect(match(quoted, `${quoted}\n`)).toBe("equivalent");
    expect(match(quoted, wrap(quoted, "beef"))).toBe("equivalent");
    expect(match(quoted, "quoted")).toBeNull();
    expect(match(quoted, wrap("quoted", "beef"))).toBeNull();
    expect(match("[Image #1] is blurry", "[Image #1] is blurry")).toBe("exact");
    expect(match("[Image #1] is blurry", "[Image #1] [Image #1] is blurry", 1)).toBe("equivalent");
    expect(match("[Image #1] is blurry", "is blurry")).toBeNull();
    // No image was sent with this prompt, so the chip belongs to another message.
    expect(match("is blurry", "[Image #1] is blurry")).toBeNull();
  });

  it("never matches on empty comparison text", () => {
    expect(match("\u200b", "\u200d")).toBeNull();
    expect(match("\u200b", wrap(""))).toBeNull();
    expect(match("\u200b", "[Image #1]", 1)).toBeNull();
  });

  it("matches an image-only prompt to a record that is only its images' chips (#603)", () => {
    expect(match("[Attached image]", "[Image #1]", 1)).toBe("equivalent");
    expect(match("[Attached 2 images]", "[Image #3] [Image #4]", 2)).toBe("equivalent");
    expect(match("[Attached image]", "[Image #1] explain", 1)).toBeNull();
    expect(match("[Attached image]", "[Image #1]", 0)).toBeNull();
  });

  it("applies no CLI-specific rule for an adapter without one", () => {
    expect(matchSubmittedText({ text: "hello" }, wrap("hello"), {})).toBeNull();
    expect(matchSubmittedText({ text: "hello\n" }, "hello", {})).toBe("equivalent");
  });
});

describe("findSubmittedRow", () => {
  const prompt = (clientMessageId: string, text: string): SubmittedPrompt => ({ clientMessageId, text, previousUserIds: new Set() });
  const find = (rows: Array<[string, string]>, wanted: SubmittedPrompt, linked: Record<string, string> = {}, others: SubmittedPrompt[] = []) =>
    findSubmittedRow(rows.map(([id, text]) => ({ id, text })), wanted, { adapter: claudeAdapter, linked, outstanding: [wanted, ...others] })?.id;

  it("prefers an exact row over an earlier equivalent one", () => {
    expect(find([["u1", wrap("go")], ["u2", "go"]], prompt("c1", "go"))).toBe("u2");
    expect(find([["u1", "other"], ["u2", wrap("go")]], prompt("c1", "go"))).toBe("u2");
  });

  it("stays with the row it is already linked to", () => {
    expect(find([["u1", wrap("go")], ["u2", "go"]], prompt("c1", "go"), { u1: "c1" })).toBe("u1");
    // A blank id names no prompt, so it cannot claim another blank prompt's row.
    expect(find([["u1", "something else"]], prompt("", "go"), { u1: "" })).toBeUndefined();
  });

  it("never takes an equivalent row from another prompt", () => {
    expect(find([["u1", wrap("go")]], prompt("c1", "go"), { u1: "c2" })).toBeUndefined();
    // The other prompt quotes the wrapper literally, so the row is exactly that prompt's.
    expect(find([["u1", wrap("go")]], prompt("c1", "go"), {}, [prompt("c2", wrap("go"))])).toBeUndefined();
  });

  it("never steals an exact-text row already linked to another prompt", () => {
    expect(find([["u1", "Reply with OK only."]], prompt("c2", "Reply with OK only."), { u1: "c1" })).toBeUndefined();
    expect(
      find(
        [["u1", "Reply with OK only."], ["u2", "Reply with OK only."]],
        prompt("c2", "Reply with OK only."),
        { u1: "c1" },
      ),
    ).toBe("u2");
  });

  it("correlates rapid identical prompts 1:1 in FIFO order without overwriting earlier links", () => {
    const snap = (rows: Array<[string, string]>): TranscriptSnapshot => ({
      items: rows.map(([id, text]) => ({ id, type: "user_message" as const, text })),
      timestamps: {},
      chainHead: null,
      chainIds: [],
      turnState: "idle",
      extendsPrevious: () => true,
    });
    const queue = [prompt("c1", "Reply with OK only."), prompt("c2", "Reply with OK only.")];

    // Both rows arrive in one batch -> matched 1:1 in submission order.
    const both = correlateSubmittedQueue(queue, snap([["u1", "Reply with OK only."], ["u2", "Reply with OK only."]]), {
      adapter: claudeAdapter,
      linked: {},
      otherOutstanding: [],
    });
    expect(both.matches).toEqual([
      { nativeId: "u1", clientMessageId: "c1" },
      { nativeId: "u2", clientMessageId: "c2" },
    ]);
    expect(both.remaining).toEqual([]);

    // Only the first row arrives on tick 1 -> c1 claims u1, c2 waits for u2.
    const firstTick = correlateSubmittedQueue(queue, snap([["u1", "Reply with OK only."]]), {
      adapter: claudeAdapter,
      linked: {},
      otherOutstanding: [],
    });
    expect(firstTick.matches).toEqual([{ nativeId: "u1", clientMessageId: "c1" }]);
    expect(firstTick.remaining.map((p) => p.clientMessageId)).toEqual(["c2"]);

    const secondTick = correlateSubmittedQueue(
      firstTick.remaining,
      snap([["u1", "Reply with OK only."], ["u2", "Reply with OK only."]]),
      { adapter: claudeAdapter, linked: { u1: "c1" }, otherOutstanding: [] },
    );
    expect(secondTick.matches).toEqual([{ nativeId: "u2", clientMessageId: "c2" }]);
    expect(secondTick.remaining).toEqual([]);
  });

  it("looks only at user rows recorded after the submission, with their uncut text", () => {
    const snapshot: TranscriptSnapshot = {
      items: [
        { id: "u1", type: "user_message", text: "before" },
        { id: "a1", type: "assistant_message", text: "reply" },
        { id: "u2", type: "user_message", text: "cut…" },
        { id: "u3", type: "user_message", text: "short" },
      ],
      timestamps: {}, uncutUserText: { u2: "cut here" }, chainHead: null, chainIds: [], turnState: "idle", extendsPrevious: () => true,
    };
    expect(userRowsSince(snapshot, { ...prompt("c1", "x"), previousUserIds: new Set(["u1"]) }))
      .toEqual([{ id: "u2", text: "cut here" }, { id: "u3", text: "short" }]);
  });
});
