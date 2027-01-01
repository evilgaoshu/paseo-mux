// Local stand-in for the Anthropic Messages API (`127.0.0.1` only), so tests can run the real Claude Code CLI without
// a login, tokens or network access. The last user text decides the answer:
// - `bash: <command>`  one Bash tool call; after its result, `tool done: <result>` (or `tool refused: …`)
// - `bg: <command>`    the same with `run_in_background`, so the turn ends while the command still runs
// - `monitor: <command>` one Monitor call; the turn ends while the monitor goes on
// - `agent: <prompt>`  one Agent call with `run_in_background`; the sub-agent gets its own answer to `<prompt>`
// - `ask: <json>`     one AskUserQuestion call with these `questions`; after its result, the same `tool done: …`
// - `hold: <name>`     streams `partial <name>` and then nothing, until the client disconnects
// - `fail: <text>`     HTTP 400, which Claude Code does not retry
// - anything else      `reply: <text>`
// Claude Code's check of a `/goal` condition (its Stop hook) is answered as met, or as not met when the condition
// starts with `unmet: `; the turn Claude then starts to go on is held as `goal <rest of the condition>`.
// Claude Code's own "prompt suggestion" request (a grey hint in its input box) is answered with `PROMPT_SUGGESTION`.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

interface ContentBlock {
  type?: string;
  text?: string;
  is_error?: boolean;
  content?: string | ContentBlock[];
}

interface ApiMessage {
  role: string;
  content: string | ContentBlock[];
}

export interface FakeAnthropicApi {
  readonly baseUrl: string;
  /** Texts the user typed, in order, as sent by the CLI in its latest main-conversation request. */
  userTexts(): string[];
  /** How many times the CLI has asked whether a `/goal` condition is met. */
  goalChecks(): number;
  /** Names of `hold:` turns whose request the CLI has since aborted. */
  readonly abortedHolds: ReadonlySet<string>;
  readonly startedHolds: ReadonlySet<string>;
  /** Let a `hold:` turn end normally. */
  releaseHold(name: string): void;
  /** Model the CLI asked for in its latest main-conversation request. */
  lastModel(): string | undefined;
  close(): Promise<void>;
}

const blocksOf = (content: string | ContentBlock[] | undefined): ContentBlock[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);

/** Claude Code wraps long bracketed pastes in `<pasted_content id="…">\n…\n</pasted_content id="…">`. */
const PASTE_WRAPPER_RE = /^<pasted_content id="([^"<>\s]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/;
const unwrapPasted = (text: string): string => PASTE_WRAPPER_RE.exec(text)?.[2] ?? text;

/** Claude Code adds its own `<system-reminder>` and interrupt blocks next to what the user typed. */
const isTyped = (text: string): boolean => text !== "" && !text.startsWith("<") && !text.startsWith("[Request interrupted");

const typedTexts = (message: ApiMessage): string[] =>
  message.role === "user"
    ? blocksOf(message.content).flatMap((b) => {
        if (b.type !== "text") return [];
        const text = unwrapPasted((b.text ?? "").trim());
        return isTyped(text) ? [text] : [];
      })
    : [];

/**
 * No real model answers at once. When one does, herdr-core can miss the whole turn and then spends about 5 s waiting for
 * it to start before `terminal.send` returns.
 */
const ANSWER_DELAY_MS = 500;

export const PROMPT_SUGGESTION = "run the sample tests";
const isSuggestionRequest = (messages: ApiMessage[]): boolean =>
  JSON.stringify(messages.at(-1)?.content ?? "").includes("SUGGESTION MODE");

const isGoalCheck = (body: unknown): boolean => JSON.stringify(body).includes("evaluating a stop-condition hook");

type Answer = { text: string; hold?: string } | { tool: string; input: Record<string, unknown> };
const bash = (command: string, extra: Record<string, unknown> = {}): Answer =>
  ({ tool: "Bash", input: { command, description: "test command", ...extra } });

function answerFor(messages: ApiMessage[]): Answer {
  const last = messages.findLast((m) => m.role === "user");
  const result = blocksOf(last?.content).find((b) => b.type === "tool_result");
  const typed = last ? typedTexts(last).at(-1) : undefined;
  if (result && !typed) {
    const output = blocksOf(result.content).map((b) => b.text ?? "").join("").trim();
    return { text: `${result.is_error ? "tool refused" : "tool done"}: ${output.slice(0, 200)}` };
  }
  // The turn Claude starts by itself to work on an `unmet: ` goal keeps running until it is stopped.
  const unmet = typed ? null : /Stop hook feedback:\\n\[unmet: ([^\]]*)\]/.exec(JSON.stringify(last?.content ?? ""));
  if (unmet) return { text: "still working", hold: `goal ${unmet[1]}` };
  const text = typed ?? "";
  if (text.startsWith("bash: ")) return bash(text.slice("bash: ".length));
  if (text.startsWith("bg: ")) return bash(text.slice("bg: ".length), { run_in_background: true });
  if (text.startsWith("monitor: ")) {
    return { tool: "Monitor", input: { command: text.slice("monitor: ".length), description: "test monitor", timeout_ms: 300_000 } };
  }
  if (text.startsWith("agent: ")) {
    const prompt = text.slice("agent: ".length);
    return { tool: "Agent", input: { description: "test agent", prompt, subagent_type: "general-purpose", run_in_background: true } };
  }
  if (text.startsWith("ask: ")) return { tool: "AskUserQuestion", input: { questions: JSON.parse(text.slice("ask: ".length)) } };
  if (text.startsWith("hold: ")) return { text: `partial ${text.slice("hold: ".length)}`, hold: text.slice("hold: ".length) };
  return { text: `reply: ${text}` };
}

