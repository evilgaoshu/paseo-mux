/**
 * Issue #603: a Codex message with images must be one user row. `fixtures/codex/rollout-images-0.180.0.jsonl` holds the
 * message and turn lines, verbatim, of a rollout the real Codex CLI 0.180.0 wrote against a local fake model (images
 * pasted into its TUI on tmux, zero tokens).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import {
  correlateSubmittedQueue,
  imageOnlyLabel,
  matchSubmittedText,
  type SubmittedPrompt,
} from "../server/submitted-prompt.js";

const ROLLOUT = readFileSync(new URL("fixtures/codex/rollout-images-0.180.0.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n");

const snapshot = (lines: readonly string[]) => parseCodexSnapshot([...lines], { namespace: "codex:images" });
const userRows = (lines: readonly string[]) =>
  snapshot(lines).items.flatMap((item) => (item.type === "user_message" ? [{ id: item.id, text: item.text }] : []));

const part = (type: string, text: string) => ({ type, text });
const image = { type: "input_image", image_url: "data:image/png;base64,abc" };
const userLine = (...content: object[]) =>
  JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content } });
const textsOf = (...content: object[]) => userRows([userLine(...content)]).map((row) => row.text);

describe("Codex rows for messages with images (#603)", () => {
  it("shows one row per message, without the labels Codex adds around each image", () => {
    expect(userRows(ROLLOUT).map((row) => row.text)).toEqual([
      "[Image #1]",
      "[Image #1] describe this image",
      "[Image #1] [Image #2] compare these",
      "look at [Image #1] please",
      "[Image #1] first line\n\n  indented second line",
      "same text",
      "same text",
      '<image name=[Image #1] path="/x.png">\n</image>\nis this a tag?',
      "[Image #1] is only text",
      "[Image #1] </image>",
    ]);
  });

  it("keeps text that only resembles a label: no whole label pair around an image", () => {
    const open = '<image name=[Image #1] path="/x.png">';
    for (const tag of [open, "<image>", "</image>"]) expect(textsOf(part("input_text", tag))).toEqual([tag]);
    expect(textsOf(part("input_text", open), part("input_text", "</image>"))).toEqual([`${open}\n</image>`]);
    // An image without labels (one that is not a local file), next to text that looks like one of them.
    expect(textsOf(image, part("input_text", "</image>"))).toEqual(["</image>"]);
    expect(textsOf(part("input_text", "<image>"), image, part("input_text", "hi"))).toEqual(["<image>\nhi"]);
  });

  it("drops both label forms, with or without a path", () => {
    for (const open of ["<image>", "<image name=[Image #1]>"]) {
      expect(textsOf(part("input_text", open), image, part("input_text", "</image>"), part("input_text", "hi"))).toEqual(["hi"]);
      expect(textsOf(part("input_text", open), image, part("input_text", "</image>"))).toEqual(["[Image attached]"]);
    }
  });

  it("does not repeat the message for an event_msg mirror of it, before or after the response item", () => {
    const record = ROLLOUT.find((line) => line.includes("describe this image"))!;
    const mirror = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "[Image #1] describe this image" } });
    for (const lines of [[record, mirror], [mirror, record]]) {
      expect(userRows(lines).map((row) => row.text)).toEqual(["[Image #1] describe this image"]);
    }
  });
});

describe("linking Codex rows to the prompts Paseo sent (#603)", () => {
  const prompt = (clientMessageId: string, text: string, pastedImages = 0): SubmittedPrompt => ({
    clientMessageId,
    text,
    pastedImages,
    previousUserIds: new Set(),
  });
  const link = (queue: SubmittedPrompt[]) =>
    correlateSubmittedQueue(queue, { items: snapshot(ROLLOUT).items } as TranscriptSnapshot, {
      adapter: codexAdapter,
      linked: {},
      otherOutstanding: [],
    });

  it("links each message with images to its own row, in order", () => {
    const rows = userRows(ROLLOUT);
    const { matches, remaining } = link([
      prompt("only", imageOnlyLabel(1), 1),
      prompt("described", "describe this image", 1),
      prompt("two", "compare these", 2),
      prompt("lines", "first line\n\n  indented second line", 1),
      prompt("first", "same text"),
      prompt("second", "same text"),
      prompt("tag", "</image>", 1),
    ]);
    expect(remaining).toEqual([]);
    expect(matches).toEqual(
      (
        [
          [0, "only"],
          [1, "described"],
          [2, "two"],
          [4, "lines"],
          [5, "first"],
          [6, "second"],
          [9, "tag"],
        ] as const
      ).map(([row, clientMessageId]) => ({ nativeId: rows[row]!.id, clientMessageId })),
    );
  });

  it("does not link a row whose chips do not account for the images sent", () => {
    const match = (text: string, recorded: string, pastedImages: number) =>
      matchSubmittedText({ text, pastedImages }, recorded, codexAdapter);
    expect(match("describe", "[Image #1] describe", 0)).toBeNull();
    expect(match("describe", "[Image #1] describe", 2)).toBeNull();
    expect(match("describe", "[Image #1] [Image #2] describe", 1)).toBeNull();
    expect(match(imageOnlyLabel(1), "[Image #1] [Image #2]", 1)).toBeNull();
    expect(match(imageOnlyLabel(2), "[Image #1]", 2)).toBeNull();
    expect(match(imageOnlyLabel(1), "[Image #1] describe", 1)).toBeNull();
    // Typed text that reads like the image-only label is ordinary text.
    expect(match(imageOnlyLabel(1), "[Image #1]", 0)).toBeNull();
    expect(match("[Image #1] blurry", "blurry", 0)).toBeNull();
    expect(match(imageOnlyLabel(2), "[Image #1] [Image #2]", 2)).toBe("equivalent");
  });
});
