import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import { findPiForks } from "../server/harness/pi/forks.js";
import { capabilitiesFor } from "../server/session-types.js";
import {
  isOfficialPiRef,
  MAX_PI_TRANSCRIPT_BYTES, piAgentDir, piDefaultSessionDir, piSessionDir, resolvePiSession,
  type PiPathContext,
} from "../server/harness/pi/session-path.js";
import { mockBackendRequest } from "./fake-backend.js";

const dirs: string[] = [];
async function sandbox() {
  const root = await realpath(new URL("../node_modules/", import.meta.url));
  const home = await mkdtemp(join(root, "pi-forks-"));
  dirs.push(home);
  const cwd = join(home, "project:one");
  await mkdir(cwd);
  return { home, cwd, env: {} } satisfies PiPathContext;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
async function session(path: string, id: string, parentSession?: string) {
  const fixture = await readFile(new URL("./fixtures/pi/fork-child.jsonl", import.meta.url), "utf8");
  const [header, ...rows] = fixture.split("\n");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, [JSON.stringify({ ...JSON.parse(header), id, parentSession }), ...rows].join("\n"));
  return path;
}
function official(path: string) {
  return { kind: "path" as const, source: "tmux:pi", agent: "pi", value: path };
}

describe("Pi profile and session resolution", () => {
  it("resolves CLI, Pi env, project/global settings and the encoded default in order", async () => {
    const { home, cwd } = await sandbox();
    const defaultProfile = join(home, ".pi", "agent");
    expect(piAgentDir({ cwd, home, env: {} })).toBe(defaultProfile);
    const profile = join(home, "profile");
    const env = { PI_CODING_AGENT_DIR: "~/profile" };
    const context = { cwd, home, env };
    expect(piAgentDir(context)).toBe(profile);
    expect(piAgentDir({ ...context, argv: ["--agent-dir", "relative-profile"] })).toBe(join(cwd, "relative-profile"));
    expect(await piSessionDir(context)).toBe(join(profile, "sessions",
      `--${cwd.slice(1).replace(/[/\\:]/g, "-")}--`));
    await mkdir(profile);
    await writeFile(join(profile, "settings.json"), JSON.stringify({ sessionDir: "~/global" }));
    expect(await piSessionDir(context)).toBe(join(home, "global"));
    await mkdir(join(cwd, ".pi"));
    await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: "project-sessions" }));
    expect(await piSessionDir(context)).toBe(join(cwd, "project-sessions"));
    const withEnv = { ...context, env: { ...env, PI_CODING_AGENT_SESSION_DIR: "~/from-env" } };
    expect(await piSessionDir(withEnv)).toBe(join(home, "from-env"));
    const fromArg = join(cwd, "from-flag");
    expect(await piSessionDir({ ...withEnv, argv: ["--session-dir", pathToFileURL(fromArg).href] })).toBe(fromArg);
    expect(await piSessionDir({ ...withEnv, argv: ["--", "--session-dir", "ignored"] })).toBe(join(home, "from-env"));
  });

  it("uses an official path directly even outside known roots and rejects forged and unsafe refs", async () => {
    const context = await sandbox();
    const otherRoot = join(context.home, "externally-configured");
    const path = await session(join(otherRoot, "mismatched-name.jsonl"), parentId);
    expect(await resolvePiSession(official(path), context)).toEqual({ path, nativeSessionKey: path });
    expect(await resolvePiSession(official(`${otherRoot}/./mismatched-name.jsonl`), context)).toMatchObject({ path });
    expect(await resolvePiSession({ ...official(path), source: "tmux:other" }, context)).toBeNull();
    expect(await resolvePiSession({ ...official(path), agent: "other" }, context)).toBeNull();
    expect(await resolvePiSession(official(`${otherRoot}/../externally-configured/mismatched-name.jsonl`), context)).toBeNull();
    expect(await resolvePiSession(official("mismatched-name.jsonl"), context)).toBeNull();
    const misleading = join(otherRoot, "invalid.jsonl");
    await writeFile(misleading, '{"type":"unrelated"}\n');
    expect(await resolvePiSession(official(misleading), context)).toBeNull();
    const symlinked = join(otherRoot, "alias.jsonl");
    await symlink(path, symlinked);
    expect(await resolvePiSession(official(symlinked), context)).toBeNull();
    const aliasDir = join(context.home, "directory-alias");
    await symlink(otherRoot, aliasDir);
    expect(await resolvePiSession(official(join(aliasDir, "absent.jsonl")), context)).toBeNull();
  });

  it("finds exact header IDs across known roots and rejects ambiguity, prefixes and symlink loops", async () => {
    const { cwd, home, env } = await sandbox();
    const configured = join(home, "custom");
    const context = { cwd, home, env, argv: ["--session-dir", configured] };
    const profile = piAgentDir(context);
    const otherCwd = piDefaultSessionDir(join(home, "other-workspace"), profile);
    const path = await session(join(otherCwd, "irrelevant-name.jsonl"), parentId);
    await session(join(configured, `timestamp_${parentId}.jsonl`), childId);
    await symlink(join(profile, "sessions"), join(otherCwd, "--cycle--"));
    await symlink(path, join(configured, "linked.jsonl"));
    const ref = { kind: "id" as const, value: parentId, source: "tmux:pi", agent: "pi" };
    expect(await resolvePiSession(ref, context)).toEqual({ path, nativeSessionKey: parentId, expectedSessionId: parentId });
    expect(await resolvePiSession({ ...ref, value: parentId.slice(0, 8) }, context)).toBeNull();
    expect(await resolvePiSession(ref, { ...context, signal: AbortSignal.abort() })).toBeNull();
    const duplicate = await session(join(configured, "duplicate.jsonl"), parentId);
    expect(await resolvePiSession(ref, context)).toBeNull();
    expect(await resolvePiSession(official(path), context)).toMatchObject({ path });
    await truncate(duplicate, MAX_PI_TRANSCRIPT_BYTES + 1);
    expect(await resolvePiSession(ref, context)).toBeNull();
    expect(await resolvePiSession(official(duplicate), context)).toBeNull();
    await rm(duplicate);
    expect(await resolvePiSession(ref, context)).toMatchObject({ path });
  });

  it("accepts all official backend Pi ref sources (including rex:resume:pi) and rejects spoofed refs", async () => {
    const context = await sandbox();
    const path = await session(join(await piSessionDir(context), "rex-resumed.jsonl"), parentId);

    for (const source of [
      "hc:pi",
      "rex:pi",
      "rex:resume:pi",
      "tmux:pi",
      "herdr-core:pi-pid",
      "rex:pi-pid",
      "tmux:pi-pid",
    ]) {
      const idRef = { kind: "id" as const, value: parentId, source, agent: "pi" };
      const pathRef = { kind: "path" as const, value: path, source, agent: "pi" };
      expect(isOfficialPiRef(idRef)).toBe(true);
      expect(isOfficialPiRef(pathRef)).toBe(true);
      expect(await resolvePiSession(idRef, context)).toEqual({
        path,
        nativeSessionKey: parentId,
        expectedSessionId: parentId,
      });
      expect(await resolvePiSession(pathRef, context)).toEqual({ path, nativeSessionKey: path });
    }

    for (const bad of [
      { kind: "id" as const, value: parentId, source: "tmux:other", agent: "pi" },
      { kind: "id" as const, value: parentId, source: "rex:resume:claude", agent: "pi" },
      { kind: "id" as const, value: parentId, source: "custom:pi", agent: "pi" },
      { kind: "id" as const, value: parentId, source: "", agent: "pi" },
      { kind: "id" as const, value: parentId, agent: "pi" },
      { kind: "id" as const, value: parentId, source: "rex:resume:pi", agent: "claude" },
      { kind: "id" as const, value: parentId, source: "rex:resume:pi" },
    ]) {
      expect(isOfficialPiRef(bad)).toBe(false);
      expect(await resolvePiSession(bad, context)).toBeNull();
    }

    // Overview session-file lookup also resolves ID refs (e.g. from Rex program_resume_records)
    expect(await piAdapter.resolveSessionFile?.({ kind: "id", value: parentId }, {
      home: context.home!,
      env: context.env!,
      cwd: context.cwd,
    })).toBe(path);
    expect(await piAdapter.resolveSessionFile?.({ kind: "path", value: path }, {
      home: context.home!,
      env: context.env!,
      cwd: context.cwd,
    })).toBe(path);
  });

  it("pins ID locators across replacement and rereads guarded paths", async () => {
    const context = await sandbox();
    const path = await session(join(await piSessionDir(context), "parent.jsonl"), parentId);
    const locator = await resolvePiSession({ kind: "id", value: parentId }, context);
    const reader = openPiTranscript(locator!);
    try {
      const first = await reader.snapshot();
      expect(first.items.length).toBeGreaterThan(0);
      await session(path, childId);
      expect(await reader.snapshot()).toMatchObject({ items: [], turnState: "unknown" });
      const extra = await session(join(dirname(path), "other.jsonl"), parentId);
      await rm(path);
      await symlink(extra, path);
      expect(await reader.snapshot()).toMatchObject({ items: [], turnState: "unknown" });
    } finally {
      reader.close();
    }
  });
});

