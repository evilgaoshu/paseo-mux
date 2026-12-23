import { PI_COMPANION_NAME } from "./persisted-names.js";
/** Installed filename of the Pi input companion. Mirrors scripts/install-pi-companion.mjs. */
export const COMPANION_INSTALL_NAME = PI_COMPANION_NAME;

/** Explicit user steps to install the companion; nothing installs it automatically. */
export const COMPANION_INSTALL_STEP =
  "open Enable input (or ⋯) on the Pi row on the Mux screen and press Install, or press Install in Settings → Plugins → Mux → Pi input companion (or run `node scripts/install-pi-companion.mjs` from the plugin directory)";

/** Explicit user steps to update an outdated companion; nothing updates it automatically. */
export const COMPANION_UPDATE_STEP =
  "open Enable input (or ⋯) on the Pi row on the Mux screen and press Update (or press Update companion on the Mux banner when shown), or press Update in Settings → Plugins → Mux → Pi input companion (or run `node scripts/install-pi-companion.mjs` from the plugin directory)";

/** Explicit user steps to replace a foreign file at the companion path; nothing replaces it automatically. */
export const COMPANION_REPLACE_STEP =
  "open Enable input (or ⋯) on the Pi row on the Mux screen and confirm Replace (or, when shown, press Replace file on the Mux banner and then Replace), or confirm Replace in Settings → Plugins → Mux → Pi input companion (or run `node scripts/install-pi-companion.mjs --force` from the plugin directory)";
