import { lstat } from "node:fs/promises";
import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import { ancestorConfinedToRoots, confinedRegularSessionPath } from "../../activity.js";
import { openJsonlTranscript } from "../jsonl-tail.js";
import { stripLeadingImageChips } from "../kit/image-chips.js";
import { createProcessMatcher } from "../kit/process-match.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { posixSingleQuote } from "../../backend/shell-quote.js";
import { processInstanceId } from "../process-identity.js";
import { createTuiApprovalSupport } from "../tui-approvals.js";
import { createTuiPromptSupport } from "../tui-prompt.js";
import { createBlockedScreenClassifier } from "../tui-approval-dialog.js";
import { readCodexLatestQuota } from "./quota.js";
import { codexCatalogCacheKey, codexLaunchArgs, readCodexCatalog } from "./models.js";
import { CODEX_PERMISSION_MODES } from "./modes.js";
import { confirmCodexNewConversation } from "./reset-picker.js";
import type { HarnessAdapter, TranscriptLocator, TranscriptReader } from "../types.js";
import { foldCodexTranscriptLines } from "./activity.js";
import { classifyCodexSlashInput, listCodexCommands, rewriteCodexSkillPrompt } from "./commands.js";
import { createCodexConfigureSupport } from "./configure.js";
import { createCodexModeSwitchSupport } from "./mode-switch.js";
import { codexPanelNeedsStyledRead, hasCodexPanelMarker } from "./panel-markers.js";
import {
  codexSessionCreatedAtMs,
  codexSessionRoots,
  findCodexRolloutFile,
  isSafeCodexSessionId,
  normalizeCodexPath,
  readCodexPidSessionId,
  resolveCodexSessionFile,
  type CodexPathContext,
} from "./paths.js";
import { codexPastSessions } from "./past-sessions.js";
import { createCodexIncrementalParser } from "./transcript.js";
import { CODEX_UNRESOLVED_SESSION_TITLE, predictCodexUnresolvableSessionRef } from "./session-prediction.js";

export interface CodexTranscriptLocator extends TranscriptLocator {
  sessionId?: string;
  pathContext?: CodexPathContext;
}

const NODE_NAMES = new Set(["node", "nodejs"]);
const CODEX_BINARY = /^codex(?:\.exe|-[a-z0-9_.-]+)?$/i;
const CODEX_JS_ENTRY = /(?:^|\/)(?:codex|@openai\/codex\/bin\/codex\.js)$/;
const NON_TUI_SUBCOMMANDS = new Set(["app-server", "exec", "e", "exec-server", "mcp", "mcp-server", "review"]);

/**
 * Codex CLI runs either as a native standalone binary (`codex`) or via Node (`node .../codex.js`).
 * Exclude non-TUI subcommands (`app-server`, `exec`, `mcp-server`) while allowing `codex resume <id>`.
 */
