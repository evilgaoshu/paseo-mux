import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderEventSchema, type ProviderEvent, type ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { openClaudeTranscript, parseClaudeSnapshot } from "../server/harness/claude/adapter.js";
import { CLAUDE_PERMISSION_MODES, normalizeClaudePermissionMode } from "../server/harness/claude/modes.js";
import {
  createClaudeTranscriptState,
  foldClaudeTranscriptLinesIncremental,
  parseClaudeTranscript,
} from "../server/harness/claude/transcript.js";
import { openCodexTranscript } from "../server/harness/codex/adapter.js";
import {
  CODEX_PERMISSION_MODES,
  resolveCodexPermissionFromRecord,
  resolveCodexPermissionMode,
} from "../server/harness/codex/modes.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import { MuxHarnessSession } from "../server/session.js";
import { pendingBinding } from "../server/session-types.js";
import { MUX_ORIGIN_OPTION } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "paseo-agent-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function makeAgent(): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: "fake",
    name: "demo",
    agent_status: "idle",
    agent_session: { source: "tmux:fake", agent: "fake", kind: "id", value: "fake-session-1" },
    workspace_id: "w",
    tab_id: "t",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
  };
}

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pmx-mode-display-"));
  tempDirs.push(dir);
  return dir;
}

const configs = (events: ProviderEvent[]) =>
  events.flatMap((event) => (event.type === "session.config" ? [event.config] : []));

