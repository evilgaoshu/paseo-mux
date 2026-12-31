// Rows of real codex-cli 0.177.4 rollouts of a `/goal` (fake model, 2026-12-31), trimmed to the fields Mux reads; the
// long continuation prompt is cut to its first line.
const message = (ordinal: number, id: string, kind: string, text: string) => ({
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
const event = (ordinal: number, payload: Record<string, unknown>) => ({ ordinal, type: "event_msg", payload });

export const GOAL_ROLLOUT = {
  set: message(2, "msg_01a2cc9c-6e10-7e23-8b4e-b754e07d07ef", "user.goal", '<codex_internal_context source="user_goal">\nUser set the goal: "PROBE-ONE make the fake widget"\nUser set goal status: "active".\n</codex_internal_context>'),
  updated: event(3, { type: "thread_goal_updated", goal: { objective: "PROBE-ONE make the fake widget", status: "active" } }),
  started: event(4, { type: "task_started", turn_id: "01a2cc9c-6e1b-7680-ad0d-cec68e6c1970" }),
  objective: {
    ordinal: 10,
    type: "response_item",
    payload: { type: "function_call_output", id: "fco_01a2cc9c-6e32-7021-84b3-a7f5c938225b", name: "goal_objective", namespace: "agent", output: "PROBE-ONE make the fake widget" },
  },
  next: message(12, "msg_01a2cc9c-6e35-7930-ad1d-21a092041299", "goal.internal_context", '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n</codex_internal_context>'),
  reply: { ordinal: 14, type: "response_item", payload: { type: "message", id: "msg_3", role: "assistant", content: [{ type: "output_text", text: "fake reply 3" }] } },
  complete: event(17, { type: "task_complete", turn_id: "01a2cc9c-6e1b-7680-ad0d-cec68e6c1970" }),
  cleared: message(22, "msg_01a2cc9e-c53d-7062-8dd2-2dffba7a3765", "user.goal", '<codex_internal_context source="user_goal">\nUser cleared the goal.\n</codex_internal_context>'),
  steered: message(14, "msg_01a2cca4-97ae-7601-8102-d4ad786813ec", "user.text", "STEERED message during goal turn"),
};
