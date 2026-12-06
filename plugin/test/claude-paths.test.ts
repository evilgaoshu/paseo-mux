import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeConfigDir,
  claudeProjectsDir,
  encodeClaudeCwd,
  isValidClaudeSessionId,
  normalizeClaudeSessionPath,
  primaryClaudeSessionPath,
  readClaudePidSessionId,
  resolveClaudeSessionFile,
} from "../server/harness/claude/paths.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-paths-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("Claude Code path helpers", () => {
  it("resolves CLAUDE_CONFIG_DIR with tilde expansion and defaults to ~/.claude", () => {
    expect(claudeConfigDir({ home: "/home/tester", env: {} })).toBe("/home/tester/.claude");
    expect(claudeConfigDir({ home: "/home/tester", env: { CLAUDE_CONFIG_DIR: "/opt/claude-cfg" } })).toBe("/opt/claude-cfg");
    expect(claudeConfigDir({ home: "/home/tester", env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } })).toBe("/home/tester/.claude-work");
    expect(claudeProjectsDir({ home: "/home/tester", env: {} })).toBe("/home/tester/.claude/projects");
  });

  it("encodes project cwds by replacing non-alphanumeric characters with dashes", () => {
    expect(encodeClaudeCwd("/home/alice/repo/my.app_v2")).toBe("-home-alice-repo-my-app-v2");
    expect(encodeClaudeCwd("/tmp/work space/a-b")).toBe("-tmp-work-space-a-b");
  });

  it("validates Claude session IDs and rejects flags or path traversal", () => {
    expect(isValidClaudeSessionId("123e4567-e89b-12d3-a456-426614174000")).toBe(true);
    expect(isValidClaudeSessionId("sess_2026.01")).toBe(true);
    expect(isValidClaudeSessionId("--resume")).toBe(false);
    expect(isValidClaudeSessionId("../escape")).toBe(false);
    expect(isValidClaudeSessionId("a/b/c")).toBe(false);
    expect(isValidClaudeSessionId("a..b")).toBe(false);
    expect(isValidClaudeSessionId("ab")).toBe(false);
    expect(isValidClaudeSessionId("id\0null")).toBe(false);
  });

  it("normalizes explicit .jsonl session paths and rejects unsafe inputs", () => {
    expect(normalizeClaudeSessionPath("/home/u/.claude/projects/-work/abc.jsonl")).toBe(
      "/home/u/.claude/projects/-work/abc.jsonl",
    );
    expect(normalizeClaudeSessionPath("relative/abc.jsonl")).toBeUndefined();
    expect(normalizeClaudeSessionPath("/home/u/../etc/abc.jsonl")).toBeUndefined();
    expect(normalizeClaudeSessionPath("/home/u/abc.txt")).toBeUndefined();
    expect(normalizeClaudeSessionPath("/home/u/abc\0.jsonl")).toBeUndefined();
  });

  it("resolves kind:id from primary encoded-cwd directory first", async () => {
    const home = join(root, "home");
    const cwd = join(root, "workspace", "my.repo");
    await mkdir(cwd, { recursive: true });
    const sessionId = "11111111-2222-3333-4444-555555555555";
    const expected = primaryClaudeSessionPath(sessionId, cwd, { home, env: {} })!;
    await mkdir(join(home, ".claude", "projects", encodeClaudeCwd(cwd)), { recursive: true });
    await writeFile(expected, '{"type":"user"}\n');

    const resolved = await resolveClaudeSessionFile(
      { kind: "id", value: sessionId },
      { cwd, home, env: {} },
    );
    expect(resolved).toBe(expected);
  });

  it("resolves kind:id across symlinked cwds via realpath", async () => {
    const home = join(root, "home");
    const realCwd = join(root, "real-repo");
    const linkCwd = join(root, "link-repo");
    await mkdir(realCwd, { recursive: true });
    await symlink(realCwd, linkCwd);
    const sessionId = "22222222-3333-4444-5555-666666666666";
    const dir = join(home, ".claude", "projects", encodeClaudeCwd(realCwd));
    const expected = join(dir, `${sessionId}.jsonl`);
    await mkdir(dir, { recursive: true });
    await writeFile(expected, '{"type":"user"}\n');

    const resolved = await resolveClaudeSessionFile(
      { kind: "id", value: sessionId },
      { cwd: linkCwd, home, env: {} },
    );
    expect(resolved).toBe(expected);
  });

  it("falls back to scanning projects/*/<uuid>.jsonl when cwd moved or uses a worktree", async () => {
    const home = join(root, "home");
    const sessionId = "33333333-4444-5555-6666-777777777777";
    const otherDir = join(home, ".claude", "projects", "-some-other-worktree");
    const expected = join(otherDir, `${sessionId}.jsonl`);
    await mkdir(otherDir, { recursive: true });
    await writeFile(expected, '{"type":"user"}\n');

    const resolved = await resolveClaudeSessionFile(
      { kind: "id", value: sessionId },
      { cwd: "/different/cwd", home, env: {} },
    );
    expect(resolved).toBe(expected);
  });

  it("returns null for missing files, invalid IDs, and symlinked transcript files", async () => {
    const home = join(root, "home");
    const cwd = join(root, "repo");
    await mkdir(cwd, { recursive: true });

    expect(
      await resolveClaudeSessionFile({ kind: "id", value: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }, { cwd, home, env: {} }),
    ).toBeNull();
    expect(
      await resolveClaudeSessionFile({ kind: "id", value: "../secret" }, { cwd, home, env: {} }),
    ).toBeNull();

    // Symlink file inside projects dir must not be accepted as a regular file.
    const realFile = join(root, "outside.jsonl");
    await writeFile(realFile, '{"type":"user"}\n');
    const dir = join(home, ".claude", "projects", encodeClaudeCwd(cwd));
    await mkdir(dir, { recursive: true });
    const symlinkTarget = join(dir, "44444444-5555-6666-7777-888888888888.jsonl");
    await symlink(realFile, symlinkTarget);
    expect(
      await resolveClaudeSessionFile({ kind: "id", value: "44444444-5555-6666-7777-888888888888" }, { cwd, home, env: {} }),
    ).toBeNull();

    // kind:path works for regular existing files.
    expect(
      await resolveClaudeSessionFile({ kind: "path", value: realFile }, { cwd, home, env: {} }),
    ).toBe(realFile);
  });

  it("reads native ~/.claude/sessions/<pid>.json and rejects mismatched pid, invalid sessionId, oversized files, and symlinks", async () => {
    const home = join(root, "home-pid");
    const sessionsDir = join(home, ".claude", "sessions");
    await mkdir(sessionsDir, { recursive: true });

    // Valid PID session record
    await writeFile(
      join(sessionsDir, "537866.json"),
      JSON.stringify({ pid: 537866, sessionId: "33333333-4444-4555-8666-777777777777", cwd: "/repo" }),
    );
    expect(await readClaudePidSessionId(537866, { home, env: {} })).toBe("33333333-4444-4555-8666-777777777777");

    // Respects CLAUDE_CONFIG_DIR override
    const customCfg = join(root, "custom-claude");
    await mkdir(join(customCfg, "sessions"), { recursive: true });
    await writeFile(
      join(customCfg, "sessions", "4242.json"),
      JSON.stringify({ pid: 4242, sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" }),
    );
    expect(await readClaudePidSessionId(4242, { home, env: { CLAUDE_CONFIG_DIR: customCfg } })).toBe(
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );

    // Rejects mismatched pid
    await writeFile(
      join(sessionsDir, "1111.json"),
      JSON.stringify({ pid: 2222, sessionId: "33333333-4444-4555-8666-777777777777" }),
    );
    expect(await readClaudePidSessionId(1111, { home, env: {} })).toBeNull();

    // Rejects invalid sessionId (traversal / flags)
    await writeFile(
      join(sessionsDir, "1112.json"),
      JSON.stringify({ pid: 1112, sessionId: "../escape" }),
    );
    expect(await readClaudePidSessionId(1112, { home, env: {} })).toBeNull();

    // Rejects symlinks
    const outside = join(root, "outside-pid.json");
    await writeFile(outside, JSON.stringify({ pid: 1113, sessionId: "33333333-4444-4555-8666-777777777777" }));
    await symlink(outside, join(sessionsDir, "1113.json"));
    expect(await readClaudePidSessionId(1113, { home, env: {} })).toBeNull();

    // Rejects invalid pid values
    expect(await readClaudePidSessionId(0, { home, env: {} })).toBeNull();
    expect(await readClaudePidSessionId(-5, { home, env: {} })).toBeNull();
    expect(await readClaudePidSessionId(1.5, { home, env: {} })).toBeNull();
  });
});