describe("Claude live permission mode parsing", () => {
  it("normalizes allowlisted modes, maps manual -> default, and returns null for unknown/non-string values", () => {
    expect(normalizeClaudePermissionMode("plan")).toBe("plan");
    expect(normalizeClaudePermissionMode("default")).toBe("default");
    expect(normalizeClaudePermissionMode("manual")).toBe("default");
    expect(normalizeClaudePermissionMode("acceptEdits")).toBe("acceptEdits");
    expect(normalizeClaudePermissionMode("auto")).toBe("auto");
    expect(normalizeClaudePermissionMode("bypassPermissions")).toBe("bypassPermissions");

    for (const raw of ["dontAsk", "custom", "", "   ", null, undefined, 42, {}, []]) {
      expect(normalizeClaudePermissionMode(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it("tracks user.permissionMode and type:permission-mode in exact JSONL line order, ignoring sidechain and absent fields", () => {
    const u1 = JSON.stringify({
      type: "user",
      uuid: "u1",
      parentUuid: null,
      permissionMode: "plan",
      message: { role: "user", content: "hi" },
    });
    const pm1 = JSON.stringify({ type: "permission-mode", permissionMode: "auto", sessionId: "s1" });
    const sidechain = JSON.stringify({
      type: "user",
      uuid: "sc1",
      isSidechain: true,
      permissionMode: "bypassPermissions",
      message: { role: "user", content: "subagent" },
    });
    const uNoMode = JSON.stringify({
      type: "user",
      uuid: "u2",
      parentUuid: "u1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    });
    const uManual = JSON.stringify({
      type: "user",
      uuid: "u3",
      parentUuid: "u2",
      permissionMode: "manual",
      message: { role: "user", content: "next" },
    });
    const pmUnknown = JSON.stringify({ type: "permission-mode", permissionMode: "dontAsk", sessionId: "s1" });

    // No mode record at all -> undefined
    expect(parseClaudeSnapshot([uNoMode], "claude:s1").mode).toBeUndefined();

    // user -> permission-mode: permission-mode wins
    expect(parseClaudeSnapshot([u1, pm1], "claude:s1").mode).toBe("auto");

    // sidechain and user without permissionMode preserve earlier mode
    expect(parseClaudeSnapshot([u1, pm1, sidechain, uNoMode], "claude:s1").mode).toBe("auto");

    // permission-mode -> user: user wins, and "manual" maps to "default"
    expect(parseClaudeSnapshot([u1, pm1, uManual], "claude:s1").mode).toBe("default");

    // unrecognized permission-mode clears earlier mode to null (never falls back to "default")
    expect(parseClaudeSnapshot([u1, pm1, uManual, pmUnknown], "claude:s1").mode).toBeNull();
    expect(parseClaudeTranscript([u1, pmUnknown]).mode).toBeNull();
  });

  it("incremental fold does not return noop on standalone permission-mode change and emits a fresh snapshot", async () => {
    const state = createClaudeTranscriptState();
    const u1 = JSON.stringify({
      type: "user",
      uuid: "u1",
      parentUuid: null,
      permissionMode: "default",
      message: { role: "user", content: "hello" },
    });
    const a1 = JSON.stringify({
      type: "assistant",
      uuid: "a1",
      parentUuid: "u1",
      message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] },
    });
    const pmPlan = JSON.stringify({ type: "permission-mode", permissionMode: "plan", sessionId: "s1" });
    const pmPlanRepeat = JSON.stringify({ type: "permission-mode", permissionMode: "plan", sessionId: "s1" });
    const pmUnknown = JSON.stringify({ type: "permission-mode", permissionMode: "dontAsk", sessionId: "s1" });

    expect(foldClaudeTranscriptLinesIncremental(state, [u1, a1], 0).kind).toBe("rebuild");
    expect(state.mode).toBe("default");

    // Standalone Shift+Tab permission-mode record MUST NOT return noop when mode changed.
    const r1 = foldClaudeTranscriptLinesIncremental(state, [pmPlan], 2);
    expect(r1.kind).not.toBe("noop");
    expect(state.mode).toBe("plan");

    // Identical repeated permission-mode is a noop.
    expect(foldClaudeTranscriptLinesIncremental(state, [pmPlanRepeat], 3).kind).toBe("noop");

    // Switching to an unrecognized mode MUST NOT return noop and must clear mode to null.
    const r2 = foldClaudeTranscriptLinesIncremental(state, [pmUnknown], 4);
    expect(r2.kind).not.toBe("noop");
    expect(state.mode).toBeNull();

    // End-to-end file tail check: standalone permission-mode produces a new snapshot extending previous.
    const dir = await makeTempDir();
    const file = join(dir, "s1.jsonl");
    await writeFile(file, `${u1}\n${a1}\n`, "utf8");
    const reader = openClaudeTranscript({ path: file, nativeSessionKey: "s1" });
    try {
      const snap1 = await reader.snapshot();
      expect(snap1.mode).toBe("default");

      await writeFile(file, `${u1}\n${a1}\n${pmPlan}\n`, "utf8");
      const snap2 = await reader.snapshot();
      expect(snap2).not.toBe(snap1);
      expect(snap2.mode).toBe("plan");
      expect(snap2.extendsPrevious(snap1)).toBe(true);

      await writeFile(file, `${u1}\n${a1}\n${pmPlan}\n${pmUnknown}\n`, "utf8");
      const snap3 = await reader.snapshot();
      expect(snap3.mode).toBeNull();
      expect(snap3.extendsPrevious(snap2)).toBe(true);
    } finally {
      reader.close();
    }
  });

  it("keeps mode unknown (undefined) on missing, corrupt, or unreadable Claude transcript files", async () => {
    const dir = await makeTempDir();

    // Missing file -> mode undefined
    const missingReader = openClaudeTranscript({ path: join(dir, "missing.jsonl"), nativeSessionKey: "missing" });
    try {
      const snap = await missingReader.snapshot();
      expect(snap.mode).toBeUndefined();
    } finally {
      missingReader.close();
    }

    // Corrupt JSON lines -> mode undefined
    const corruptFile = join(dir, "corrupt.jsonl");
    await writeFile(corruptFile, "{not valid json\n[1,2,3]\n", "utf8");
    const corruptReader = openClaudeTranscript({ path: corruptFile, nativeSessionKey: "corrupt" });
    try {
      const snap = await corruptReader.snapshot();
      expect(snap.mode).toBeUndefined();
    } finally {
      corruptReader.close();
    }

    // Symlink (unsafe unreadable file) -> mode undefined
    const realTarget = join(dir, "real.jsonl");
    await writeFile(realTarget, `${JSON.stringify({ type: "permission-mode", permissionMode: "plan" })}\n`, "utf8");
    const linkFile = join(dir, "link.jsonl");
    await symlink(realTarget, linkFile);
    const unsafeReader = openClaudeTranscript({ path: linkFile, nativeSessionKey: "link" });
    try {
      const snap = await unsafeReader.snapshot();
      expect(snap.unreadable).toBe("unsafe");
      expect(snap.mode).toBeUndefined();
    } finally {
      unsafeReader.close();
    }
  });
});

describe("Codex live permission mode parsing", () => {
  it("maps the exact 4 policy combinations across string, kebab object, and camelCase object sandbox_policy", () => {
    // 1. read-only
    expect(resolveCodexPermissionMode("on-request", "read-only")).toBe("read-only");
    expect(resolveCodexPermissionMode("on-request", { type: "read-only" }, "user")).toBe("read-only");
    expect(resolveCodexPermissionMode("on-request", { type: "readOnly" }, undefined)).toBe("read-only");

    // 2. auto
    expect(resolveCodexPermissionMode("on-request", "workspace-write")).toBe("auto");
    expect(resolveCodexPermissionMode("on-request", { type: "workspace-write" }, "user")).toBe("auto");
    expect(resolveCodexPermissionMode("on-request", { type: "workspaceWrite" })).toBe("auto");

    // 3. auto-review
    expect(resolveCodexPermissionMode("on-request", "workspace-write", "auto_review")).toBe("auto-review");
    expect(resolveCodexPermissionMode("on-request", { type: "workspace-write" }, "guardian_subagent")).toBe("auto-review");
    expect(resolveCodexPermissionMode("on-request", { type: "workspaceWrite" }, "auto_review")).toBe("auto-review");

    // 4. full-access
    expect(resolveCodexPermissionMode("never", "danger-full-access")).toBe("full-access");
    expect(resolveCodexPermissionMode("never", { type: "danger-full-access" }, "user")).toBe("full-access");
    expect(resolveCodexPermissionMode("never", { type: "dangerFullAccess" })).toBe("full-access");
  });

  it("returns null (never falls back to auto) for unrecognized policy combos, granular approval, externalSandbox, or missing fields", () => {
    const unknownCases: ReadonlyArray<readonly [unknown, unknown, unknown?]> = [
      ["never", { type: "workspace-write" }, "user"],
      ["never", { type: "read-only" }, "user"],
      ["on-request", { type: "danger-full-access" }, "user"],
      ["on-request", { type: "read-only" }, "auto_review"],
      ["never", { type: "danger-full-access" }, "auto_review"],
      ["untrusted", { type: "workspace-write" }, "user"],
      [{ granular: { sandbox_approval: true } }, { type: "workspace-write" }, "user"],
      ["on-request", { type: "externalSandbox" }, "user"],
      ["on-request", undefined, "user"],
      [undefined, { type: "workspace-write" }, "user"],
      ["on-request", { type: "workspace-write" }, "custom_reviewer"],
      ["on-request", { type: "workspace-write" }, null],
    ];
    for (const [approval, sandbox, reviewer] of unknownCases) {
      expect(
        resolveCodexPermissionMode(approval, sandbox, reviewer),
        JSON.stringify({ approval, sandbox, reviewer }),
      ).toBeNull();
    }
  });

  it("parses turn_context in both full and incremental parsers, clearing stale modes on later unrecognized combos", async () => {
    const tcReadOnly = JSON.stringify({
      type: "turn_context",
      payload: {
        model: "gpt-5.4",
        approval_policy: "on-request",
        sandbox_policy: { type: "read-only" },
        approvals_reviewer: "user",
      },
    });
    const tcAutoReview = JSON.stringify({
      type: "turn_context",
      payload: {
        approval_policy: "on-request",
        sandbox_policy: { type: "workspaceWrite" },
        approvals_reviewer: "auto_review",
      },
    });
    const tcModelOnly = JSON.stringify({
      type: "turn_context",
      payload: { model: "gpt-5.4-mini" },
    });
    const tcUnrecognized = JSON.stringify({
      type: "turn_context",
      payload: {
        approval_policy: "never",
        sandbox_policy: { type: "workspace-write" },
        approvals_reviewer: "user",
      },
    });

    expect(parseCodexSnapshot([tcModelOnly], { namespace: "codex:s1" }).mode).toBeUndefined();
    expect(parseCodexSnapshot([tcReadOnly], { namespace: "codex:s1" }).mode).toBe("read-only");
    expect(parseCodexSnapshot([tcReadOnly, tcAutoReview, tcModelOnly], { namespace: "codex:s1" }).mode).toBe("auto-review");
    expect(parseCodexSnapshot([tcReadOnly, tcAutoReview, tcUnrecognized], { namespace: "codex:s1" }).mode).toBeNull();

    // Every record that names a mode counts, even a repeated one: a mode switch waits for a newer record (#589).
    const settings = JSON.stringify({
      type: "event_msg",
      payload: { type: "thread_settings_applied", thread_settings: JSON.parse(tcReadOnly).payload },
    });
    const counted = [tcModelOnly, tcReadOnly, settings, settings, tcAutoReview];
    expect(parseCodexSnapshot(counted, { namespace: "codex:s1" })).toMatchObject({ mode: "auto-review", modeRecords: 4 });
    expect(parseCodexSnapshot([tcModelOnly], { namespace: "codex:s1" }).modeRecords).toBeUndefined();
    const counter = createCodexIncrementalParser({ namespace: "codex:s1" });
    const countState = counter.createState({ path: "/tmp/rollout.jsonl" });
    for (const [index, line] of counted.entries()) counter.fold(countState, [line], index, { path: "/tmp/rollout.jsonl" });
    expect(counter.toSnapshot(countState, { path: "/tmp/rollout.jsonl" })).toMatchObject({ mode: "auto-review", modeRecords: 4 });

    // Incremental parser parity
    const inc = createCodexIncrementalParser({ namespace: "codex:s1" });
    const state = inc.createState({ path: "/tmp/rollout.jsonl" });
    inc.fold(state, [tcReadOnly], 0, { path: "/tmp/rollout.jsonl" });
    expect(inc.toSnapshot(state, { path: "/tmp/rollout.jsonl" }).mode).toBe("read-only");
    inc.fold(state, [tcAutoReview], 1, { path: "/tmp/rollout.jsonl" });
    expect(inc.toSnapshot(state, { path: "/tmp/rollout.jsonl" }).mode).toBe("auto-review");
    inc.fold(state, [tcUnrecognized], 2, { path: "/tmp/rollout.jsonl" });
    expect(inc.toSnapshot(state, { path: "/tmp/rollout.jsonl" }).mode).toBeNull();

    // File-tail incremental update: appending a standalone turn_context refreshes snapshot.mode live.
    const dir = await makeTempDir();
    const liveFile = join(dir, "live-rollout.jsonl");
    await writeFile(liveFile, `${tcReadOnly}\n`, "utf8");
    const liveReader = openCodexTranscript({ path: liveFile, nativeSessionKey: "s-live" });
    try {
      const s1 = await liveReader.snapshot();
      expect(s1.mode).toBe("read-only");
      await writeFile(liveFile, `${tcReadOnly}\n${tcAutoReview}\n`, "utf8");
      const s2 = await liveReader.snapshot();
      expect(s2).not.toBe(s1);
      expect(s2.mode).toBe("auto-review");
      expect(s2.extendsPrevious(s1)).toBe(true);
      await writeFile(liveFile, `${tcReadOnly}\n${tcAutoReview}\n${tcUnrecognized}\n`, "utf8");
      const s3 = await liveReader.snapshot();
      expect(s3.mode).toBeNull();
      expect(s3.extendsPrevious(s2)).toBe(true);
    } finally {
      liveReader.close();
    }

    // Unreadable (symlink) rollout file stays unknown (undefined)
    const target = join(dir, "real-rollout.jsonl");
    await writeFile(target, `${tcReadOnly}\n`, "utf8");
    const link = join(dir, "link-rollout.jsonl");
    await symlink(target, link);
    const reader = openCodexTranscript({ path: link, nativeSessionKey: "s1" });
    try {
      const snap = await reader.snapshot();
      expect(snap.unreadable).toBe("unsafe");
      expect(snap.mode).toBeUndefined();
    } finally {
      reader.close();
    }
  });

  const readOnlyProfile = () => ({
    type: "managed",
    network: "restricted",
    file_system: {
      type: "restricted",
      entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
    },
  });

  const materializedWorkspaceEntries = (cwd: string) => [
    { path: { type: "special" as const, value: { kind: "root" as const } }, access: "read" as const },
    { path: { type: "path" as const, path: cwd }, access: "write" as const },
    { path: { type: "path" as const, path: `${cwd}/.git` }, access: "read" as const, missing_path_behavior: "skip" as const },
    { path: { type: "path" as const, path: `${cwd}/.agents` }, access: "read" as const, missing_path_behavior: "skip" as const },
    { path: { type: "path" as const, path: `${cwd}/.codex` }, access: "read" as const, missing_path_behavior: "skip" as const },
    { path: { type: "path" as const, path: `${cwd}/.aws` }, access: "read" as const, missing_path_behavior: "skip" as const },
    { path: { type: "special" as const, value: { kind: "slash_tmp" as const } }, access: "write" as const },
    { path: { type: "special" as const, value: { kind: "tmpdir" as const } }, access: "write" as const },
  ];

  const materializedWorkspaceProfile = (cwd: string) => ({
    type: "managed",
    network: "restricted",
    file_system: {
      type: "restricted",
      entries: materializedWorkspaceEntries(cwd),
    },
  });

  const templateWorkspaceProfile = () => ({
    type: "managed",
    network: "restricted",
    file_system: {
      type: "restricted",
      entries: [
        { path: { type: "special", value: { kind: "root" } }, access: "read" },
        { path: { type: "special", value: { kind: "project_roots" } }, access: "write" },
        { path: { type: "special", value: { kind: "project_roots", subpath: ".git" } }, access: "read", missing_path_behavior: "skip" },
        { path: { type: "special", value: { kind: "project_roots", subpath: ".agents" } }, access: "read", missing_path_behavior: "skip" },
        { path: { type: "special", value: { kind: "project_roots", subpath: ".codex" } }, access: "read", missing_path_behavior: "skip" },
        { path: { type: "special", value: { kind: "project_roots", subpath: ".aws" } }, access: "read", missing_path_behavior: "skip" },
        { path: { type: "special", value: { kind: "slash_tmp" } }, access: "write" },
        { path: { type: "special", value: { kind: "tmpdir" } }, access: "write" },
      ],
    },
  });

  it("maps Codex >= 0.170 permission_profile across all 4 modes (with/without active_permission_profile, materialized & template)", () => {
    // No policy/profile fields -> undefined (untouched)
    expect(resolveCodexPermissionFromRecord({ model: "gpt-5.4", cwd: "/work/app" })).toBeUndefined();

    // 1. read-only (CLI -s launch omits active_permission_profile; profile launch includes ":read-only")
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: readOnlyProfile(),
        cwd: "/work/app",
      }),
    ).toBe("read-only");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        permission_profile: readOnlyProfile(),
        active_permission_profile: { id: ":read-only" },
      }),
    ).toBe("read-only");

    // 2. auto (materialized, reordered entries, trailing slash cwd, unmaterialized template, with/without :workspace)
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: materializedWorkspaceProfile("/work/app"),
        cwd: "/work/app",
      }),
    ).toBe("auto");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: {
          type: "managed",
          network: "restricted",
          file_system: {
            type: "restricted",
            // 0.177.4 lists the protected `.codex` folder twice (#589).
            entries: [...materializedWorkspaceEntries("/work/app"), materializedWorkspaceEntries("/work/app").find((e) => e.path.path === "/work/app/.codex")].reverse(),
          },
        },
        active_permission_profile: { id: ":workspace" },
        cwd: "/work/app/",
      }),
    ).toBe("auto");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        permission_profile: templateWorkspaceProfile(),
        active_permission_profile: { id: ":workspace" },
      }),
    ).toBe("auto");

    // 3. auto-review ("auto_review" and legacy "guardian_subagent", materialized & template)
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "auto_review",
        permission_profile: materializedWorkspaceProfile("/work/app"),
        cwd: "/work/app",
      }),
    ).toBe("auto-review");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "guardian_subagent",
        permission_profile: templateWorkspaceProfile(),
        active_permission_profile: { id: ":workspace" },
      }),
    ).toBe("auto-review");

    // 4. full-access (PermissionProfile::Disabled, with/without :danger-full-access)
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "never",
        approvals_reviewer: "user",
        permission_profile: { type: "disabled" },
      }),
    ).toBe("full-access");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "never",
        permission_profile: { type: "disabled" },
        active_permission_profile: { id: ":danger-full-access" },
      }),
    ).toBe("full-access");

    // cwd normalization edge cases: root "/" and Windows backslash paths with trailing separator
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: {
          type: "managed",
          network: "restricted",
          file_system: {
            type: "restricted",
            entries: [
              { path: { type: "special", value: { kind: "root" } }, access: "read" },
              { path: { type: "path", path: "/" }, access: "write" },
              { path: { type: "path", path: "/.git" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "/.agents" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "/.codex" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "/.aws" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "special", value: { kind: "slash_tmp" } }, access: "write" },
              { path: { type: "special", value: { kind: "tmpdir" } }, access: "write" },
            ],
          },
        },
        cwd: "/",
      }),
    ).toBe("auto");
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: {
          type: "managed",
          network: "restricted",
          file_system: {
            type: "restricted",
            entries: [
              { path: { type: "special", value: { kind: "root" } }, access: "read" },
              { path: { type: "path", path: "C:\\work\\app" }, access: "write" },
              { path: { type: "path", path: "C:\\work\\app\\.git" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "C:\\work\\app\\.agents" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "C:\\work\\app\\.codex" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "path", path: "C:\\work\\app\\.aws" }, access: "read", missing_path_behavior: "skip" },
              { path: { type: "special", value: { kind: "slash_tmp" } }, access: "write" },
              { path: { type: "special", value: { kind: "tmpdir" } }, access: "write" },
            ],
          },
        },
        cwd: "C:\\work\\app\\",
      }),
    ).toBe("auto");

    // Legacy workspace-write with explicit default falsy/empty optional fields
    expect(
      resolveCodexPermissionFromRecord({
        approval_policy: "on-request",
        sandbox_policy: {
          type: "workspace-write",
          network_access: false,
          writable_roots: [],
          exclude_tmpdir_env_var: false,
          exclude_slash_tmp: false,
        },
      }),
    ).toBe("auto");
  });

  it("fails closed to null for all Codex >= 0.170 and legacy customization / mismatch edge cases", () => {
    const cwd = "/work/app";
    const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      // 1. Custom profile id, extends, or active_permission_profile mismatch
      [
        "custom active_permission_profile id",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: "my-custom" },
          cwd,
        },
      ],
      [
        "active_permission_profile with extends",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":workspace", extends: ":read-only" },
          cwd,
        },
      ],
      [
        "active_permission_profile disagrees with permission_profile",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":read-only" },
          cwd,
        },
      ],
      [
        "active_permission_profile :workspace with extra writable root",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [...materializedWorkspaceEntries(cwd), { path: { type: "path", path: "/extra" }, access: "write" }],
            },
          },
          active_permission_profile: { id: ":workspace" },
          cwd,
        },
      ],

      // 2. Network enabled (new & legacy)
      [
        "read-only with network enabled",
        {
          approval_policy: "on-request",
          permission_profile: { ...readOnlyProfile(), network: "enabled" },
          cwd,
        },
      ],
      [
        "workspace-write with network enabled",
        {
          approval_policy: "on-request",
          permission_profile: { ...materializedWorkspaceProfile(cwd), network: "enabled" },
          cwd,
        },
      ],
      [
        "legacy read-only with network_access: true",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "read-only", network_access: true },
        },
      ],
      [
        "legacy workspace-write with network_access: true",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write", network_access: true },
        },
      ],

      // 3. Extra writable roots, mismatched cwd, or tmp exclusions (new & legacy)
      [
        "materialized write path does not match cwd",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile("/other/dir"),
          cwd,
        },
      ],
      [
        "workspace-write missing slash_tmp",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).filter(
                (e) => !(e.path.type === "special" && e.path.value.kind === "slash_tmp"),
              ),
            },
          },
          cwd,
        },
      ],
      [
        "legacy workspace-write with writable_roots",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write", writable_roots: ["/extra"] },
        },
      ],
      [
        "legacy workspace-write with exclude_slash_tmp",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write", exclude_slash_tmp: true },
        },
      ],
      [
        "legacy workspace-write with exclude_tmpdir_env_var",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write", exclude_tmpdir_env_var: true },
        },
      ],

      // 4. Deny rules, globs, glob_scan_max_depth, missing carveouts, special kinds, legacy file_system_sandbox_policy
      [
        "deny entry in workspace-write",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "path" && e.path.path === `${cwd}/.aws` ? { ...e, access: "deny" } : e,
              ),
            },
          },
          cwd,
        },
      ],
      [
        "glob_pattern entry",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "glob_pattern", pattern: "**/*.env" }, access: "read" }],
            },
          },
          cwd,
        },
      ],
      [
        "glob_scan_max_depth set",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
              glob_scan_max_depth: 4,
            },
          },
        },
      ],
      [
        "missing protected .git carveout",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).filter(
                (e) => !(e.path.type === "path" && e.path.path === `${cwd}/.git`),
              ),
            },
          },
          cwd,
        },
      ],
      [
        "protected carveout without missing_path_behavior skip",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "path" && e.path.path === `${cwd}/.codex` ? { path: e.path, access: "read" } : e,
              ),
            },
          },
          cwd,
        },
      ],
      [
        "mixed materialized and template entries",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [
                ...materializedWorkspaceEntries(cwd).filter((e) => !(e.path.type === "path" && e.path.path === cwd)),
                { path: { type: "special", value: { kind: "project_roots" } }, access: "write" },
              ],
            },
          },
          cwd,
        },
      ],
      [
        "special minimal path",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "minimal" } }, access: "read" }],
            },
          },
        },
      ],
      [
        "legacy record with file_system_sandbox_policy",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write" },
          file_system_sandbox_policy: { type: "restricted", entries: [] },
        },
      ],
      [
        "legacy record with active_permission_profile but no permission_profile",
        {
          approval_policy: "on-request",
          sandbox_policy: { type: "workspace-write" },
          active_permission_profile: { id: ":workspace" },
        },
      ],

      // 5. External permission_profile
      [
        "external permission_profile",
        {
          approval_policy: "on-request",
          permission_profile: { type: "external", network: "restricted" },
        },
      ],

      // 6. Managed with unrestricted file_system (not disabled)
      [
        "managed unrestricted file_system",
        {
          approval_policy: "never",
          permission_profile: {
            type: "managed",
            network: "enabled",
            file_system: { type: "unrestricted" },
          },
        },
      ],

      // 7. Other approval_policy values
      [
        "untrusted approval_policy with permission_profile",
        {
          approval_policy: "untrusted",
          permission_profile: materializedWorkspaceProfile(cwd),
          cwd,
        },
      ],
      [
        "granular approval_policy with permission_profile",
        {
          approval_policy: { granular: { sandbox_approval: true } },
          permission_profile: materializedWorkspaceProfile(cwd),
          cwd,
        },
      ],

      // 8. Mismatched combos
      [
        "never + read-only profile",
        {
          approval_policy: "never",
          permission_profile: readOnlyProfile(),
        },
      ],
      [
        "on-request + disabled profile",
        {
          approval_policy: "on-request",
          permission_profile: { type: "disabled" },
        },
      ],
      [
        "auto_review + read-only profile",
        {
          approval_policy: "on-request",
          approvals_reviewer: "auto_review",
          permission_profile: readOnlyProfile(),
        },
      ],
      [
        "auto_review + disabled profile",
        {
          approval_policy: "never",
          approvals_reviewer: "auto_review",
          permission_profile: { type: "disabled" },
        },
      ],

      // 9. Materialized workspace-write without cwd
      [
        "materialized workspace-write without cwd",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
        },
      ],

      // 10. Unknown/malformed permission_profile MUST NOT fall back to legacy compat sandbox_policy
      [
        "unknown permission_profile ignores compat sandbox_policy",
        {
          approval_policy: "on-request",
          permission_profile: { type: "future_variant" },
          sandbox_policy: { type: "workspace-write" },
          cwd,
        },
      ],
      [
        "external permission_profile ignores compat sandbox_policy fallback",
        {
          approval_policy: "on-request",
          permission_profile: { type: "external", network: "restricted" },
          sandbox_policy: { type: "workspace-write" },
          cwd,
        },
      ],
      [
        "null permission_profile ignores compat sandbox_policy",
        {
          approval_policy: "on-request",
          permission_profile: null,
          sandbox_policy: { type: "read-only" },
        },
      ],

      // 11. Unexpected keys on special.value and subpath on non-project_roots specials
      [
        "unexpected extra key on special root",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "root", extra: true } }, access: "read" }],
            },
          },
        },
      ],
      [
        "unexpected key on special project_roots",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: templateWorkspaceProfile().file_system.entries.map((e) =>
                e.path.value.kind === "project_roots" && !("subpath" in e.path.value)
                  ? { ...e, path: { type: "special", value: { kind: "project_roots", exclude: [".env"] } } }
                  : e,
              ),
            },
          },
        },
      ],
      [
        "subpath on special root",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "root", subpath: ".git" } }, access: "read" }],
            },
          },
        },
      ],
      [
        "subpath on special slash_tmp",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "special" && e.path.value.kind === "slash_tmp"
                  ? { ...e, path: { type: "special", value: { kind: "slash_tmp", subpath: "sub" } } }
                  : e,
              ),
            },
          },
          cwd,
        },
      ],
      [
        "subpath on special tmpdir",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "special" && e.path.value.kind === "tmpdir"
                  ? { ...e, path: { type: "special", value: { kind: "tmpdir", subpath: "sub" } } }
                  : e,
              ),
            },
          },
          cwd,
        },
      ],

      // 12. Duplicate entries in file_system.entries
      [
        "8 entries with duplicate root:read replacing .aws",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "path" && e.path.path === `${cwd}/.aws`
                  ? { path: { type: "special", value: { kind: "root" } }, access: "read" }
                  : e,
              ),
            },
          },
          cwd,
        },
      ],
      [
        "2 duplicate root:read entries",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [
                { path: { type: "special", value: { kind: "root" } }, access: "read" },
                { path: { type: "special", value: { kind: "root" } }, access: "read" },
              ],
            },
          },
        },
      ],

      // 13. missing_path_behavior: "skip" on non-carveout entries
      [
        "read-only root with missing_path_behavior skip",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [
                { path: { type: "special", value: { kind: "root" } }, access: "read", missing_path_behavior: "skip" },
              ],
            },
          },
        },
      ],
      [
        "workspace cwd write with missing_path_behavior skip",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "path" && e.path.path === cwd ? { ...e, missing_path_behavior: "skip" } : e,
              ),
            },
          },
          cwd,
        },
      ],
      [
        "workspace slash_tmp write with missing_path_behavior skip",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: materializedWorkspaceEntries(cwd).map((e) =>
                e.path.type === "special" && e.path.value.kind === "slash_tmp"
                  ? { ...e, missing_path_behavior: "skip" }
                  : e,
              ),
            },
          },
          cwd,
        },
      ],

      // 14. glob_scan_max_depth 0 and null
      [
        "glob_scan_max_depth 0",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
              glob_scan_max_depth: 0,
            },
          },
        },
      ],
      [
        "glob_scan_max_depth null",
        {
          approval_policy: "on-request",
          permission_profile: {
            type: "managed",
            network: "restricted",
            file_system: {
              type: "restricted",
              entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
              glob_scan_max_depth: null,
            },
          },
        },
      ],

      // 15. active_permission_profile null / extends empty or null
      [
        "active_permission_profile null",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: null,
          cwd,
        },
      ],
      [
        "active_permission_profile extends empty string",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":workspace", extends: "" },
          cwd,
        },
      ],
      [
        "active_permission_profile extends null",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":workspace", extends: null },
          cwd,
        },
      ],

      // 16. Whitespace cwd for materialized workspace-write
      [
        "materialized workspace-write with whitespace cwd",
        {
          approval_policy: "on-request",
          permission_profile: materializedWorkspaceProfile(cwd),
          cwd: "   ",
        },
      ],

      // 17. Standalone approvals_reviewer without other policy fields clears to null
      [
        "standalone approvals_reviewer auto_review",
        {
          approvals_reviewer: "auto_review",
        },
      ],
      [
        "standalone approvals_reviewer null",
        {
          approvals_reviewer: null,
        },
      ],
    ];

    for (const [label, payload] of cases) {
      expect(resolveCodexPermissionFromRecord(payload), label).toBeNull();
    }
  });

  it("parses Codex >= 0.170 turn_context and event_msg thread_settings_applied identically across full, incremental, and file-tail parsers", async () => {
    const cwd = "/work/repo";
    // Real >= 0.170 turn_context carries both authoritative permission_profile and compat sandbox_policy.
    const tcReadOnly = JSON.stringify({
      type: "turn_context",
      payload: {
        model: "gpt-5.4",
        cwd,
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: readOnlyProfile(),
        sandbox_policy: { type: "read-only" },
      },
    });
    // Live TUI /permissions switch emits event_msg thread_settings_applied with NO sandbox_policy at all.
    const tsaAuto = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: {
          model: "gpt-5.4",
          cwd,
          approval_policy: "on-request",
          approvals_reviewer: "user",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":workspace" },
        },
      },
    });
    // Model/effort-only thread_settings_applied leaves existing mode untouched.
    const tsaModelOnly = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: {
          model: "gpt-5.4-mini",
          reasoning_effort: "high",
        },
      },
    });
    const tsaAutoReview = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: {
          cwd,
          approval_policy: "on-request",
          approvals_reviewer: "auto_review",
          permission_profile: materializedWorkspaceProfile(cwd),
          active_permission_profile: { id: ":workspace" },
        },
      },
    });
    const tsaFullAccess = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: {
          cwd,
          approval_policy: "never",
          approvals_reviewer: "user",
          permission_profile: { type: "disabled" },
          active_permission_profile: { id: ":danger-full-access" },
        },
      },
    });
    // Customized profile with compat sandbox_policy MUST clear stale mode to null.
    const tcCustomized = JSON.stringify({
      type: "turn_context",
      payload: {
        cwd,
        approval_policy: "on-request",
        approvals_reviewer: "user",
        permission_profile: { ...materializedWorkspaceProfile(cwd), network: "enabled" },
        sandbox_policy: { type: "workspace-write" },
      },
    });

    const steps: ReadonlyArray<readonly [string, string | null | undefined]> = [
      [tsaModelOnly, undefined],
      [tcReadOnly, "read-only"],
      [tsaAuto, "auto"],
      [tsaModelOnly, "auto"],
      [tsaAutoReview, "auto-review"],
      [tsaFullAccess, "full-access"],
      [tcCustomized, null],
    ];

    // Full parser vs incremental parser parity at every step
    const inc = createCodexIncrementalParser({ namespace: "codex:s0170" });
    const state = inc.createState({ path: "/tmp/rollout-0170.jsonl" });
    const accumulated: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const [line, expectedMode] = steps[i]!;
      accumulated.push(line);
      const fullSnap = parseCodexSnapshot(accumulated, { namespace: "codex:s0170" });
      inc.fold(state, [line], i, { path: "/tmp/rollout-0170.jsonl" });
      const incSnap = inc.toSnapshot(state, { path: "/tmp/rollout-0170.jsonl" });
      expect(fullSnap.mode, `step ${i} full`).toBe(expectedMode);
      expect(incSnap.mode, `step ${i} incremental`).toBe(expectedMode);
    }

    // Live file-tail check: appending standalone thread_settings_applied refreshes snapshot.mode live
    const dir = await makeTempDir();
    const rolloutFile = join(dir, "rollout-0170-live.jsonl");
    await writeFile(rolloutFile, `${tcReadOnly}\n`, "utf8");
    const liveReader = openCodexTranscript({ path: rolloutFile, nativeSessionKey: "s-0170-live" });
    try {
      const s1 = await liveReader.snapshot();
      expect(s1.mode).toBe("read-only");

      await writeFile(rolloutFile, `${tcReadOnly}\n${tsaAuto}\n`, "utf8");
      const s2 = await liveReader.snapshot();
      expect(s2).not.toBe(s1);
      expect(s2.mode).toBe("auto");
      expect(s2.extendsPrevious(s1)).toBe(true);

      await writeFile(rolloutFile, `${tcReadOnly}\n${tsaAuto}\n${tsaFullAccess}\n`, "utf8");
      const s3 = await liveReader.snapshot();
      expect(s3.mode).toBe("full-access");
      expect(s3.extendsPrevious(s2)).toBe(true);

      await writeFile(rolloutFile, `${tcReadOnly}\n${tsaAuto}\n${tsaFullAccess}\n${tcCustomized}\n`, "utf8");
      const s4 = await liveReader.snapshot();
      expect(s4.mode).toBeNull();
      expect(s4.extendsPrevious(s3)).toBe(true);
    } finally {
      liveReader.close();
    }
  });
});

