import type { BackendCapabilities } from "../../server/backend/pane-backend.js";
import { createHerdrCoreClient } from "../../server/herdr-core/client.js";
import { createRexClient } from "../../server/rex/client.js";
import { createTmuxClient } from "../../server/tmux/client.js";
import type { BackendKind } from "../../shared/rpc.js";

const herdrCoreClient = createHerdrCoreClient();
const rexClient = createRexClient();
const tmuxClient = createTmuxClient();

/**
 * Capability descriptor from the real backend implementation so unit-test mocks
 * representing `herdr-core`, `rex`, or `tmux` stay aligned with production `capabilities()`.
 */
export function realBackendCapabilities(backend: BackendKind, paneId?: string): BackendCapabilities {
  switch (backend) {
    case "herdr-core":
      return herdrCoreClient.capabilities(paneId);
    case "rex":
      return rexClient.capabilities(paneId);
    case "tmux":
      return tmuxClient.capabilities(paneId);
  }
}

export const REAL_HERDR_CORE_CAPS: BackendCapabilities = realBackendCapabilities("herdr-core");
export const REAL_REX_CAPS: BackendCapabilities = realBackendCapabilities("rex");
export const REAL_TMUX_CAPS: BackendCapabilities = realBackendCapabilities("tmux");