describe("Pi fork detection", () => {
  it("matches a normalized absolute parent path and rejects IDs, lookalikes, traversal and unsafe children", async () => {
    const context = await sandbox();
    const folder = await piSessionDir(context);
    const parent = await session(join(folder, "parent.jsonl"), parentId);
    const child = await session(join(folder, "child.jsonl"), childId, `${folder}/./parent.jsonl`);
    await session(join(folder, "by-id.jsonl"), "id-child", parentId);
    await session(join(folder, "relative.jsonl"), "relative-child", "parent.jsonl");
    await session(join(folder, "other.jsonl"), "elsewhere", join(context.home, "other", "parent.jsonl"));
    await session(join(folder, "traversal.jsonl"), "traveler", `${folder}/x/../parent.jsonl`);
    const outsideChild = await session(join(context.home, "outside", "child.jsonl"), "escape", parent);
    await symlink(outsideChild, join(folder, "symlink.jsonl"));
    const alias = join(folder, "parent-alias.jsonl");
    await symlink(parent, alias);
    await session(join(folder, "alias-child.jsonl"), "alias-child", alias);
    const locator = { path: parent, nativeSessionKey: parent };
    expect(await findPiForks(locator)).toEqual([{ path: child, sessionId: childId }]);
    expect(await findPiForks({ ...locator, path: alias })).toEqual([]);
    expect(await findPiForks(locator, AbortSignal.abort())).toEqual([]);
  });

  it("correlates official pinned-daemon paths in known roots without an arbitrary cross-root scan", async () => {
    const context = await sandbox();
    const parent = await session(join(await piSessionDir(context), "parent.jsonl"), parentId);
    const otherDir = piDefaultSessionDir(join(context.home, "other"), piAgentDir(context));
    const child = await session(join(otherDir, "child.jsonl"), childId, parent);
    const unreported = await session(join(otherDir, "another.jsonl"), "unreported", parent);
    const arbitrary = await session(join(context.home, "untrusted", "remote.jsonl"), "arbitrary", parent);
    const spoofed = await session(join(otherDir, "spoof.jsonl"), "spoof", parent);
    const request = vi.fn(async () => ({
      type: "agent_list",
      agents: [
        { agent: "pi", agent_session: official(child) },
        { agent: "pi", agent_session: official(arbitrary) },
        { agent: "pi", agent_session: { ...official(spoofed), source: "tmux:other" } },
      ],
    }));
    const locator = await piAdapter.resolveTranscript(official(parent), {
      ...context, pane: { request: mockBackendRequest(request), terminalId: "example", paneId: () => "pane", signal: new AbortController().signal },
    });
    expect(await piAdapter.findForks(locator!)).toEqual([{ path: child, sessionId: childId }]);
    expect(request).toHaveBeenCalledWith("agent.list", {}, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(await piAdapter.detectFork(locator!, undefined, { ...context, officialRefs: [official(unreported)] }))
      .toEqual([{ path: unreported, sessionId: "unreported" }]);
  });

  it("advertises configuration but no approvals, and refuses input without a companion", async () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", "/nonexistent/paseo-mux-pi");
    expect(piAdapter).toMatchObject({ id: "pi", label: "Pi", nativeKinds: ["pi"], interruptKeys: [] });
    expect(piAdapter.matches({ agent: "pi" })).toBe(true);
    expect(piAdapter.matches({ agent: "other" })).toBe(false);
    expect(capabilitiesFor(piAdapter)).toContain("session.configure");
    expect(capabilitiesFor(piAdapter)).not.toContain("permission");
    expect(capabilitiesFor(piAdapter)).toContain("timeline.plugin");
    const target = { pid: process.pid, ref: { kind: "id" as const, value: parentId }, instanceId: "example", paneId: "pane", terminalId: "terminal" };
    expect(await piAdapter.submitPrompt(target, "example", { signal: new AbortController().signal, request: vi.fn() }))
      .toMatchObject({ type: "rejected" });
    await expect(piAdapter.inspectInput(target)).rejects.toThrow(/read-only/);
    vi.unstubAllEnvs();
  });
});
