import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SETTLED_HEAD_FILE_PREFIX } from "../shared/persisted-names.js";

const ENTRY_RE = new RegExp(`^${SETTLED_HEAD_FILE_PREFIX}[0-9a-f]{64}\\.json$`);
const MAX_ENTRIES = 128;

/**
 * One small file per early-stopped conversation in the plugin state directory. The binding cannot carry this: Paseo
 * writes a plugin's persistence to disk only at some turn boundaries, and a late settle comes after the last one (#658).
 *
 * No method throws. Every value read back is checked against the transcript before use, so a failed write or delete
 * costs at most the recovery.
 */
export class SettledHeadStore {
  constructor(private readonly dir: string) {}

  private file(key: string): string {
    return join(this.dir, `${SETTLED_HEAD_FILE_PREFIX}${createHash("sha256").update(key).digest("hex")}.json`);
  }

  get(key: string): string | null {
    try {
      const head = (JSON.parse(readFileSync(this.file(key), "utf8")) as { chainHead?: unknown } | null)?.chainHead;
      return typeof head === "string" && head ? head : null;
    } catch {
      return null;
    }
  }

  /** `null` removes the entry. */
  set(key: string, head: string | null): void {
    const file = this.file(key);
    try {
      if (head === null) return rmSync(file, { force: true });
      if (this.get(key) === head) return;
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(temp, JSON.stringify({ chainHead: head }), { mode: 0o600 });
      renameSync(temp, file);
      this.prune();
    } catch {
      // See the class comment.
    }
  }

  /** A conversation that is never used again leaves its entry behind, so keep only the newest. */
  private prune(): void {
    const entries = readdirSync(this.dir)
      .filter((name) => ENTRY_RE.test(name))
      .map((name) => ({ path: join(this.dir, name), mtime: statSync(join(this.dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const entry of entries.slice(MAX_ENTRIES)) rmSync(entry.path, { force: true });
  }
}
