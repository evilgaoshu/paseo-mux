import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { submit } from "./codex-submit.js";

/** Codex 0.178+: the model picker a bare `/goal` typed in the terminal opens in place of the input box. */
const screen = (scenario: string) => readFile(new URL(`./fixtures/tui/codex/${scenario}.screen.txt`, import.meta.url), "utf8");

describe("Codex's Persistent mode model picker (real 0.180.0 captures)", () => {
  it.each(["slash-goal-model-picker-80x24", "slash-goal-model-picker-bg-80x24"])(
    "writes nothing over %s, idle or mid-turn, however the screen is read",
    async (scenario) => {
      const picker = await screen(scenario);
      expect(codexAdapter.detectTerminalPanelMarker!(picker)).toBe(true);
      for (const reads of ["ansi", "observed", "blind"] as const) {
        for (const delivery of ["auto", "steer"] as const) {
          const { result, writes } = await submit("hello from paseo", () => picker, reads, delivery);
          expect(result, `${reads} ${delivery}`).toMatchObject({ type: "rejected" });
          expect(writes, `${reads} ${delivery}`).toEqual([]);
        }
      }
    },
  );
});
