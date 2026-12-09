import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import { confinedRegularSessionPath } from "../../activity.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { openJsonlTranscript } from "../jsonl-tail.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { createTuiApprovalSupport } from "../tui-approvals.js";
import { readCodexLatestQuota } from "./quota.js";
import type { HarnessAdapter, PromptDelivery, TranscriptLocator, TranscriptReader } from "../types.js";
import { foldCodexTranscriptLines } from "./activity.js";
import { listCodexCommands } from "./commands.js";
import {
  codexSessionRoots,
  findCodexRolloutFile,
  isSafeCodexSessionId,
  normalizeCodexPath,
  resolveCodexSessionFile,
  type CodexPathContext,
} from "./paths.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "./transcript.js";

export interface CodexTranscriptLocator extends TranscriptLocator {
  sessionId?: string;
  pathContext?: CodexPathContext;
}

const NODE_NAMES = new Set(["node", "nodejs"]);
const CODEX_BINARY = /^codex(?:\.exe|-[a-z0-9_.-]+)?$/i;
const CODEX_JS_ENTRY = /(?:^|\/)(?:codex|@openai\/codex\/bin\/codex\.js)$/;
const NON_TUI_SUBCOMMANDS = new Set(["app-server", "exec", "e", "exec-server", "mcp", "mcp-server", "review"]);

const baseName = (value: string) => value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);

/**
 * Codex CLI runs either as a native standalone binary (`codex`) or via Node (`node .../codex.js`).
 * Exclude non-TUI subcommands (`app-server`, `exec`, `mcp-server`) while allowing `codex resume <id>`.
 */
export function isCodexProcess(info: PaneProcessInfo): boolean {
  const leader = info.foreground_process_group_id;
  if (!leader) return false;
  return info.foreground_processes.some((process) => {
    if (process.pid !== leader) return false;
    const argv0 = baseName(process.argv0 || process.argv?.[0] || "");
    const procName = baseName(process.name);
    const args = process.argv?.slice(1) ?? [];

    if (CODEX_BINARY.test(argv0) || (CODEX_BINARY.test(procName) && !argv0)) {
      const firstSubcmd = args.find((arg) => !arg.startsWith("-"));
      return !firstSubcmd || !NON_TUI_SUBCOMMANDS.has(firstSubcmd);
    }

    if (!NODE_NAMES.has(argv0 || procName)) return false;
    const scriptIndex = args.findIndex((arg) => !arg.startsWith("-"));
    if (scriptIndex < 0) return false;
    const script = args[scriptIndex]!;
    if (!CODEX_JS_ENTRY.test(script)) return false;
    const subcmd = args.slice(scriptIndex + 1).find((arg) => !arg.startsWith("-"));
    return !subcmd || !NON_TUI_SUBCOMMANDS.has(subcmd);
  });
}

function resumeArgs(ref: AgentSessionRef): string[] {
  if (ref.kind !== "id" || !isSafeCodexSessionId(ref.value)) {
    throw new Error("Codex's saved session reference can't be resumed safely; nothing was changed.");
  }
  return ["resume", ref.value];
}

export async function resolveCodexTranscript(
  ref: AgentSessionRef | null,
  ctx: CodexPathContext = {},
): Promise<CodexTranscriptLocator | null> {
  if (!ref) return null;
  if (ref.kind === "path") {
    const normalized = normalizeCodexPath(ref.value);
    if (!normalized) return null;
    const confined = await confinedRegularSessionPath(normalized, codexSessionRoots(ctx));
    if (!confined) return null;
    return { path: confined, nativeSessionKey: normalized, pathContext: ctx };
  }
  if (!isSafeCodexSessionId(ref.value)) return null;
  const existing = await findCodexRolloutFile(ref.value, ctx, ctx.signal);
  // Return a locator even if the rollout file has not been written yet (Codex writes rollouts on turn 1).
  return {
    path: existing ?? "",
    nativeSessionKey: ref.value,
    sessionId: ref.value,
    pathContext: ctx,
  };
}

export function openCodexTranscript(
  locator: CodexTranscriptLocator,
  options: { pollMs?: number } = {},
): TranscriptReader {
  const namespace = `codex:${locator.nativeSessionKey}`;
  const parseSnapshot = (lines: readonly string[], ctx: { updatedAt?: string }) =>
    parseCodexSnapshot(lines, {
      namespace,
      updatedAt: ctx.updatedAt,
      expectedSessionId: locator.sessionId,
    });
  const incremental = createCodexIncrementalParser({
    namespace,
    expectedSessionId: locator.sessionId,
  });

  if (locator.path) {
    return openJsonlTranscript({
      path: locator.path,
      parseSnapshot,
      incremental,
      pollMs: options.pollMs,
    });
  }

  const sessionId = locator.sessionId ?? locator.nativeSessionKey;
  return openJsonlTranscript({
    resolvePath: (signal) => findCodexRolloutFile(sessionId, locator.pathContext, signal),
    parseSnapshot,
    incremental,
    pollMs: options.pollMs,
  });
}

type CodexAdapter = HarnessAdapter & {
  resolveTranscript(
    ref: AgentSessionRef | null,
    ctx: CodexPathContext & { cwd: string },
  ): Promise<CodexTranscriptLocator | null>;
};

export const codexAdapter: CodexAdapter = {
  id: "codex",
  label: "Codex",
  settingKey: "enableCodex",
  nativeKinds: ["codex"],
  muxIntegration: "codex",
  binding: "native-ref",
  sessionRefTiming: "lazy",
  turnEvidence: "transcript",
  launch: {
    kind: "codex",
    args: () => [],
  },
  cliVersion: { command: "codex", args: ["--version"] },
  resumeArgs,
  listCommands: listCodexCommands,
  readQuota: ({ snapshot, host }) => snapshot?.quota ?? readCodexLatestQuota(host),
  sessionRoots: (ctx) => codexSessionRoots(ctx),
  resolveSessionFile: (ref, ctx) => resolveCodexSessionFile(ref, ctx),
  foldTranscriptLines: foldCodexTranscriptLines,
  nativeSessionKey: (ref) => (ref.kind === "path" ? normalizeCodexPath(ref.value) ?? ref.value : ref.value),
  resolveTranscript: (ref, ctx) => resolveCodexTranscript(ref, ctx),
  openTranscript: (locator: CodexTranscriptLocator) => openCodexTranscript(locator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  submitPrompt: async (target, text, { signal, request, delivery }): Promise<PromptDelivery> => {
    const expectation = {
      terminalId: target.terminalId,
      sessionRef: target.ref,
      accepts: (kind: string | null | undefined) => kind === "codex",
    };
    try {
      return classifyPromptDelivery(
        await request(
          "agent.prompt",
          { target: target.paneId, text, ...(delivery === "steer" ? { allowWorking: true } : {}) },
          { signal },
        ),
        undefined,
        expectation,
      );
    } catch (error) {
      return classifyPromptDelivery(undefined, error, expectation);
    }
  },
  interruptKeys: ["esc"],
  promptWhileWorking: "reject",
  supportsSteer: true,
  imagePasteMode: "bracketed-each",
  ...createTuiApprovalSupport({ label: "Codex", harness: "codex" }),
  isOccupant: isCodexProcess,
  blockedHint: "Codex needs approval in the terminal — run: <attach command>",
};
