import type { AgentSessionRef } from "../backend/protocol.js";
import type { HarnessHostContext } from "./types.js";

/** How an adapter's native session refs behave: when they arrive, which ones name one session, what a missing one means. */

/**
 * When the backend populates `agent_session`:
 * - `"immediate"` (default): `agent_session` is expected at open; a missing ref freezes the chat.
 * - `"lazy"`: `agent_session` may initially be `null` (e.g. a hook that fires on the first prompt turn). The session
 *   stays active using the backend status evidence until the first non-null `agent_session` arrives on the bound terminal,
 *   adopts and persists it once, attaches the transcript reader, and freezes on any later session change.
 */
export type SessionRefTiming = "immediate" | "lazy";

/** Context passed to an adapter's open-time unresolvable-session-ref predictor. */
export interface UnresolvableSessionRefContext {
  readonly isRemote: boolean;
  readonly host?: HarnessHostContext;
  readonly signal?: AbortSignal;
}

/**
 * Result of predicting at chat open time whether a lazy-ref session can ever resolve its native session reference:
 * - `true` or `{ unresolvable: true, notice? }`: deterministically unresolvable (emit warning immediately on open).
 * - `false` or `"unknown"`: resolvable or uncertain (stay quiet on open; fall back to post-turn warning if still null).
 */
export type UnresolvableSessionRefPrediction =
  | boolean
  | "unknown"
  | {
      readonly unresolvable: true;
      readonly notice?: { readonly title: string; readonly description: string };
    };

/** The identity part of `HarnessAdapter`. */
export interface SessionRefIdentity {
  /**
   * Whether two differently written refs name the same native session (literal `kind` and `value` equality is checked
   * before this is asked). Must be symmetric, and true only when the refs cannot mean two sessions.
   */
  sameSessionRef?(a: AgentSessionRef, b: AgentSessionRef): boolean;
  /**
   * Set when a backend naming no session for this agent only means nothing could tell which one it is, so a chat whose
   * very process still runs is kept (read, not written to) instead of frozen. Leave unset where an empty ref can mean
   * the agent cleared its session.
   */
  readonly unreportedSessionRefIsUnknown?: boolean;
}
