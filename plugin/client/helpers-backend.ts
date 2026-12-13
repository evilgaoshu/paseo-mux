import type { BackendKind, BackendsHealth, Diagnostics, PaseoUsageGuard } from "../shared/rpc.js";

/** Pure backend metadata, icon, health description, usage guard, and diagnostics formatting helpers. */

/** Resolve which backend owns a workspace or agent row (falls back to ID prefix for older daemons). */
export function backendOf(item: { backend?: BackendKind; terminalId?: string; workspaceId?: string }): BackendKind | null {
  if (item.backend) return item.backend;
  const id = item.terminalId ?? item.workspaceId ?? "";
  if (id.startsWith("hc:")) return "herdr-core";
  if (id.startsWith("rex:")) return "rex";
  if (id.startsWith("tmux:")) return "tmux";
  return null;
}

export function backendLabel(backend: BackendKind | null): string {
  if (backend === null) return "Terminal";
  if (backend === "herdr-core") return "herdr-core";
  if (backend === "rex") return "Rex (Experimental)";
  return "tmux";
}

const BACKEND_ICON_SVGS: Record<BackendKind, string> = {
  // Official Herdr ram silhouette (https://herdr.dev/live/icons/ram.svg, Apache-2.0).
  "herdr-core":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="150 140 874 884"><path d="M2794 3710 c-129 -33 -299 -135 -359 -214 -21 -28 -26 -42 -21 -63 9 -38 154 -178 199 -192 32 -11 41 -9 104 23 171 86 354 70 475 -43 150 -138 150 -379 0 -511 -107 -95 -278 -94 -386 2 l-46 40 -11 -29 c-16 -40 -14 -122 4 -164 60 -144 264 -222 452 -174 360 92 559 494 430 868 -36 103 -81 173 -175 267 -71 72 -100 93 -180 132 -52 26 -127 54 -167 62 -96 21 -230 20 -319 -4z M2183 3695 c-116 -32 -221 -108 -273 -199 -17 -28 -30 -54 -30 -58 0 -4 20 1 45 12 66 28 220 68 294 76 64 7 65 7 137 83 40 41 71 77 69 79 -2 2 -21 8 -42 13 -55 12 -140 10 -200 -6z M2212 3388 c-159 -22 -390 -122 -559 -241 -299 -210 -585 -600 -609 -828 -12 -118 40 -251 125 -318 96 -76 178 -98 426 -116 110 -8 224 -21 254 -29 125 -34 230 -115 272 -211 11 -24 24 -81 30 -127 20 -170 65 -271 166 -374 34 -35 63 -65 63 -67 0 -1 -10 -27 -22 -57 -29 -76 -37 -259 -14 -350 42 -170 158 -318 311 -397 44 -23 98 -46 120 -52 22 -6 45 -14 51 -18 5 -5 15 -48 22 -96 6 -48 14 -92 17 -97 4 -6 415 -10 1131 -10 l1124 0 0 1584 0 1585 -55 -19 c-84 -29 -143 -68 -232 -154 l-83 -78 -54 49 c-111 102 -233 151 -391 160 -113 6 -199 -10 -298 -54 l-60 -27 -26 34 c-37 51 -120 134 -127 128 -3 -4 0 -34 7 -67 17 -89 7 -268 -21 -356 -103 -328 -377 -545 -688 -545 -161 0 -273 41 -373 137 -37 35 -66 75 -85 116 -79 173 -8 407 124 407 44 0 68 -14 117 -66 74 -78 167 -82 238 -9 60 62 72 147 33 231 -42 90 -120 130 -238 122 -50 -4 -85 -14 -131 -37 -89 -45 -122 -52 -176 -40 -92 20 -262 163 -302 253 -11 25 -21 45 -22 45 -1 -1 -30 -6 -65 -11z m-256 -505 c115 -88 129 -102 132 -131 2 -18 -2 -40 -9 -49 -7 -8 -69 -55 -138 -105 -103 -73 -130 -88 -151 -83 -35 8 -51 34 -48 74 3 31 12 42 83 92 44 31 80 61 82 66 1 4 -30 31 -69 58 -39 28 -77 56 -85 63 -18 19 -16 72 4 94 32 35 63 23 199 -79z m528 -88 c23 -24 28 -52 14 -82 l-13 -28 -141 -3 c-130 -2 -142 -1 -158 17 -23 26 -24 66 -1 91 16 18 32 20 151 20 105 0 136 -3 148 -15z" transform="translate(-80 967) scale(.22 -.22)" fill="currentColor"/></svg>',
  // Monochrome Rexie silhouette.
  rex:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill-rule="evenodd" clip-rule="evenodd" fill="currentColor" d="M11.6 4.7C16.2 3.8 21.3 6.2 21.6 10.6C21.8 13.7 19.3 15.6 15.6 15.9L11.2 16.5L15.4 17.8C14.1 20.4 11.4 21.8 8.7 21.1C6.8 20.6 5.6 19.2 5.3 17.6C4.4 17.5 3.8 16.7 4.2 15.9L4.7 14.9C3.3 14.4 2.7 13.0 3.7 11.9L4.5 11.0C3.3 10.1 3.3 8.4 4.7 7.8L6.1 7.2C5.6 5.8 6.7 4.3 8.1 4.8L8.9 5.1C9.2 3.4 10.9 2.9 11.6 4.7ZM9.8 11.0C8.8 11.0 8.1 12.1 8.2 13.4C8.3 14.6 9.2 15.5 10.2 15.4C11.2 15.3 11.9 14.2 11.8 13.0C11.7 11.8 10.8 10.9 9.8 11.0Z"/></svg>',
  // Official Simple Icons tmux mark.
  tmux:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M24 2.251V10.5H12.45V0h9.3A2.251 2.251 0 0 1 24 2.251zM12.45 11.4H24v10.5h-.008A2.25 2.25 0 0 1 21.75 24H2.25a2.247 2.247 0 0 1-2.242-2.1H0V2.251A2.251 2.251 0 0 1 2.25 0h9.3v21.6h.9V11.4zm11.242 10.5H.308a1.948 1.948 0 0 0 1.942 1.8h19.5a1.95 1.95 0 0 0 1.942-1.8z"/></svg>',
};

