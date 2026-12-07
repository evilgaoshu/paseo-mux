import { PI_COMPANION_NAME } from "./persisted-names.js";
/** Installed filename of the Pi input companion. Mirrors scripts/install-pi-companion.mjs. */
export const COMPANION_INSTALL_NAME = PI_COMPANION_NAME;

export const COMPANION_INSTALL_STEP =
  "run `paseo plugin update paseo-mux` to rerun preparation, or run `node scripts/install-pi-companion.mjs` from the installed plugin directory (from `plugin/` in a clone)";
