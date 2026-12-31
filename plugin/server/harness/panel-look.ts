import type { BackendCapabilities, BackendRequestFn } from "../backend/pane-backend.js";
import { PaneReadResultSchema, PaneStyledScreenResultSchema } from "../backend/protocol.js";
import type { HarnessAdapter } from "./types.js";

export type PanelDetectors = Pick<HarnessAdapter, "detectTerminalPanelMarker" | "panelNeedsStyledRead">;

export interface PanelLook {
  readonly request: BackendRequestFn;
  readonly paneId: string;
  readonly signal?: AbortSignal;
  readonly capabilities: BackendCapabilities | undefined;
}

/** The visible screen with its styling, or `null` when the backend cannot give it. */
async function readStyledScreen({ request, paneId, signal, capabilities }: PanelLook): Promise<string | null> {
  const options = signal ? { signal } : undefined;
  try {
    if (capabilities?.ansiScreenRead !== false) {
      const raw = await request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: false }, options);
      return PaneReadResultSchema.parse(raw).read.text;
    }
    if (!capabilities.styledObservation) return null;
    const raw = await request("pane.observe_styled", { pane_id: paneId }, options);
    return PaneStyledScreenResultSchema.parse(raw).screen;
  } catch {
    return null;
  }
}

/**
 * Whether a panel is open on `screen`, for a caller that may write. When the screen was read without the styling that
 * would tell, a styled look decides; when none is to be had, it counts as open.
 */
export async function panelOpenOnScreen(screen: string, detectors: PanelDetectors, look: PanelLook): Promise<boolean> {
  let seen = screen;
  if (detectors.panelNeedsStyledRead?.(seen)) {
    const styled = await readStyledScreen(look);
    if (styled === null || detectors.panelNeedsStyledRead(styled)) return true;
    seen = styled;
  }
  return detectors.detectTerminalPanelMarker?.(seen) === true;
}
