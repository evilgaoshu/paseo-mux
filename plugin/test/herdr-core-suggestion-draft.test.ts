// herdr-core `terminal.read` has no styling, so a grey one-line suggestion looks like a draft. One `terminal.attach`
// observation may clear that refusal for a slash command, and may refuse an ordinary message, each only on positive proof
// (#140, #587). The paints below are synthetic, in the shape herdr-core 0.1.23 sends them, except the captures in
// `fixtures/herdr-core-paint/`; `herdr-core-smoke.integration.ts` checks the real thing.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { DisposeScope } from "../server/backend/dispose-scope.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { isProvenDraft } from "../server/harness/prompt-guard-observe.js";
import type { HarnessAdapter, InputTarget, PromptDeliveryContext } from "../server/harness/types.js";
import { LaunchError } from "../server/launch.js";
import { createHerdrCoreClient } from "../server/herdr-core/client.js";
import { renderHcPaint } from "../server/herdr-core/paint.js";
import { HerdrCoreRpc } from "../server/herdr-core/rpc.js";
import { encodeHcFrame, HC_FRAME_KIND, HC_OBSERVE_MAX_BYTES } from "../server/herdr-core/transport.js";
import { resetAgentInPane } from "../server/reset.js";
import { mockBackendRequest } from "./fake-backend.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";
import { owning } from "./support/origin-owner.js";

const SUGGESTION = "run the sample tests";
const RULE = "─".repeat(40);
const dim = (text: string) => `\x1b[0m\x1b[2m${text}\x1b[0m`;
/** Claude Code under herdr-core: its own cursor is an inverse cell on the first character. */
const cursorOnDim = (text: string) => `\x1b[0m\x1b[7m${text[0]}\x1b[0m\x1b[2m${text.slice(1)}\x1b[0m`;

type Harness = "claude" | "codex" | "agy";
const ADAPTERS: Record<Harness, HarnessAdapter> = { claude: claudeAdapter, codex: codexAdapter, agy: agyAdapter };
const GLYPH: Record<Harness, string> = { claude: "❯", codex: "›", agy: ">" };

const rows = (harness: Harness, content: string) => [
  "reply sample",
  "",
  RULE,
  `${GLYPH[harness]} ${content}`,
  RULE,
  "  ? for shortcuts",
];
const screen = (harness: Harness, content: string) => rows(harness, content).join("\n");

const PREAMBLE = "\x18\x1b[!p\x1b[?2026l\x1b[?1049l\x1b[H\x1b[2J\x1b[?2004h\x1b[3g\x1b[9G\x1bH\x1b[H";
const TRAILER = "\x1b[4;3H\x1b[0m\x1b[>4;2m\x1b[=5;1u\x1b(B\x1b]2;sample\x1b\\\x1b[?9001l\x1b]7501;state=done:app=x\x1b\\";
const paint = (lines: readonly string[]) => `${PREAMBLE}${lines.join("\r\n")}${TRAILER}`;

const HC: BackendCapabilities = REAL_HERDR_CORE_CAPS;

const OLD_MESSAGE = (text = SUGGESTION) =>
  `Terminal input already has a draft ("${text}"); clear or send it in the terminal before sending from Paseo.`;
const UNVERIFIED = /may be an unsent draft or .* grey suggestion.*type your command or message in the terminal/;

const WRITES = new Set(["agent.prompt", "pane.send_text", "pane.send_keys", "pane.guarded_send_keys"]);

/** A pane whose plain read shows `plain` and whose styled observation returns `styled` (`Error`: it throws). */
function pane(harness: Harness, plain: string, styled: string | null | Error) {
  const calls: string[] = [];
  let written: string | null = null;
  const agent = {
    terminal_id: "hc:t1",
    pane_id: "hc:t1",
    agent: harness,
    name: "demo",
    agent_status: "idle",
    interactive_ready: true,
    focused: true,
    workspace_id: "hc:ws:repo",
    tab_id: "hc:tab:repo:main",
    agent_session: { source: `herdr:${harness}`, agent: harness, kind: "id", value: "session-1" },
    revision: 1,
  };
  const request = mockBackendRequest(async (method, params) => {
    calls.push(method);
    if (method === "pane.read") {
      const text = written === null ? plain : screen(harness, written);
      return { type: "pane_read", read: { pane_id: "hc:t1", text } };
    }
    if (method === "pane.observe_styled") {
      if (styled instanceof Error) throw styled;
      return { type: "pane_styled_screen", screen: styled };
    }
    if (method === "pane.send_text") written = String(params?.text);
    if (method === "agent.get") return { type: "agent_info", agent };
    if (method === "agent.prompt") return { type: "agent_prompted", agent };
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: {
          pane_id: "hc:t1",
          foreground_process_group_id: 4242,
          foreground_processes: [{ pid: 4242, name: harness, argv: [harness] }],
        },
      };
    }
    if (method === "pane.guarded_send_keys") {
      written = "";
      return { type: "ok", mode: "best-effort" };
    }
    return { type: "ok" };
  });
  const writes = () => calls.filter((method) => WRITES.has(method));
  const observed = () => calls.filter((method) => method === "pane.observe_styled").length;
  return { request, calls, writes, observed };
}

