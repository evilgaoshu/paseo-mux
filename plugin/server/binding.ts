import { z } from "zod";
import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import type { HarnessAdapter } from "./harness/types.js";
import type { AgentInfo, AgentSessionRef } from "./backend/protocol.js";
import { DecisionRowSchema, type DecisionRowData } from "../shared/decision.js";
import { ENDED_TERMINAL_ID_PREFIX } from "../shared/persisted-names.js";

export const PERSISTENCE_VERSION = 1;
export const MAX_SUBMITTED_MESSAGES = 256;
export const MAX_DECISIONS = 64;

/** A decided approval or question, kept so its timeline row survives a plugin reload (P3.6). */
export interface StoredDecision { id: string; data: DecisionRowData; }

/**
 * Native session binding captured at open and carried in persistence. The
 * `sessionRef` is the full wire shape (source/agent are deterministic from the
 * adapter id and are reconstructed on parse); persistence serialises only
 * `{ kind, value }` per the P1 persistence contract.
 */
export interface Binding {
  harness: string;
  terminalId: string;
  agentName: string | null;
  sessionRef: AgentSessionRef | null;
  cwd: string;
  submittedMessages: Record<string, string>;
  occupant?: { pid: number; tty: string | null; instanceId: string };
  /** Optional, newest last, at most {@link MAX_DECISIONS}. */
  decisions?: StoredDecision[];
  /** Set once an imported session emits its synthetic title row (or for non-import create/bind sessions), so unvalidated resumes do not invent a new title row. */
  importTitled?: true;
  /** Exact synthetic import title row emitted on first import, re-emitted identically on later `replay` opens so Paseo's provider history stays consistent. */
  importTitle?: { id: string; text: string };
}

/** The `{kind, value}` session identity from a wire agent (strips `source`/`agent`). */
export function sessionRefOf(agent: AgentInfo): AgentSessionRef | null {
  return agent.agent_session ? { kind: agent.agent_session.kind, value: agent.agent_session.value } : null;
}

export function bindingOf(agent: AgentInfo, adapter: HarnessAdapter): Binding {
  return {
    harness: adapter.id,
    terminalId: agent.terminal_id,
    agentName: agent.name ?? null,
    sessionRef: sessionRefOf(agent),
    cwd: agent.cwd ?? agent.foreground_cwd ?? "",
    submittedMessages: {},
  };
}

/**
 * The binding of a saved session no pane runs, as the Import list offers it. It has no process on record, and its
 * terminal id is one no pane has: opening it either waits to resume the session or finds it in a pane by its ref.
 */
export function endedBinding(harness: string, session: { id: string; ref: AgentSessionRef }, cwd: string): Binding {
  return {
    harness,
    terminalId: `${ENDED_TERMINAL_ID_PREFIX}${harness}:${session.id}`,
    agentName: null,
    sessionRef: { kind: session.ref.kind, value: session.ref.value },
    cwd,
    submittedMessages: {},
  };
}

export const isEndedTerminalId = (terminalId: string): boolean => terminalId.startsWith(ENDED_TERMINAL_ID_PREFIX);

/** Keep only the most recent N entries by insertion order. */
export function capSubmittedMessages(submitted: Record<string, string>): Record<string, string> {
  const keys = Object.keys(submitted);
  if (keys.length <= MAX_SUBMITTED_MESSAGES) return { ...submitted };
  const out: Record<string, string> = {};
  for (const key of keys.slice(keys.length - MAX_SUBMITTED_MESSAGES)) out[key] = submitted[key];
  return out;
}

/**
 * Record a native user-message -> Paseo clientMessageId mapping on `binding`, keeping at most
 * {@link MAX_SUBMITTED_MESSAGES} newest entries in memory (matching persisted cap order).
 * Returns `true` when the binding changed.
 */
export function recordSubmittedMessage(binding: Binding, nativeId: string, clientMessageId: string): boolean {
  if (binding.submittedMessages[nativeId] === clientMessageId) return false;
  if (Object.hasOwn(binding.submittedMessages, nativeId)) delete binding.submittedMessages[nativeId];
  binding.submittedMessages[nativeId] = clientMessageId;
  if (Object.keys(binding.submittedMessages).length > MAX_SUBMITTED_MESSAGES) {
    binding.submittedMessages = capSubmittedMessages(binding.submittedMessages);
  }
  return true;
}