export async function startFakeAnthropicApi(): Promise<FakeAnthropicApi> {
  let conversation: ApiMessage[] = [];
  let lastModel: string | undefined;
  let counter = 0;
  let goalChecks = 0;
  const startedHolds = new Set<string>();
  const abortedHolds = new Set<string>();
  const openHolds = new Map<string, () => void>();
  const agentPrompts = new Set<string>();

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "POST" && path === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
        return;
      }
      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(404, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"not_found_error","message":"fake"}}');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model: string;
        messages: ApiMessage[];
        tools?: unknown[];
        system?: unknown;
        stream?: boolean;
      };
      const goalCheck = isGoalCheck(body.system);
      // Side requests (titles, summaries) carry no tools and are not part of the conversation.
      const suggestion = isSuggestionRequest(body.messages);
      const main = !suggestion && !goalCheck && (body.tools?.length ?? 0) > 0;
      const firstUser = body.messages.find((m) => m.role === "user");
      const subagent = firstUser !== undefined && typedTexts(firstUser).some((text) => agentPrompts.has(text));
      if (main && !subagent) {
        conversation = body.messages;
        lastModel = body.model;
      }
      if (goalCheck) goalChecks++;
      const unmet = goalCheck && JSON.stringify(body.messages.at(-1)).includes("Condition: unmet: ");
      const answer: Answer = goalCheck
        ? { text: JSON.stringify(unmet ? { ok: false, reason: "not yet" } : { ok: true, reason: "done" }) }
        : suggestion ? { text: PROMPT_SUGGESTION } : main ? answerFor(body.messages) : { text: "ok" };
      if ("tool" in answer && answer.tool === "Agent") agentPrompts.add(String(answer.input.prompt));
      if (main && "text" in answer && answer.text.startsWith("reply: fail: ")) {
        res.writeHead(400, { "content-type": "application/json" })
          .end('{"type":"error","error":{"type":"invalid_request_error","message":"fake bad request"}}');
        return;
      }
      const id = `${++counter}`;
      setTimeout(() => sendAnswer(res, id, body.model, body.stream === true, answer), ANSWER_DELAY_MS);
    });
  });

  function sendAnswer(res: ServerResponse, id: string, model: string, stream: boolean, answer: Answer): void {
    const isTool = "tool" in answer;
    const usage = { input_tokens: 10, output_tokens: 5 };
    const message = { id: `msg_${id}`, type: "message", role: "assistant", model, stop_sequence: null, usage };
    const toolUse = { type: "tool_use", id: `toolu_${id}`, name: isTool ? answer.tool : "" };
    const toolInput = isTool ? answer.input : null;
    const stopReason = isTool ? "tool_use" : "end_turn";
    if (!stream) {
      const content = isTool
        ? [{ ...toolUse, input: toolInput }]
        : [{ type: "text", text: answer.text }];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content, stop_reason: stopReason }));
      return;
    }
    const send = (event: { type: string; [key: string]: unknown }) =>
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    send({ type: "message_start", message: { ...message, content: [], stop_reason: null } });
    send({ type: "content_block_start", index: 0, content_block: isTool ? { ...toolUse, input: {} } : { type: "text", text: "" } });
    send({
      type: "content_block_delta",
      index: 0,
      delta: isTool
        ? { type: "input_json_delta", partial_json: JSON.stringify(toolInput) }
        : { type: "text_delta", text: answer.text },
    });
    if (!isTool && answer.hold !== undefined) {
      const name = answer.hold;
      const aborted = () => abortedHolds.add(name);
      startedHolds.add(name);
      res.on("close", aborted);
      openHolds.set(name, () => {
        res.off("close", aborted);
        finish();
      });
      return;
    }
    finish();
    function finish(): void {
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage });
      send({ type: "message_stop" });
      res.end();
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    userTexts: () => conversation.flatMap(typedTexts),
    startedHolds,
    goalChecks: () => goalChecks,
    releaseHold: (name) => {
      openHolds.get(name)?.();
      openHolds.delete(name);
    },
    lastModel: () => lastModel,
    abortedHolds,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