const target: InputTarget & { paneId: string; instanceId: string; terminalId: string } = {
  pid: 4242,
  ref: { kind: "id", value: "session-1" },
  instanceId: "4242:start",
  paneId: "hc:t1",
  terminalId: "hc:t1",
  agentKind: "claude",
};
const context = (request: PromptDeliveryContext["request"], caps: BackendCapabilities = HC): PromptDeliveryContext => ({
  request,
  signal: new AbortController().signal,
  capabilities: () => caps,
  promptSettleMs: 0,
});
const check = (harness: Harness, backend: ReturnType<typeof pane>, caps?: BackendCapabilities) =>
  ADAPTERS[harness].checkPromptInput!(target, "/clear", context(backend.request, caps));

describe.each(["claude", "codex", "agy"] as const)("%s: a one-line draft read without styling", (harness) => {
  const plain = screen(harness, SUGGESTION);

  it("lets a proven dim suggestion through, for the pre-check and for the slash command itself", async () => {
    const backend = pane(harness, plain, screen(harness, dim(SUGGESTION)));
    expect(await check(harness, backend)).toBeNull();
    expect(backend.writes()).toEqual([]);
    const delivery = await ADAPTERS[harness].submitPrompt(target, "/clear", context(backend.request));
    expect(delivery).toEqual({ type: "accepted" });
    expect(backend.writes()).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
  });

  it("refuses a real draft with the draft message and zero writes", async () => {
    const backend = pane(harness, plain, screen(harness, SUGGESTION));
    const refusal = { type: "rejected", message: OLD_MESSAGE() };
    expect(await check(harness, backend)).toEqual(refusal);
    expect(await ADAPTERS[harness].submitPrompt(target, "/clear", context(backend.request))).toEqual(refusal);
    expect(backend.writes()).toEqual([]);
  });

  it.each([
    ["partly dim", screen(harness, `run the ${dim("sample tests")}`)],
    ["dim but different text", screen(harness, dim("run the other tests"))],
    ["dim text the plain read only starts with", screen(harness, dim(`${SUGGESTION} now`))],
    ["no input box", `${dim(SUGGESTION)}\n`],
    ["no complete screen (timeout or partial paint)", null],
    ["a failed request", new Error("boom")],
  ])("keeps refusing on %s, without claiming it is a draft", async (_name, styled) => {
    const backend = pane(harness, plain, styled);
    const rejection = await check(harness, backend);
    expect(rejection).toMatchObject({ type: "rejected", unverifiedDraft: true });
    expect(rejection!.message).toMatch(UNVERIFIED);
    const delivery = await ADAPTERS[harness].submitPrompt(target, "/clear", context(backend.request));
    expect(delivery).toMatchObject({ type: "rejected" });
    expect(backend.writes()).toEqual([]);
  });

  it("never asks for a styled screen for multi-line drafts, styled reads, or backends that cannot give one", async () => {
    const multi = pane(harness, screen(harness, "first line\n  second line"), null);
    expect((await check(harness, multi))?.message).toContain("already has a draft");
    const tmux = pane(harness, screen(harness, "draft text"), null);
    expect((await check(harness, tmux, { ...HC, ansiScreenRead: true, styledObservation: false }))?.message).toBeUndefined();
    const ansiDraft = pane(harness, screen(harness, "\x1b[39mdraft text\x1b[0m"), null);
    expect((await check(harness, ansiDraft, { ...HC, ansiScreenRead: true }))?.message).toBe(OLD_MESSAGE("draft text"));
    const unsupported = pane(harness, plain, screen(harness, dim(SUGGESTION)));
    expect((await check(harness, unsupported, { ...HC, styledObservation: false }))?.message).toMatch(UNVERIFIED);
    expect([multi, tmux, ansiDraft, unsupported].map((backend) => backend.observed())).toEqual([0, 0, 0, 0]);
  });
});