export function persistenceOf(binding: Binding): ProviderPersistence {
  return {
    version: PERSISTENCE_VERSION,
    data: {
      harness: binding.harness,
      terminalId: binding.terminalId,
      agentName: binding.agentName,
      sessionRef: binding.sessionRef ? { kind: binding.sessionRef.kind, value: binding.sessionRef.value } : null,
      cwd: binding.cwd,
      submittedMessages: capSubmittedMessages(binding.submittedMessages),
      ...(binding.occupant ? { occupant: binding.occupant } : {}),
      ...(binding.decisions?.length ? { decisions: binding.decisions.slice(-MAX_DECISIONS) as unknown as ProviderPersistence["data"] } : {}),
      ...(binding.importTitled ? { importTitled: true } : {}),
      ...(binding.importTitle ? { importTitle: binding.importTitle } : {}),
    },
  };
}

export function parseBinding(persistence: ProviderPersistence, adapter: HarnessAdapter): Binding {
  if (persistence.version !== PERSISTENCE_VERSION) throw new Error("Invalid Mux session persistence version");
  const parsed = z.object({
    harness: z.string(),
    terminalId: z.string().min(1),
    agentName: z.string().nullable(),
    cwd: z.string(),
    sessionRef: z.object({ kind: z.enum(["path", "id"]), value: z.string().min(1) }).nullable(),
    submittedMessages: z.record(z.string(), z.string()).default({}),
    // A pre-0.4 shell binding kept `shell: true` here; it is stripped, and the shell occupant then fails `isOccupant` (read-only).
    occupant: z.object({ pid: z.number().int().positive(), tty: z.string().nullable(), instanceId: z.string().min(1) }).optional(),
    // Rows are cosmetic: a malformed entry is dropped rather than failing the whole binding.
    decisions: z.array(z.unknown()).optional(),
    importTitled: z.literal(true).optional(),
    importTitle: z.object({ id: z.string().min(1), text: z.string().min(1) }).optional(),
  }).parse(persistence.data);
  if (parsed.harness !== adapter.id) throw new Error("Mux session belongs to another harness");
  return {
    harness: parsed.harness,
    terminalId: parsed.terminalId,
    agentName: parsed.agentName,
    sessionRef: parsed.sessionRef ? { kind: parsed.sessionRef.kind, value: parsed.sessionRef.value } : null,
    cwd: parsed.cwd,
    submittedMessages: capSubmittedMessages(parsed.submittedMessages),
    ...(parsed.occupant ? { occupant: parsed.occupant } : {}),
    ...(parsed.decisions ? { decisions: storedDecisionsOf(parsed.decisions) } : {}),
    ...(parsed.importTitled ? { importTitled: true } : {}),
    ...(parsed.importTitle ? { importTitle: parsed.importTitle } : {}),
  };
}

const StoredDecisionSchema = z.object({ id: z.string().min(1), data: DecisionRowSchema });
function storedDecisionsOf(raw: unknown[]): StoredDecision[] {
  const out: StoredDecision[] = [];
  for (const entry of raw) {
    const parsed = StoredDecisionSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out.slice(-MAX_DECISIONS);
}

export function sameRef(a: { kind: string; value: string } | null, b: { kind: string; value: string } | null): boolean {
  return a?.kind === b?.kind && a?.value === b?.value;
}

/** Whether two refs name the same native session: written alike, or alike by the adapter's own rule. */
export function sameSession(
  adapter: Pick<HarnessAdapter, "sameSessionRef"> | null | undefined,
  a: AgentSessionRef | null,
  b: AgentSessionRef | null,
): boolean {
  return sameRef(a, b) || (a !== null && b !== null && adapter?.sameSessionRef?.(a, b) === true);
}

/** {@link sameSession} for code that holds refs but no adapter: any adapter's own rule counts. */
export function sessionMatcher(
  adapters: readonly Pick<HarnessAdapter, "sameSessionRef">[],
): (a: AgentSessionRef | null, b: AgentSessionRef | null) => boolean {
  return (a, b) => sameRef(a, b) || adapters.some((adapter) => sameSession(adapter, a, b));
}

/** `known`, when it is a path and `reported` only names the same session another way; otherwise `reported`. */
export function richerRef(
  adapter: Pick<HarnessAdapter, "sameSessionRef">,
  known: AgentSessionRef,
  reported: AgentSessionRef,
): AgentSessionRef {
  return known.kind === "path" && sameSession(adapter, known, reported) ? known : reported;
}
