import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Pins the file revision and mtime the reader sees, so a same-tick rewrite (same size, mtime and ctime) happens on every
// run instead of only when two writes share a coarse kernel clock tick.
const forced = vi.hoisted(() => ({ revision: undefined as string | undefined, updatedAt: undefined as string | undefined }));
vi.mock("../server/harness/pi/session-path.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/harness/pi/session-path.js")>();
  return {
    ...actual,
    openSafePiFile: async (...args: Parameters<typeof actual.openSafePiFile>) => {
      const opened = await actual.openSafePiFile(...args);
      return opened && { ...opened, revision: forced.revision ?? opened.revision, updatedAt: forced.updatedAt ?? opened.updatedAt };
    },
  };
});
const { openPiTranscript } = await import("../server/harness/pi/transcript-reader.js");

const dirs: string[] = [];
afterEach(async () => {
  forced.revision = forced.updatedAt = undefined;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const dir = await mkdtemp(join(root, "pi-racy-"));
  dirs.push(dir);
  const chat = await readFile(new URL("./fixtures/pi/plain-chat.jsonl", import.meta.url), "utf8");
  const path = join(dir, "session.jsonl");
  await writeFile(path, chat);
  // Same length as "The sample is ready.", so size can't tell the two apart either.
  return { path, rewritten: chat.replace("The sample is ready.", "The sample is fresh.") };
}

describe("Pi transcript snapshot cache", () => {
  it("re-reads a file modified within the racy window even when its revision is unchanged", async () => {
    const { path, rewritten } = await setup();
    forced.revision = "pinned";
    forced.updatedAt = new Date().toISOString();
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      const before = await reader.snapshot();
      expect(before.items[1]).toMatchObject({ text: "The sample is ready." });
      await writeFile(path, rewritten);
      const after = await reader.snapshot();
      expect(after.items[1]).toMatchObject({ text: "The sample is fresh." });
      expect(after.extendsPrevious(before)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("still serves an unchanged revision from cache once the file's mtime is safely in the past", async () => {
    const { path, rewritten } = await setup();
    forced.revision = "pinned";
    forced.updatedAt = new Date(Date.now() - 60_000).toISOString();
    const reader = openPiTranscript({ path, nativeSessionKey: path });
    try {
      const before = await reader.snapshot();
      await writeFile(path, rewritten);
      expect(await reader.snapshot()).toBe(before);
    } finally {
      reader.close();
    }
  });
});