/** The styled screen of an agent that uses colour: the frame around its input box is coloured. */
const colorful = (harness: Harness, content: string) =>
  rows(harness, content)
    .map((row) => (row === RULE ? `\x1b[38;2;136;136;136m${row}\x1b[0m` : row))
    .join("\n");

describe.each(["claude", "codex", "agy"] as const)("%s: an ordinary message over one-line text (#587)", (harness) => {
  const MESSAGE = "hello there";
  const plain = screen(harness, SUGGESTION);
  const precheck = (backend: ReturnType<typeof pane>, extra: Partial<PromptDeliveryContext> = {}, caps?: BackendCapabilities) =>
    ADAPTERS[harness].checkPromptInput!(target, MESSAGE, { ...context(backend.request, caps), ...extra });
  const submit = (backend: ReturnType<typeof pane>, extra: Partial<PromptDeliveryContext> = {}, caps?: BackendCapabilities) =>
    ADAPTERS[harness].submitPrompt(target, MESSAGE, { ...context(backend.request, caps), ...extra });

  it.each([
    ["typed text", SUGGESTION],
    ["typed text with the cursor behind it", `${SUGGESTION}\x1b[7m \x1b[0m`],
    ["typed text with the cursor on its first letter", `\x1b[7mr\x1b[0m${SUGGESTION.slice(1)}`],
  ])("refuses over %s with one look and zero writes", async (_name, content) => {
    const refusal = { type: "rejected", message: OLD_MESSAGE() };
    const before = pane(harness, plain, colorful(harness, content));
    expect(await precheck(before)).toEqual(refusal);
    const sent = pane(harness, plain, colorful(harness, content));
    expect(await submit(sent)).toEqual(refusal);
    expect([before.observed(), sent.observed()]).toEqual([1, 1]);
    expect([...before.writes(), ...sent.writes()]).toEqual([]);
  });

  it.each([
    ["a dim suggestion", colorful(harness, dim(SUGGESTION))],
    ["a suggestion under a drawn cursor", colorful(harness, cursorOnDim(SUGGESTION))],
    ["text in a colour that is not grey", colorful(harness, `\x1b[38;2;101;123;131m${SUGGESTION}\x1b[0m`)],
    ["partly dim text", colorful(harness, `run the ${dim("sample tests")}`)],
    ["highlighted text", colorful(harness, `\x1b[7m${SUGGESTION}\x1b[0m`)],
    ["partly highlighted text, more than a cursor", colorful(harness, `\x1b[7mrun\x1b[0m the sample tests`)],
    ["undimmed text of an agent that uses no colour", screen(harness, SUGGESTION)],
    ["the same with a dim footer", screen(harness, SUGGESTION).replace("? for shortcuts", dim("? for shortcuts"))],
    ["other text than the plain read showed", colorful(harness, "run the other tests")],
    ["no input box", `${SUGGESTION}\n`],
    ["no complete screen (timeout or partial paint)", null],
    ["a failed request", new Error("boom")],
  ])("goes out over %s, as before", async (_name, styled) => {
    const backend = pane(harness, plain, styled);
    expect(await precheck(backend)).toBeNull();
    expect(backend.writes()).toEqual([]);
    expect(await submit(backend)).toEqual({ type: "accepted" });
    expect(backend.writes()).toEqual(["agent.prompt"]);
  });

  it("does not look when steering, without the capability, or when the plain read already decides", async () => {
    const typed = colorful(harness, SUGGESTION);
    const steer = pane(harness, plain, typed);
    expect(await precheck(steer, { delivery: "steer" })).toBeNull();
    expect(await submit(steer, { delivery: "steer" })).toEqual({ type: "accepted" });
    const unable = pane(harness, plain, typed);
    expect(await submit(unable, {}, { ...HC, styledObservation: false })).toEqual({ type: "accepted" });
    const empty = pane(harness, screen(harness, ""), typed);
    expect(await submit(empty)).toEqual({ type: "accepted" });
    const multi = pane(harness, screen(harness, "first line\n  second line"), typed);
    expect((await submit(multi)).type).toBe("rejected");
    // tmux and Rex: the read itself carries the styling.
    const ansi = pane(harness, typed, typed);
    expect(await submit(ansi, {}, { ...HC, ansiScreenRead: true })).toEqual({ type: "rejected", message: OLD_MESSAGE() });
    expect([steer, unable, empty, multi, ansi].map((backend) => backend.observed())).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("a one-letter text under the drawn cursor", () => {
  it("is no proof of a draft: a suggestion would look the same", async () => {
    const backend = pane("claude", screen("claude", "y"), colorful("claude", "\x1b[7my\x1b[0m"));
    expect(await claudeAdapter.submitPrompt(target, "hello", context(backend.request))).toEqual({ type: "accepted" });
    const typed = pane("claude", screen("claude", "y"), colorful("claude", "y\x1b[7m \x1b[0m"));
    expect((await claudeAdapter.submitPrompt(target, "hello", context(typed.request))).type).toBe("rejected");
  });
});

interface PaintCase {
  agent: Harness;
  cliVersion: string;
  theme: string;
  env: string;
  text: string;
  typed: boolean;
  screen: string;
}
const CAPTURES = ["claude", "codex", "codex-0.180.0", "agy"].flatMap(
  (file) =>
    (JSON.parse(readFileSync(new URL(`./fixtures/herdr-core-paint/${file}.json`, import.meta.url), "utf8")) as { cases: PaintCase[] })
      .cases,
);

describe("real input boxes as herdr-core paints them (#587)", () => {
  const named = (typed: boolean) =>
    CAPTURES.filter((c) => c.typed === typed).map((c) => [`${c.agent} ${c.cliVersion}, ${c.theme}, ${c.env}`, c] as const);
  const send = (c: PaintCase) => {
    const backend = pane(c.agent, stripAnsi(c.screen), c.screen);
    return ADAPTERS[c.agent].submitPrompt(target, "hello", context(backend.request));
  };

  it("cover a placeholder and a draft of every agent, with and without colour", () => {
    for (const agent of ["claude", "codex", "agy"]) {
      const kinds = CAPTURES.filter((c) => c.agent === agent).map((c) => `${c.typed} ${c.env === "NO_COLOR=1"}`);
      expect(new Set(kinds).size).toBe(4);
    }
  });

  it.each(named(false))("never take the agent's own text for a draft: %s", async (_name, c) => {
    expect(stripAnsi(c.screen)).toContain(c.text);
    expect(isProvenDraft(c.screen, c.text, c.agent)).toBe(false);
    expect(await send(c)).toEqual({ type: "accepted" });
  });

  it.each(named(true))("recognise typed text, unless the agent uses no colour: %s", async (_name, c) => {
    const proven = c.env !== "NO_COLOR=1";
    expect(isProvenDraft(c.screen, c.text, c.agent)).toBe(proven);
    expect(await send(c)).toEqual(proven ? { type: "rejected", message: OLD_MESSAGE(c.text) } : { type: "accepted" });
  });
});

describe("Codex 0.180.0 paints typed text in an explicit colour (#587)", () => {
  const painted = CAPTURES.filter((c) => c.agent === "codex" && c.cliVersion === "0.180.0");
  const named = (typed: boolean) => painted.filter((c) => c.typed === typed).map((c) => [`${c.theme}, ${c.env}`, c] as const);
  const look = (c: PaintCase) => pane("codex", stripAnsi(c.screen), c.screen);

  it.each(named(true))("never pastes a slash command onto the draft: %s", async (_name, c) => {
    const backend = look(c);
    expect((await check("codex", backend))?.type).toBe("rejected");
    expect((await codexAdapter.submitPrompt(target, "/clear", context(backend.request))).type).toBe("rejected");
    expect(backend.writes()).toEqual([]);
  });

  it.each(named(true).filter(([, c]) => c.env !== "NO_COLOR=1"))("refuses a message with nothing written: %s", async (_name, c) => {
    const backend = look(c);
    const refusal = { type: "rejected", message: OLD_MESSAGE(c.text) };
    expect(await codexAdapter.checkPromptInput!(target, "hello", context(backend.request))).toEqual(refusal);
    expect(await codexAdapter.submitPrompt(target, "hello", context(backend.request))).toEqual(refusal);
    expect(backend.writes()).toEqual([]);
  });

  it.each(named(false))("still lets a slash command onto its placeholder: %s", async (_name, c) => {
    expect(await check("codex", look(c))).toBeNull();
  });

  it("needs no coloured footer once the composer painted its own colour", () => {
    const composer = (content: string) => `\x1b[38;2;255;255;255m› ${content}\x1b[0m\n\n  ? for shortcuts`;
    expect(isProvenDraft(composer(SUGGESTION), SUGGESTION, "codex")).toBe(true);
    expect(isProvenDraft(composer(`\x1b[2m${SUGGESTION}`), SUGGESTION, "codex")).toBe(false);
  });

  // tmux and Rex: the read itself carries the styling. A grey of the terminal's own must not read as a placeholder.
  const styledRead = (
    JSON.parse(readFileSync(new URL("./fixtures/styled-read/codex.json", import.meta.url), "utf8")) as {
      cases: (PaintCase & { backend: string })[];
    }
  ).cases.map((c) => [`${c.backend}, ${c.typed ? "draft" : "placeholder"}`, c] as const);
  const STYLED: BackendCapabilities = { ...HC, ansiScreenRead: true, styledObservation: false };

  it.each(styledRead)("decides on a grey composer read with styling: %s", async (_name, c) => {
    const backend = pane("codex", c.screen, null);
    const delivery = await codexAdapter.submitPrompt(target, "hello", context(backend.request, STYLED));
    expect(delivery.type).toBe(c.typed ? "rejected" : "accepted");
    expect(backend.writes()).toEqual(c.typed ? [] : ["pane.send_text", "pane.guarded_send_keys"]);
  });
});

describe("the agent's own drawn cursor", () => {
  const plain = screen("claude", SUGGESTION);

  it("counts an inverse first cell followed by dim text as Claude Code's cursor over a suggestion", async () => {
    expect(await check("claude", pane("claude", plain, screen("claude", cursorOnDim(SUGGESTION))))).toBeNull();
    // Only measured for Claude Code; the others still need every character dim.
    const codex = pane("codex", screen("codex", SUGGESTION), screen("codex", cursorOnDim(SUGGESTION)));
    expect(await check("codex", codex)).toMatchObject({ unverifiedDraft: true });
  });

  it.each([
    ["a typed draft with the cursor at its start", `\x1b[0m\x1b[7mr\x1b[0m${SUGGESTION.slice(1)}`, SUGGESTION],
    ["a one-character draft under the cursor", "\x1b[0m\x1b[7ms\x1b[0m", "s"],
    ["a draft with the cursor in the middle", `run \x1b[0m\x1b[7mt\x1b[0m\x1b[2mhe sample tests\x1b[0m`, SUGGESTION],
    ["non-dim text after dim text", `\x1b[0m\x1b[7mr\x1b[0m\x1b[2mun the\x1b[0m sample tests`, SUGGESTION],
  ])("still refuses %s", async (_name, content, text) => {
    const backend = pane("claude", screen("claude", text), screen("claude", content));
    expect((await check("claude", backend))?.type).toBe("rejected");
    expect(backend.writes()).toEqual([]);
  });
});

describe("the drawn cursor on a styled read (tmux, Rex)", () => {
  // The pre-send read itself carries the styling here, so no second observation is involved (#581).
  const STYLED: BackendCapabilities = { ...HC, ansiScreenRead: true, styledObservation: false };
  const styledPane = (content: string, harness: Harness = "claude") => pane(harness, screen(harness, content), null);
  const precheck = (backend: ReturnType<typeof pane>, harness: Harness = "claude") =>
    ADAPTERS[harness].checkPromptInput!(target, "hello", context(backend.request, STYLED));
  const submit = (backend: ReturnType<typeof pane>, harness: Harness = "claude") =>
    ADAPTERS[harness].submitPrompt(target, "hello", context(backend.request, STYLED));

  const SUGGESTIONS = [
    ["a reply suggestion", cursorOnDim(SUGGESTION)],
    ["the startup placeholder", cursorOnDim('Try "fix lint"')],
    ["a suggestion behind one combined SGR", `\x1b[7mr\x1b[0;2m${SUGGESTION.slice(1)}\x1b[0m`],
  ];

  it.each(SUGGESTIONS)("the pre-check takes %s under the cursor for an empty box", async (_name, content) => {
    const backend = styledPane(content);
    expect(await precheck(backend)).toBeNull();
    expect(backend.writes()).toEqual([]);
  });

  it.each(SUGGESTIONS)("a message goes out over %s under the cursor", async (_name, content) => {
    const backend = styledPane(content);
    expect(await submit(backend)).toEqual({ type: "accepted" });
    expect(backend.writes()).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
  });

  it.each([
    ["a typed draft with the cursor at its start", `\x1b[7mr\x1b[0m${SUGGESTION.slice(1)}`],
    ["a draft with the cursor in the middle", "run \x1b[7mt\x1b[0m\x1b[2mhe sample tests\x1b[0m"],
    ["a one-character draft under the cursor", "\x1b[7ms\x1b[0m"],
    ["non-dim text after dim text", "\x1b[7mr\x1b[0m\x1b[2mun the\x1b[0m sample tests"],
    ["a multi-line draft", "\x1b[7mf\x1b[0mirst line\n  second line"],
    ["typed lines under a dim first line", `${cursorOnDim(SUGGESTION)}\n  second line`],
  ])("still refuses %s, in the pre-check and in the send, with zero writes", async (_name, content) => {
    const backend = styledPane(content);
    const refusal = { type: "rejected", message: expect.stringContaining("already has a draft") };
    expect(await precheck(backend)).toEqual(refusal);
    expect(await submit(backend)).toEqual(refusal);
    expect(backend.writes()).toEqual([]);
  });

  it("leaves the agents that draw no cursor of their own as they were", async () => {
    const backend = styledPane(cursorOnDim(SUGGESTION), "codex");
    expect((await precheck(backend, "codex"))?.type).toBe("rejected");
    expect((await submit(backend, "codex")).type).toBe("rejected");
    expect(backend.writes()).toEqual([]);
  });
});

describe("the /clear reset before a new chat's first message", () => {
  async function reset(styled: string | null) {
    const backend = pane("claude", screen("claude", SUGGESTION), styled);
    let session = "claude-old";
    let clock = 0;
    const agent = () => ({
      terminal_id: "hc:t1",
      pane_id: "hc:t1",
      name: "paseo-claude",
      agent: "claude",
      agent_status: "idle",
      interactive_ready: true,
      focused: true,
      workspace_id: "hc:ws:repo",
      tab_id: "hc:tab:repo:main",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: session },
      cwd: "/repo",
      revision: 1,
    });
    const request = mockBackendRequest(async (method, params) => {
      if (method === "pane.list") {
        const listed = { ...agent(), foreground_cwd: "/repo" };
        return { type: "pane_list", panes: [listed] };
      }
      if (method === "agent.list") return { type: "agent_list", agents: [agent()] };
      if (method === "agent.get") return { type: "agent_info", agent: agent() };
      if (method === "pane.process_identity") {
        const identity = { supported: true, remote: false, host: null, pid: 4242, instanceId: "4242@start", tty: null };
        return { type: "pane_process_identity", ...identity };
      }
      if (method === "pane.guarded_send_keys") session = "claude-new";
      return backend.request(method, params as never);
    });
    const result = resetAgentInPane(
      {
        request,
        capabilities: () => HC,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        checkDirectory: async () => {},
        readProcessInstanceId: async () => "4242@start",
      },
      { ...claudeAdapter, inspectInput: async () => ({ pid: 4242, instanceId: "inst-4242" }) },
      { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      { terminalId: "hc:t1", paneId: "hc:t1", owner: owning("claude-old") },
      new AbortController().signal,
    );
    return { result, writes: backend.writes };
  }

  it("goes ahead over a suggestion", async () => {
    const { result, writes } = await reset(screen("claude", cursorOnDim(SUGGESTION)));
    expect((await result)?.sessionRef).toMatchObject({ value: "claude-new" });
    expect(writes()).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
  });

  it("keeps the workspace and tab ids out of the maybe-suggestion refusal, not out of a real draft's", async () => {
    const unknown = await reset(null);
    const error = await unknown.result.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as Error).message).toMatch(/typing replaces it\)\. \(attach with: herdr-core attach t1\)$/);
    expect((error as Error).message).not.toContain("hc:ws:");
    const real = await reset(screen("claude", SUGGESTION));
    await expect(real.result).rejects.toThrow(/already has a draft .* \(workspace hc:ws:repo, tab .*attach with/);
    expect([...unknown.writes(), ...real.writes()]).toEqual([]);
  });
});

describe("renderHcPaint", () => {
  const lines = rows("claude", cursorOnDim(SUGGESTION));

  it("returns the rows with their styling", () => {
    const rendered = renderHcPaint(paint(lines))!;
    expect(rendered).toContain("\x1b[7mr");
    expect(stripAnsi(rendered)).toBe(stripAnsi(lines.join("\n")));
  });

  it("returns the alternate screen when it is the one shown, not the primary screen behind it", () => {
    const behind = rows("claude", dim("stale suggestion"));
    const alt = `${PREAMBLE}${behind.join("\r\n")}\x1b[4;3H\x1b[0m\x1b[?1049h\x1b[!p\x1b[3g\x1b[9G\x1bH\x1b[H`;
    const rendered = stripAnsi(renderHcPaint(`${alt}${lines.join("\r\n")}${TRAILER}`)!);
    expect(rendered).toContain(SUGGESTION);
    expect(rendered).not.toContain("stale suggestion");
  });

  it("drops underline colour, which would otherwise read as dim", () => {
    expect(renderHcPaint(paint(["\x1b[0m\x1b[58;2;1;2;3mtext\x1b[0m"]))).toBe("\x1b[0mtext\x1b[0m");
  });

  it.each([
    ["a paint without its end", paint(lines).slice(0, -60)],
    ["live output after the paint", `${paint(lines)}\x1b7\x1b[1;1Htick\x1b8`],
    ["live output inside it", `${paint(lines).replace(/\x1b\[\?9001l[\s\S]*$/, "")}more\x1b[?9001l`],
    ["cursor addressing between rows", paint(["one\x1b[5;1Htwo"])],
    ["an unknown control byte", paint(["one\x07two"])],
    ["an unknown escape", paint(["one\x1bPtwo"])],
  ])("reads %s as unknown", (_name, bytes) => {
    expect(renderHcPaint(bytes)).toBeNull();
  });
});

describe("herdr-core observation channel", () => {
  interface Fake {
    socketPath: string;
    frames: Array<{ channel: number; kind: number; payload: Buffer }>;
    attaches: Array<Record<string, unknown>>;
    /** Resolves once every connection the client opened has closed. */
    allClosed: () => Promise<void>;
  }
  const servers: Array<{ server: Server; dir: string; sockets: Set<Socket> }> = [];
  afterEach(async () => {
    for (const { server, dir, sockets } of servers.splice(0)) {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });

  type Attach = (send: (kind: number, payload: string, channel?: number) => void, socket: Socket) => void;

  async function fakeCore(onAttach: Attach): Promise<Fake> {
    const dir = await mkdtemp(join(tmpdir(), "hc-observe-"));
    const socketPath = join(dir, "s.sock");
    const sockets = new Set<Socket>();
    const closed: Array<Promise<unknown>> = [];
    const fake: Fake = { socketPath, frames: [], attaches: [], allClosed: async () => void (await Promise.all(closed)) };
    const server = createServer((socket) => {
      sockets.add(socket);
      closed.push(new Promise((resolve) => socket.once("close", resolve)));
      socket.on("error", () => {});
      let rx: Buffer = Buffer.alloc(0);
      let framed = false;
      const send = (kind: number, payload: string, channel = 5) =>
        void socket.write(encodeHcFrame(channel, kind, Buffer.from(payload, "utf8")));
      socket.on("data", (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk]);
        while (!framed) {
          const nl = rx.indexOf(10);
          if (nl === -1) return;
          const request = JSON.parse(rx.subarray(0, nl).toString("utf8"));
          rx = rx.subarray(nl + 1);
          framed = request.params?.framed === true;
          const result = request.method === "terminal.get" ? { cols: 100, rows: 30 } : { framed };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
        }
        while (rx.length >= 9 && rx.length >= 9 + rx.readUInt32LE(5)) {
          const length = rx.readUInt32LE(5);
          const frame = { channel: rx.readUInt32LE(0), kind: rx.readUInt8(4), payload: Buffer.from(rx.subarray(9, 9 + length)) };
          rx = rx.subarray(9 + length);
          fake.frames.push(frame);
          if (frame.channel !== 0) continue;
          fake.attaches.push(JSON.parse(frame.payload.toString("utf8")).params);
          onAttach(send, socket);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    servers.push({ server, dir, sockets });
    return fake;
  }

  /** Accept the attach on channel 5, then send the given frames. */
  const answer = (send: Parameters<Attach>[0], ...frames: Array<[number, string]>) => {
    send(HC_FRAME_KIND.DATA, JSON.stringify({ jsonrpc: "2.0", id: 2, result: { channel: 5 } }), 0);
    for (const [kind, payload] of frames) send(kind, payload);
  };
  const full = paint(rows("claude", dim(SUGGESTION)));
  const observe = (fake: Fake, signal?: AbortSignal) =>
    new HerdrCoreRpc({ socketPath: fake.socketPath, maxBufferBytes: 1024 * 1024, scope: new DisposeScope() }).observeFirstPaint(
      "box/t7",
      { cols: 100, rows: 30 },
      250,
      signal,
    );
  /** Nothing but the attach request and the channel close may ever be sent: no input, resize, focus or credit. */
  const expectWatchOnly = (fake: Fake) => {
    for (const frame of fake.frames) {
      if (frame.channel !== 0) expect(frame.kind).toBe(HC_FRAME_KIND.CLOSE);
    }
  };

  it("attaches as an observer at the current size, joins a split paint and closes the channel", async () => {
    const fake = await fakeCore((send) =>
      answer(send, [HC_FRAME_KIND.DATA, full.slice(0, 50)], [HC_FRAME_KIND.DATA, full.slice(50)]),
    );
    expect(await observe(fake)).toBe(full);
    expect(fake.attaches).toEqual([{ terminal: "box/t7", cols: 100, rows: 30, history: 0, resumed: true, observe: true }]);
    await fake.allClosed();
    expectWatchOnly(fake);
  });

  // A working agent's spinner redraw right behind the paint, as captured from Claude Code on herdr-core 0.1.23.
  const redraw = "\x1b[?2026h\x1b[H\r\x1b[12B\x1b[38;2;215;119;87m✢\x1b[39m\x1b[?2026l";

  it.each<[string, string[]]>([
    ["the same frame", [`${full}${redraw}`]],
    ["the frame that completes it", [full.slice(0, -40), `${full.slice(-40)}${redraw}`]],
  ])("cuts off live output that arrives in %s", async (_name, chunks) => {
    const fake = await fakeCore((send) =>
      answer(send, ...chunks.map((chunk): [number, string] => [HC_FRAME_KIND.DATA, chunk])),
    );
    const observed = await observe(fake);
    expect(observed).toBe(full);
    expect(stripAnsi(renderHcPaint(observed!)!)).toContain(SUGGESTION);
  });

  it.each<[string, Attach]>([
    ["an attach error", (send) => send(0, JSON.stringify({ id: 2, error: { message: "gone", data: { kind: "finished" } } }), 0)],
    ["no reply at all", () => {}],
    ["a partial paint (timeout)", (send) => answer(send, [HC_FRAME_KIND.DATA, full.slice(0, 80)])],
    ["a paint larger than the window", (send) => answer(send, [HC_FRAME_KIND.DATA, "x".repeat(HC_OBSERVE_MAX_BYTES)])],
    ["the stream closing", (send) => answer(send, [HC_FRAME_KIND.CLOSE, ""])],
    ["a resize during the paint", (send) => answer(send, [HC_FRAME_KIND.RESIZE, ""], [HC_FRAME_KIND.DATA, full])],
    ["garbage instead of a reply", (send) => send(0, "not json", 0)],
    ["a dropped connection", (_send, socket) => socket.destroy()],
  ])("returns null and closes the connection on %s", async (_name, onAttach) => {
    const fake = await fakeCore(onAttach);
    expect(await observe(fake)).toBeNull();
    await fake.allClosed();
    expectWatchOnly(fake);
  });

  it("returns null and closes the connection when aborted", async () => {
    const abort = new AbortController();
    const fake = await fakeCore(() => abort.abort());
    expect(await observe(fake, abort.signal)).toBeNull();
    await fake.allClosed();
  });

  it("serves pane.observe_styled for a remote pane by its machine/terminal address", async () => {
    const fake = await fakeCore((send) => answer(send, [HC_FRAME_KIND.DATA, full]));
    const client = createHerdrCoreClient({ socketPath: fake.socketPath });
    try {
      const result = await client.request("pane.observe_styled", { pane_id: "hc:box/t7" });
      expect(stripAnsi(result.screen!)).toContain(SUGGESTION);
      expect(fake.attaches[0]).toMatchObject({ terminal: "box/t7", cols: 100, rows: 30, observe: true });
      expect(client.capabilities("hc:box/t7")).toMatchObject({ styledObservation: true, ansiScreenRead: false });
    } finally {
      client.dispose();
    }
  });
});