describe("ConfigController mode seeding, precedence, and live updates", () => {
  function createSessionHarness(options: { launchMode?: boolean; initialSnapshotMode?: string | null } = {}) {
    const agent = makeAgent();
    const store = new FakeTranscript();
    store.mode = options.initialSnapshotMode;
    const adapter = makeFakeAdapter(store, { permissionModes: CLAUDE_PERMISSION_MODES });
    const events: ProviderEvent[] = [];
    const binding = options.launchMode ? pendingBinding(adapter, "/work") : bindingOf(agent, adapter);
    const session = new MuxHarnessSession("s-mode", binding, {
      adapter,
      listAgents: async () => [agent],
      launch: async () => ({
        terminalId: agent.terminal_id,
        paneId: agent.pane_id,
        tabId: agent.tab_id,
        workspaceId: agent.workspace_id,
        createdWorkspace: false,
        agentName: agent.name ?? "demo",
        sessionRef: agent.agent_session ?? null,
        cwd: "/work",
      }),
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/fake",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return {};
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
    });
    sessions.push(session);
    return { session, store, events };
  }

  it("seeds launch mode on create before turn 1, overrides on conflicting evidence, and clears on null evidence", async () => {
    const { session, store, events } = createSessionHarness({ launchMode: true });
    await session.create({ ...BASE_CONFIG, mode: "plan" }, "skip");

    // Turn 0: no transcript records yet, launch seed emits mode: "plan" even without model/thinking.
    expect(configs(events)).toHaveLength(1);
    expect(configs(events)[0]).toMatchObject({
      mode: "plan",
      modes: CLAUDE_PERMISSION_MODES.modes,
    });
    expect(session.config.effectiveConfig().mode).toBe("plan");

    // Conflicting transcript evidence overrides seeded launch mode and updates muxOrigin.mode.
    store.mode = "auto";
    await session.live.reconcile();
    expect(configs(events)).toHaveLength(2);
    expect(configs(events)[1]).toMatchObject({
      mode: "auto",
      providerOptions: {
        [MUX_ORIGIN_OPTION]: expect.objectContaining({ mode: "auto" }),
      },
    });
    expect(session.config.effectiveConfig().mode).toBe("auto");

    // Duplicate same mode does not emit again.
    await session.live.reconcile();
    expect(configs(events)).toHaveLength(2);

    // Unrecognized transcript mode (null) clears live mode and emits session.config with mode omitted.
    store.mode = null;
    await session.live.reconcile();
    expect(configs(events)).toHaveLength(3);
    expect(configs(events)[2]).not.toHaveProperty("mode");
    expect(session.config.effectiveConfig().mode).toBeUndefined();
    expect(configs(events)[2]?.providerOptions?.[MUX_ORIGIN_OPTION]).not.toHaveProperty("mode");
  });

  it("clears launch seed immediately if initial transcript already records an unrecognized mode (null)", async () => {
    const { session, events } = createSessionHarness({ launchMode: true, initialSnapshotMode: null });
    await session.create({ ...BASE_CONFIG, mode: "plan" }, "skip");

    // Only the providerOptions patch (muxOrigin without mode) is emitted; mode is omitted.
    for (const cfg of configs(events)) {
      expect(cfg).not.toHaveProperty("mode");
    }
    expect(session.config.effectiveConfig().mode).toBeUndefined();
  });

  it("keeps attached (bound) sessions unknown without transcript evidence (never seeds default or config.mode)", async () => {
    const { session, store, events } = createSessionHarness({ launchMode: false });
    await session.bind({ ...BASE_CONFIG, mode: "default" });

    // Attached session with no mode in transcript MUST stay unknown (never emit "default").
    for (const cfg of configs(events)) {
      expect(cfg).not.toHaveProperty("mode");
    }
    expect(session.config.effectiveConfig().mode).toBeUndefined();

    // Live terminal mode change surfaces via transcript even with no model/thinking change.
    store.mode = "acceptEdits";
    await session.live.reconcile();
    expect(configs(events).at(-1)).toMatchObject({ mode: "acceptEdits" });
    expect(session.config.effectiveConfig().mode).toBe("acceptEdits");

    // Subsequent switch to bypassPermissions updates live.
    store.mode = "bypassPermissions";
    await session.live.reconcile();
    expect(configs(events).at(-1)).toMatchObject({ mode: "bypassPermissions" });
    expect(session.config.effectiveConfig().mode).toBe("bypassPermissions");
  });

  it("keeps reopened sessions unknown when transcript has no mode record (never seeds stale config.mode)", async () => {
    const { session, events } = createSessionHarness({ launchMode: false });
    await session.open({ ...BASE_CONFIG, mode: "plan" }, "replay");
    for (const cfg of configs(events)) {
      expect(cfg).not.toHaveProperty("mode");
    }
    expect(session.config.effectiveConfig().mode).toBeUndefined();
  });

  it("verifies CODEX_PERMISSION_MODES catalog stays wired alongside live Codex mode updates", async () => {
    const agent = makeAgent();
    const store = new FakeTranscript();
    store.mode = "auto-review";
    const adapter = makeFakeAdapter(store, { permissionModes: CODEX_PERMISSION_MODES });
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-codex-mode", bindingOf(agent, adapter), {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/fake",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return {};
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(ProviderEventSchema.parse(event)),
    });
    sessions.push(session);
    await session.bind(BASE_CONFIG);
    expect(configs(events).at(-1)).toMatchObject({
      mode: "auto-review",
      modes: CODEX_PERMISSION_MODES.modes,
    });
  });
});
