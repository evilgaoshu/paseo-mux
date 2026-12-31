import { PaneReadResultSchema } from "../../backend/protocol.js";
import type { BackendRequestFn } from "../../backend/pane-backend.js";
import { hasPiPanelMarker } from "./panel-markers.js";
import { detectPiScreenDraft } from "./screen-draft.js";

async function readPiVisibleScreenText(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) return null;
  try {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    const parsed = PaneReadResultSchema.safeParse(
      await request("pane.read", { pane_id: paneId, source: "visible", lines: 25, strip_ansi: true }, { signal: readSignal }),
    );
    if (!parsed.success || signal.aborted) return null;
    return parsed.data.read.text;
  } catch {
    return null;
  }
}

/**
 * Best-effort screen check for Pi's built-in `showSelector` panels (`/settings`, `/model`, `/thinking`,
 * `/resume`) which Pi's extension API does not report via `ui_prompt_start`. A failed/unparseable
 * screen read returns `false` so the companion stays authoritative when no panel can be proven open.
 */
export async function hasVisiblePiPanelMarker(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const text = await readPiVisibleScreenText(request, paneId, signal);
  return text !== null && hasPiPanelMarker(text);
}

export async function checkFallbackScreenState(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<"panel" | "draft" | "empty" | "unknown" | "read_failed"> {
  const text = await readPiVisibleScreenText(request, paneId, signal);
  if (text === null) return "read_failed";
  if (hasPiPanelMarker(text)) return "panel";
  return detectPiScreenDraft(text);
}

/**
 * For `confirmBeforeResend`: before a backend sends a prompt again, the screen must pass the same look it passed
 * before the first send. A command needs an editor proven empty.
 */
export function piResendCheck(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
  command: boolean,
): () => Promise<boolean> {
  return async () => {
    const screen = await checkFallbackScreenState(request, paneId, signal);
    return screen === "empty" || (screen === "unknown" && !command);
  };
}
