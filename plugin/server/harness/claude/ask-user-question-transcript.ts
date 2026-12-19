import { lstat, readFile } from "node:fs/promises";
import { remoteHostOf } from "../../../shared/remote.js";
import { confinedRegularSessionPath } from "../../activity.js";
import type { AgentSessionRef } from "../../backend/protocol.js";
import { LruCache } from "../../lru.js";
import type { HarnessHostContext } from "../types.js";
import type { ParsedClaudeQuestionDialog } from "./ask-user-question-parse.js";
import { claudeSessionRoots, resolveClaudeSessionFile } from "./paths.js";
import { parseClaudeTranscript, record, string } from "./transcript.js";

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
/** Strip all whitespace for comparison only so mid-word CJK/long-token wraps match without altering displayed text. */
const norm = (value: string): string => value.replace(/\s+/g, "").toLowerCase();

export interface TranscriptAskOption { readonly label: string; readonly description?: string; }
export interface TranscriptAskQuestion { readonly question: string; readonly header?: string; readonly options: readonly TranscriptAskOption[]; readonly multiSelect: boolean; }
export interface PendingTranscriptAskUserQuestion { readonly toolUseId: string; readonly questions: readonly TranscriptAskQuestion[]; }
export type TranscriptAskReadResult =
  | { readonly status: "found"; readonly pending: PendingTranscriptAskUserQuestion }
  | { readonly status: "none" | "ambiguous" | "remote" | "unavailable" };

const transcriptCache = new LruCache<string, { mtimeMs: number; size: number; result: TranscriptAskReadResult }>(32);

export function clearClaudeQuestionTranscriptCache(): void { transcriptCache.clear(); }

function parseQuestionsInput(rawInput: unknown): TranscriptAskQuestion[] | null {
  const input = record(rawInput);
  if (!input || !Array.isArray(input.questions) || input.questions.length === 0) return null;
  const out: TranscriptAskQuestion[] = [];
  for (const item of input.questions) {
    const q = record(item);
    const question = string(q?.question)?.trim();
    if (!question || !Array.isArray(q?.options) || q.options.length < 2) return null;
    const options: TranscriptAskOption[] = [];
    for (const rawOpt of q.options) {
      const opt = record(rawOpt);
      const label = string(opt?.label)?.trim();
      if (!label) return null;
      const description = string(opt?.description)?.trim();
      options.push({ label, ...(description ? { description } : {}) });
    }
    const header = string(q.header)?.trim();
    out.push({ question, ...(header ? { header } : {}), options, multiSelect: q.multiSelect === true });
  }
  return out;
}

/** Extract the unique unanswered `AskUserQuestion` tool call on the active transcript branch. */
export function extractPendingAskUserQuestion(rawJsonl: string): TranscriptAskReadResult {
  const { branch } = parseClaudeTranscript(rawJsonl.split(/\r?\n/));
  const pending = new Map<string, PendingTranscriptAskUserQuestion | null>();
  let malformedCounter = 0;
  for (const entry of branch) {
    const content = record(entry.raw.message)?.content;
    if (entry.type === "user" && typeof content === "string") {
      if (content.trim().length > 0) pending.clear();
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (entry.type === "assistant") {
      for (const block of content) {
        const part = record(block);
        if (part?.type !== "tool_use" || part.name !== "AskUserQuestion") continue;
        const id = string(part.id)?.trim();
        const questions = parseQuestionsInput(part.input);
        pending.set(id || `__malformed_${++malformedCounter}`, id && questions ? { toolUseId: id, questions } : null);
      }
    } else if (entry.type === "user") {
      for (const block of content) {
        const part = record(block);
        if (part?.type === "tool_result") { const tid = string(part.tool_use_id)?.trim(); if (tid) pending.delete(tid); }
        else if (part?.type === "text" && (string(part.text)?.trim().length ?? 0) > 0) pending.clear();
      }
    }
  }
  if (pending.size === 0) return { status: "none" };
  if (pending.size > 1) return { status: "ambiguous" };
  const only = pending.values().next().value;
  return only ? { status: "found", pending: only } : { status: "unavailable" };
}

/** Local-only, root-confined, stat-cached reader for the unique unanswered `AskUserQuestion`. */
export async function readPendingClaudeTranscriptQuestion(params: {
  paneId: string; ref: AgentSessionRef; cwd?: string; host?: HarnessHostContext; signal?: AbortSignal;
}): Promise<TranscriptAskReadResult> {
  if (remoteHostOf(params.paneId) !== null) return { status: "remote" };
  const pathCtx = { cwd: params.cwd ?? "", home: params.host?.home, env: params.host?.env, signal: params.signal };
  const resolved = await resolveClaudeSessionFile(params.ref, pathCtx).catch(() => null);
  const confined = resolved ? await confinedRegularSessionPath(resolved, claudeSessionRoots(pathCtx)) : null;
  if (!confined) return { status: "unavailable" };
  const stat = await lstat(confined).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) return { status: "unavailable" };
  const cached = transcriptCache.get(confined);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result;
  const raw = await readFile(confined, "utf8").catch(() => null);
  if (raw === null) return { status: "unavailable" };
  const result = extractPendingAskUserQuestion(raw);
  transcriptCache.set(confined, { mtimeMs: stat.mtimeMs, size: stat.size, result });
  return result;
}

/** Strictly match a visible single-question screen against the unique pending transcript `AskUserQuestion`. */
export function matchScreenWithTranscriptQuestion(
  screen: ParsedClaudeQuestionDialog,
  pending: PendingTranscriptAskUserQuestion,
): { readonly matched: true; readonly question: TranscriptAskQuestion } | { readonly matched: false; readonly reason: string } {
  if (pending.questions.length !== 1) return { matched: false, reason: "multi_question_transcript" };
  if (screen.truncated) return { matched: false, reason: "screen_truncated" };
  const q = pending.questions[0]!;
  if (q.multiSelect || screen.multiSelect || screen.multiQuestion || screen.isSubmitTab) return { matched: false, reason: "unsupported_shape" };
  if (q.header && norm(screen.header) !== norm(q.header)) return { matched: false, reason: "header_mismatch" };
  if (norm(screen.question) !== norm(q.question)) return { matched: false, reason: "question_mismatch" };
  const seenLabels = new Set(q.options.map((o) => norm(o.label)));
  if (seenLabels.size !== q.options.length) return { matched: false, reason: "duplicate_option_labels" };
  const visibleReal = screen.options.filter((opt) => !opt.synthetic);
  if (visibleReal.length !== q.options.length) return { matched: false, reason: "option_count_mismatch" };
  for (let i = 0; i < q.options.length; i++) {
    const expected = norm(q.options[i]!.label);
    const vis = visibleReal[i]!;
    let ok = norm(vis.label) === expected;
    if (!ok) {
      let acc = vis.label;
      for (const cont of vis.continuationLines) { acc = `${acc} ${cont}`; if (norm(acc) === expected) { ok = true; break; } }
    }
    if (!ok) return { matched: false, reason: "option_label_mismatch" };
  }
  return { matched: true, question: q };
}
