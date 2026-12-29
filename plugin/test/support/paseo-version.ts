import { spawnSync } from "node:child_process";
import { compareVersions, parseVersion } from "../../server/compat.js";

/**
 * Paseo 0.22.0 is the first version that keeps the model of a live `session.config` event as the chat's own model, the
 * one the draft of `/clear` copies. Older versions update `runtimeInfo` only.
 */
export function paseoKeepsReportedModel(bin = "paseo"): boolean {
  const version = parseVersion(spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15_000 }).stdout);
  return version !== null && compareVersions(version, parseVersion("0.22.0")!) >= 0;
}
