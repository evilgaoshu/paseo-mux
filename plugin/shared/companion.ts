import { PI_COMPANION_NAME } from "./persisted-names.js";
/** Installed filename of the Pi input companion. Mirrors scripts/install-pi-companion.mjs. */
export const COMPANION_INSTALL_NAME = PI_COMPANION_NAME;

/** The one place the user can install or update the companion; nothing installs it automatically. */
export const COMPANION_INSTALL_STEP =
  "choose Install companion on the Mux screen or in Settings → Plugins → Mux (or run `node scripts/install-pi-companion.mjs` from the plugin directory)";