export const isCodexProcess: (info: PaneProcessInfo) => boolean = createProcessMatcher({
  basenameStyle: "slash-or-backslash",
  binaryNames: CODEX_BINARY,
  directNameMatch: "argv0-or-fallback-name",
  excludedSubcommands: NON_TUI_SUBCOMMANDS,
  interpreter: {
    names: NODE_NAMES,
    scriptPattern: CODEX_JS_ENTRY,
  },
});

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
    const roots = codexSessionRoots(ctx);
    const confined = await confinedRegularSessionPath(normalized, roots);
    if (confined) {
      return { path: confined, nativeSessionKey: normalized, pathContext: ctx };
    }
    const isMissing = await lstat(normalized).then(
      () => false,
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );
    if (isMissing && (await ancestorConfinedToRoots(normalized, roots))) {
      return { path: normalized, nativeSessionKey: normalized, pathContext: ctx };
    }
    return null;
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
  const incremental = createCodexIncrementalParser({
    namespace,
    expectedSessionId: locator.sessionId,
  });

  if (locator.path) {
    return openJsonlTranscript({
      path: locator.path,
      incremental,
      pollMs: options.pollMs,
    });
  }

  const sessionId = locator.sessionId ?? locator.nativeSessionKey;
  return openJsonlTranscript({
    resolvePath: (signal) => findCodexRolloutFile(sessionId, locator.pathContext, signal),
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

const codexPromptSupport = createTuiPromptSupport({
  harness: "codex",
  label: "Codex",
  nativeKind: "codex",
  detectPanelMarker: hasCodexPanelMarker,
  panelNeedsStyledRead: codexPanelNeedsStyledRead,
  pasteText: true,
});

/**
 * Codex splits a pasted path like a POSIX shell (`normalize_pasted_path`) and attaches it only when that gives one word,
 * so a path with a space must be quoted to become an `[Image #N]` chip. Any other path is pasted as it is.
 */
export function codexPastedImageText(imagePath: string): string {
  return imagePath.includes(" ") ? posixSingleQuote(imagePath) : imagePath;
}

export const codexAdapter: CodexAdapter = {
  id: "codex",
  label: "Codex",
  settingKey: "enableCodex",
  icon: "assets/codex-mux.svg",
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  installation: { installUrl: "https://github.com/openai/codex#installing-and-running-codex-cli" },
  nativeKinds: ["codex"],
  readPidSessionId: (pid, ctx) => readCodexPidSessionId(pid, ctx),
  pidSessionStrategy: "fg-first",
  muxIntegration: "codex",
  sessionRefTiming: "lazy",
  unresolvedSessionNotice: {
    title: CODEX_UNRESOLVED_SESSION_TITLE,
    description:
      "Codex is running against its shared background daemon without reporting a session ID to this terminal, so Paseo cannot locate its transcript file. Launch Codex via Mux (+ New) or restart it with `codex --no-daemon` to show replies here.",
  },
  predictUnresolvableSessionRef: predictCodexUnresolvableSessionRef,
  turnEvidence: "transcript",
  // The rollout is append-only and every head carries its ordinal or line number.
  durableChainHead: true,
  launch: {
    kind: "codex",
    args: codexLaunchArgs,
  },
  permissionModes: CODEX_PERMISSION_MODES,
  readCatalog: (ctx) => readCodexCatalog({ host: ctx?.host }),
  getCatalogCacheKey: (options) => codexCatalogCacheKey(options),
  inProcessResetCommand: "/new",
  lazySessionReset: { commands: ["/clear"], createdAtMs: codexSessionCreatedAtMs },
  confirmInProcessReset: confirmCodexNewConversation,
  cliVersion: { command: "codex", args: ["--version"], verifiedBaseline: "0.172.0" },
  resumeArgs,
  pastSessions: codexPastSessions,
  listCommands: listCodexCommands,
  classifySlashInput: classifyCodexSlashInput,
  rewritePrompt: rewriteCodexSkillPrompt,
  readQuota: ({ snapshot, host }) => snapshot?.quota ?? readCodexLatestQuota(host),
  quotaEmptyHint: "Run a turn (ChatGPT plan)",
  sessionRoots: (ctx) => codexSessionRoots(ctx),
  resolveSessionFile: (ref, ctx) => resolveCodexSessionFile(ref, ctx),
  foldTranscriptLines: foldCodexTranscriptLines,
  nativeSessionKey: (ref) => (ref.kind === "path" ? normalizeCodexPath(ref.value) ?? ref.value : ref.value),
  resolveTranscript: (ref, ctx) => resolveCodexTranscript(ref, ctx),
  openTranscript: (locator: CodexTranscriptLocator) => openCodexTranscript(locator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  ...codexPromptSupport,
  ...createCodexConfigureSupport(codexPromptSupport.submitPrompt),
  ...createCodexModeSwitchSupport(codexPromptSupport.submitPrompt),
  interruptKeys: ["esc"],
  promptWhileWorking: "reject",
  supportsSteer: true,
  // Esc pauses a Codex goal, so a Stop needs no notice.
  goal: { clearCommand: "/goal clear", staysActiveAfterStop: false },
  imagePasteMode: "bracketed-each",
  pastedImageText: codexPastedImageText,
  unwrapRecordedPrompt: (recorded, { pastedImages }) => stripLeadingImageChips(recorded.trim(), pastedImages),
  classifyBlockedScreen: createBlockedScreenClassifier(),
  ...createTuiApprovalSupport({ label: "Codex", harness: "codex", allowNonOnceOptionTargets: true }),
  isOccupant: isCodexProcess,
  blockedHint: "Codex needs approval in the terminal — run: <attach command>",
};
