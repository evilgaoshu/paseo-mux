import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

const MAX_SETTINGS_BYTES = 256 * 1024;
const SAFE_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

/** Read `<configDir>/settings.json` as an object; `null` when it is missing, unsafe to open, oversized or malformed. */
export async function readClaudeSettingsFile(configDir: string): Promise<Record<string, unknown> | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(join(configDir, "settings.json"), SAFE_OPEN_FLAGS);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_SETTINGS_BYTES) return null;
    const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
