// Rows of real codex-cli 0.177.4 rollouts of a `/goal` (fake model, 2026-12-31), trimmed to the fields Mux reads; the
// long continuation prompt is cut to its first line.
export const codexUserMessage = (timestamp: string, ordinal: number, id: string, kind: string, text: string) => ({
  timestamp,
  ordinal,
  type: "response_item",
  payload: {
    type: "message",
    id,
    role: "user",
    content: [{ type: "input_text", text }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] },
  },
});
const event = (timestamp: string, ordinal: number, payload: Record<string, unknown>) => ({ timestamp, ordinal, type: "event_msg", payload });

export const GOAL_ROLLOUT = {
  set: codexUserMessage("2026-12-31T14:58:53.584Z", 2, "msg_01a2cc9c-6e10-7e23-8b4e-b754e07d07ef", "user.goal", '<codex_internal_context source="user_goal">\nUser set the goal: "PROBE-ONE make the fake widget"\nUser set goal status: "active".\n</codex_internal_context>'),
  updated: event("2026-12-31T14:58:53.592Z", 3, { type: "thread_goal_updated", goal: { objective: "PROBE-ONE make the fake widget", status: "active" } }),
  started: event("2026-12-31T14:58:53.597Z", 4, { type: "task_started", turn_id: "01a2cc9c-6e1b-7680-ad0d-cec68e6c1970" }),
  objective: {
    timestamp: "2026-12-31T14:58:53.618Z",
    ordinal: 10,
    type: "response_item",
    payload: { type: "function_call_output", id: "fco_01a2cc9c-6e32-7021-84b3-a7f5c938225b", name: "goal_objective", namespace: "agent", output: "PROBE-ONE make the fake widget" },
  },
  next: codexUserMessage("2026-12-31T14:58:53.621Z", 12, "msg_01a2cc9c-6e35-7930-ad1d-21a092041299", "goal.internal_context", '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n</codex_internal_context>'),
  reply: { timestamp: "2026-12-31T14:58:59.642Z", ordinal: 14, type: "response_item", payload: { type: "message", id: "msg_3", role: "assistant", content: [{ type: "output_text", text: "fake reply 3" }] } },
  complete: event("2026-12-31T14:58:59.652Z", 17, { type: "task_complete", turn_id: "01a2cc9c-6e1b-7680-ad0d-cec68e6c1970" }),
  cleared: codexUserMessage("2026-12-31T15:01:26.979Z", 22, "msg_01a2cc9e-c53d-7062-8dd2-2dffba7a3765", "user.goal", '<codex_internal_context source="user_goal">\nUser cleared the goal.\n</codex_internal_context>'),
  steered: codexUserMessage("2026-12-31T15:07:48.526Z", 14, "msg_01a2cca4-97ae-7601-8102-d4ad786813ec", "user.text", "STEERED message during goal turn"),
};