/** Monochrome inline SVG markup (`fill="currentColor"`) for a Backend filter chip icon. */
export function backendIconSvg(backend: BackendKind): string {
  return BACKEND_ICON_SVGS[backend];
}

export function describeBackends(backends: BackendsHealth | undefined): string[] {
  if (!backends) return [];
  const modeLabels = { auto: "Auto (herdr-core + Rex (Experimental) + tmux)", "herdr-core": "herdr-core only", rex: "Rex (Experimental) only", tmux: "tmux only" } as const;
  const modeLabel = modeLabels[backends.mode];
  const hcLine = backends.herdrCore
    ? !backends.herdrCore.enabled
      ? "herdr-core: disabled"
      : backends.herdrCore.available
        ? `herdr-core: connected${backends.herdrCore.version ? ` (${backends.herdrCore.version})` : ""} · ${backends.herdrCore.terminals} ${backends.herdrCore.terminals === 1 ? "terminal" : "terminals"}${backends.herdrCore.remoteTerminals && backends.herdrCore.remoteTerminals > 0 ? ` (+${backends.herdrCore.remoteTerminals} remote)` : ""}`
        : `herdr-core: unavailable${backends.herdrCore.error ? ` (${backends.herdrCore.error})` : ""}`
    : null;
  const rexLine = backends.rex
    ? !backends.rex.enabled
      ? "Rex (Experimental): disabled"
      : backends.rex.available
        ? `Rex (Experimental): connected${backends.rex.version ? ` (${backends.rex.version})` : ""} · ${backends.rex.sessions} ${backends.rex.sessions === 1 ? "session" : "sessions"}${backends.rex.remoteSessions && backends.rex.remoteSessions > 0 ? ` (+${backends.rex.remoteSessions} remote)` : ""}`
        : `Rex (Experimental): unavailable${backends.rex.error ? ` (${backends.rex.error})` : ""}`
    : null;
  const tmuxLine = !backends.tmux.enabled
    ? "tmux: disabled"
    : backends.tmux.available
      ? `tmux: available${backends.tmux.version ? ` (${backends.tmux.version})` : ""} · ${backends.tmux.sessions} ${backends.tmux.sessions === 1 ? "session" : "sessions"}`
      : `tmux: unavailable${backends.tmux.error ? ` (${backends.tmux.error})` : ""}`;
  return [`Backend mode: ${modeLabel}`, ...(hcLine ? [hcLine] : []), ...(rexLine ? [rexLine] : []), tmuxLine];
}

/** Warn when Paseo daemon usage polling is not explicitly disabled in config.json. */
export function usageGuardBanner(guard: PaseoUsageGuard | undefined): string | null {
  if (!guard || guard.safe) return null;
  const base = guard.warning ?? 'Paseo daemon usage polling is active by default. Set "daemon": { "usage": { "enabled": false } } in your Paseo config.json.';
  return `${base} (${guard.configPath})`;
}

/** The text "Copy diagnostics" puts on the clipboard (and shows when the clipboard isn't available). */
export function diagnosticsText(diagnostics: Diagnostics): string {
  return JSON.stringify(diagnostics, null, 2);
}
