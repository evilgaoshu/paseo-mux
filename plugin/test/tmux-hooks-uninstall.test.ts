import { execFileSync, spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as runInstallTmuxHooks } from "../scripts/install-tmux-hooks.mjs";
import { main as runInstallPiCompanion } from "../scripts/install-pi-companion.mjs";
import { main as runUninstallHooks } from "../scripts/uninstall-hooks.mjs";
import { buildChainedStatusLineCommand } from "../server/statusline-chain.mjs";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "paseo-mux-uninstall-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("install-tmux-hooks & unified uninstall-hooks round-trip cleanup", () => {
  it("restores exact pre-install JSON, preserves 0600 mode, removes generated files & state dirs cleanly", async () => {
    const fakeHome = join(dir, "home");
    const claudeDir = join(fakeHome, ".claude");
    const codexDir = join(fakeHome, ".codex");
    const agyDir = join(fakeHome, ".gemini", "config");
    const piDir = join(fakeHome, ".pi", "agent");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    // Pre-existing Claude settings with mode 0600 and no `hooks` key at all.
    const originalClaudeSettings = {
      env: { EXAMPLE_KEY: "secret-value" },
      model: "claude-opus-4-6",
      theme: "dark",
    };
    const claudeSettingsPath = join(claudeDir, "settings.json");
    await writeFile(claudeSettingsPath, JSON.stringify(originalClaudeSettings, null, 2) + "\n", { mode: 0o600 });
    await chmod(claudeSettingsPath, 0o600);

    // Install tmux/herdr-core hooks + Pi input companion
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);
    expect(runInstallPiCompanion(["--optional"], {}, fakeHome)).toBe(0);

    // Verify 0600 mode preserved after install
    expect((await stat(claudeSettingsPath)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(claudeDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(true);
    const claudeStatusLinePath = join(claudeDir, "hooks", "paseo-mux-claude-statusline.sh");
    expect(existsSync(claudeStatusLinePath)).toBe(true);
    expect(JSON.parse(await readFile(claudeSettingsPath, "utf8")).statusLine).toEqual({
      type: "command",
      command: claudeStatusLinePath,
    });
    expect(existsSync(join(codexDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(true);
    expect(existsSync(join(codexDir, "hooks.json"))).toBe(true);
    expect(existsSync(join(agyDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(true);
    expect(existsSync(join(agyDir, "hooks.json"))).toBe(true);
    expect(existsSync(join(piDir, "extensions", "paseo-mux-tmux-session.ts"))).toBe(true);
    expect(existsSync(join(piDir, "extensions", "paseo-mux-pi-input.ts"))).toBe(true);

    // Execute the installed Claude statusLine hook with stdin JSON and verify atomic 0600 cache write
    const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
    const statusLineOut = execFileSync(claudeStatusLinePath, [], {
      env: { ...process.env, HOME: fakeHome, XDG_STATE_HOME: join(fakeHome, ".local", "state") },
      input: JSON.stringify({
        model: { display_name: "Opus 4.6" },
        rate_limits: {
          five_hour: { used_percentage: 28, resets_at: 1796560000 },
          seven_day: { used_percentage: 41.5, resets_at: 1797100000 },
        },
      }),
      encoding: "utf8",
    });
    expect(statusLineOut).toBe("");
    const claudeQuotaPath = join(stateBase, "claude-quota.json");
    expect(existsSync(claudeQuotaPath)).toBe(true);
    expect((await stat(claudeQuotaPath)).mode & 0o777).toBe(0o600);
    const parsedQuota = JSON.parse(await readFile(claudeQuotaPath, "utf8"));
    expect(parsedQuota.fiveHour).toEqual({ usedPercent: 28, resetsAt: 1796560000 * 1000 });
    expect(parsedQuota.weekly).toEqual({ usedPercent: 41.5, resetsAt: 1797100000 * 1000 });
    expect(typeof parsedQuota.updatedAt).toBe("string");

    // Populate runtime state dirs under ~/.local/state/paseo-mux/* with known file patterns
    const knownStateFixtures: Array<[string, string]> = [
      ["hc-sessions", "addr-t1.json"],
      ["tmux-sessions", "pane-1.json"],
      ["rex-sessions", "block-b1.json"],
      ["hooks", "pane-2.json"],
      ["attachments", "12345678-1234-4234-8234-1234567890ab.png"],
    ];
    for (const [sub, fileName] of knownStateFixtures) {
      await mkdir(join(stateBase, sub), { recursive: true });
      await writeFile(join(stateBase, sub, fileName), '{"ok":true}\n');
    }
    const agyQuotaPath = join(stateBase, "agy-quota.json");
    await writeFile(agyQuotaPath, '{"updatedAt":"2026-01-01T00:00:00Z"}\n');

    // Dry-run uninstall touches NOTHING
    expect(runUninstallHooks(["--dry-run"], {}, fakeHome)).toBe(0);
    expect(existsSync(join(claudeDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(true);
    expect(existsSync(claudeStatusLinePath)).toBe(true);
    expect(existsSync(claudeQuotaPath)).toBe(true);
    expect(existsSync(agyQuotaPath)).toBe(true);
    expect(existsSync(join(piDir, "extensions", "paseo-mux-pi-input.ts"))).toBe(true);
    expect(existsSync(join(stateBase, "hc-sessions", "addr-t1.json"))).toBe(true);
    expect(existsSync(join(stateBase, "attachments", "12345678-1234-4234-8234-1234567890ab.png"))).toBe(true);

    // Real unified uninstall
    expect(runUninstallHooks([], {}, fakeHome)).toBe(0);

    // Exact pre-install Claude settings restored (no dangling `"hooks": {}` or `statusLine`) & 0600 preserved
    expect(JSON.parse(await readFile(claudeSettingsPath, "utf8"))).toEqual(originalClaudeSettings);
    expect((await stat(claudeSettingsPath)).mode & 0o777).toBe(0o600);

    // Dedicated hooks.json files that had no pre-existing entries are removed cleanly
    expect(existsSync(join(codexDir, "hooks.json"))).toBe(false);
    expect(existsSync(join(agyDir, "hooks.json"))).toBe(false);

    // All generated scripts, extensions, empty subdirs, quota caches, attachments, and state dirs removed
    expect(existsSync(claudeStatusLinePath)).toBe(false);
    expect(existsSync(claudeQuotaPath)).toBe(false);
    expect(existsSync(agyQuotaPath)).toBe(false);
    expect(existsSync(join(claudeDir, "hooks"))).toBe(false);
    expect(existsSync(join(codexDir, "hooks"))).toBe(false);
    expect(existsSync(join(agyDir, "hooks"))).toBe(false);
    expect(existsSync(join(piDir, "extensions"))).toBe(false);
    expect(existsSync(stateBase)).toBe(false);
  });

  it("preserves pre-existing user hooks in all configs and refuses to delete foreign files or symlinked state dirs", async () => {
    const fakeHome = join(dir, "home-preserve");
    const claudeDir = join(fakeHome, ".claude");
    const codexDir = join(fakeHome, ".codex");
    const agyDir = join(fakeHome, ".gemini", "config");
    const piDir = join(fakeHome, ".pi", "agent");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    await mkdir(join(piDir, "extensions"), { recursive: true });

    const preClaude = {
      model: "opus",
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/user-claude-hook" }] }],
        Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop-hook" }] }],
      },
    };
    const preCodex = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-codex-hook" }] }],
      },
    };
    const preAgy = {
      "my-custom-hook": { event: "PreInvocation", command: "/usr/local/bin/user-agy-hook" },
    };

    await writeFile(join(claudeDir, "settings.json"), JSON.stringify(preClaude, null, 2) + "\n");
    await writeFile(join(codexDir, "hooks.json"), JSON.stringify(preCodex, null, 2) + "\n");
    await writeFile(join(agyDir, "hooks.json"), JSON.stringify(preAgy, null, 2) + "\n");

    // Foreign extension + foreign companion without our marker
    const userExt = join(piDir, "extensions", "user-custom.ts");
    const foreignCompanion = join(piDir, "extensions", "paseo-mux-pi-input.ts");
    await writeFile(userExt, "// user extension\n");
    await writeFile(foreignCompanion, "// NOT paseo-mux companion\n");

    // Install tmux/hc hooks
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);

    // Symlinked hc-sessions dir pointing outside must NOT be deleted recursively
    const outsideDir = join(dir, "outside-precious");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "keep.txt"), "precious");
    const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
    await mkdir(stateBase, { recursive: true });
    await symlink(outsideDir, join(stateBase, "hc-sessions"));

    // Uninstall (--optional tolerates refusal to delete foreign Pi companion)
    expect(runUninstallHooks(["--optional"], {}, fakeHome)).toBe(0);

    // All pre-existing user hooks preserved identically
    expect(JSON.parse(await readFile(join(claudeDir, "settings.json"), "utf8"))).toEqual(preClaude);
    expect(JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8"))).toEqual(preCodex);
    expect(JSON.parse(await readFile(join(agyDir, "hooks.json"), "utf8"))).toEqual(preAgy);

    // Our Pi tmux extension removed, foreign files untouched
    expect(existsSync(join(piDir, "extensions", "paseo-mux-tmux-session.ts"))).toBe(false);
    expect(await readFile(userExt, "utf8")).toBe("// user extension\n");
    expect(await readFile(foreignCompanion, "utf8")).toBe("// NOT paseo-mux companion\n");

    // Symlinked state dir was skipped and outside directory untouched
    expect((await lstat(join(stateBase, "hc-sessions"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(outsideDir, "keep.txt"), "utf8")).toBe("precious");
  });

  it("chains a custom user Claude statusLine (same stdin, output and exit code), restores it on uninstall, and refuses symlinked claude-quota.json", async () => {
    const fakeHome = join(dir, "home-custom-statusline");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(claudeDir, { recursive: true });

    // The user's own statusLine: a path with a space and a single quote, reading all of stdin.
    const customScript = join(fakeHome, "it's my statusline.sh");
    await writeFile(customScript, '#!/bin/sh\nprintf "custom %s bytes" "$(wc -c | tr -d " ")"\nexit 3\n', { mode: 0o755 });
    const customCommand = `/bin/sh '${customScript.replaceAll("'", "'\\''")}'`;
    const customStatusLine = { type: "command", command: customCommand, padding: 1 };
    const preClaude = {
      model: "claude-opus-4-6",
      statusLine: customStatusLine,
    };
    const settingsPath = join(claudeDir, "settings.json");
    await writeFile(settingsPath, JSON.stringify(preClaude, null, 2) + "\n", { mode: 0o600 });
    await chmod(settingsPath, 0o600);

    // Install chains the custom command behind our script and keeps the other statusLine keys.
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);
    const slPath = join(claudeDir, "hooks", "paseo-mux-claude-statusline.sh");
    expect(existsSync(slPath)).toBe(true);
    const afterInstall = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(afterInstall.statusLine).toEqual({ ...customStatusLine, command: buildChainedStatusLineCommand(slPath, customCommand) });
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);

    // Running the configured command the way Claude does gives the custom output and exit code, and records quota.
    const input = `${JSON.stringify({ rate_limits: { five_hour: { used_percentage: 12, resets_at: 4102444800 } } })}\n\n`;
    const env = { ...process.env, HOME: fakeHome, XDG_STATE_HOME: join(fakeHome, ".local", "state") };
    const run = (command: string) => spawnSync("/bin/sh", ["-c", command], { env, input, encoding: "utf8" });
    const direct = run(customCommand);
    const chained = run(afterInstall.statusLine.command);
    expect(direct.stdout).toBe(`custom ${Buffer.byteLength(input)} bytes`);
    expect(chained.stdout).toBe(direct.stdout);
    expect(chained.status).toBe(3);
    const quota = JSON.parse(await readFile(join(fakeHome, ".local", "state", "paseo-mux", "claude-quota.json"), "utf8"));
    expect(quota.fiveHour).toEqual({ usedPercent: 12, resetsAt: 4102444800 * 1000 });

    // Reinstall is idempotent: no double chaining.
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);
    expect(JSON.parse(await readFile(settingsPath, "utf8")).statusLine).toEqual(afterInstall.statusLine);
    await rm(join(fakeHome, ".local"), { recursive: true, force: true });

    // Symlinked claude-quota.json must be skipped on uninstall
    const outsideFile = join(dir, "outside-quota.json");
    await writeFile(outsideFile, '{"precious":true}\n');
    const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
    await mkdir(stateBase, { recursive: true });
    await symlink(outsideFile, join(stateBase, "claude-quota.json"));

    // Uninstall restores the exact custom statusLine and leaves the outside symlink target untouched
    expect(runUninstallHooks(["--optional"], {}, fakeHome)).toBe(0);
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual(preClaude);
    expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
    expect((await lstat(join(stateBase, "claude-quota.json"))).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideFile, "utf8")).toBe('{"precious":true}\n');
  });

  it("CLI uninstall preserves unrelated files in STATE_DIR, refuses $HOME//tmp, and never overwrites symlinked configs", async () => {
    const fakeHome = join(dir, "home-guardrails");
    const claudeDir = join(fakeHome, ".claude");
    const codexDir = join(fakeHome, ".codex");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    // Symlinked Claude settings.json (Nix/Stow managed)
    const managedTarget = join(dir, "nix-settings.json");
    const managedContent = JSON.stringify({
      theme: "dark",
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: join(claudeDir, "hooks", "paseo-mux-tmux-session.sh") }] }],
      },
    }, null, 2) + "\n";
    await writeFile(managedTarget, managedContent);
    const claudeSettings = join(claudeDir, "settings.json");
    await symlink(managedTarget, claudeSettings);

    // Install must NOT clobber symlinked settings.json
    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);
    expect((await lstat(claudeSettings)).isSymbolicLink()).toBe(true);
    expect(await readFile(managedTarget, "utf8")).toBe(managedContent);

    // Custom STATE_DIR containing both a known file and an unrelated file + nested subdir
    const customState = join(dir, "custom-state");
    await mkdir(join(customState, "nested"), { recursive: true });
    await writeFile(join(customState, "pane-7.json"), "{}\n");
    await writeFile(join(customState, "keep.txt"), "precious\n");
    await writeFile(join(customState, "nested", "data.txt"), "nested-precious\n");

    // Known-named file placed in $HOME must survive even if STATE_DIR=$HOME
    await writeFile(join(fakeHome, "addr-t1.json"), "{}\n");

    const env = {
      PASEO_MUX_TMUX_STATE_DIR: customState,
      PASEO_MUX_HC_STATE_DIR: fakeHome,
      PASEO_MUX_REX_STATE_DIR: "/tmp",
    };

    expect(runUninstallHooks(["--optional"], env, fakeHome)).toBe(0);

    // Known file in customState deleted; unrelated files & dir preserved
    expect(existsSync(join(customState, "pane-7.json"))).toBe(false);
    expect(await readFile(join(customState, "keep.txt"), "utf8")).toBe("precious\n");
    expect(await readFile(join(customState, "nested", "data.txt"), "utf8")).toBe("nested-precious\n");

    // $HOME refused completely
    expect(existsSync(join(fakeHome, "addr-t1.json"))).toBe(true);

    // Symlinked settings.json untouched by uninstall as well
    expect((await lstat(claudeSettings)).isSymbolicLink()).toBe(true);
    expect(await readFile(managedTarget, "utf8")).toBe(managedContent);
  });

  it("install-tmux-hooks --uninstall removes only hook-written state and preserves attachments, agy-quota.json, and finished-unseen.json (including accurate --dry-run)", async () => {
    const fakeHome = join(dir, "home-hook-only");
    const claudeDir = join(fakeHome, ".claude");
    const codexDir = join(fakeHome, ".codex");
    const agyDir = join(fakeHome, ".gemini", "config");
    const piDir = join(fakeHome, ".pi", "agent");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome)).toBe(0);
    expect(runInstallPiCompanion(["--optional"], {}, fakeHome)).toBe(0);

    const stateBase = join(fakeHome, ".local", "state", "paseo-mux");
    const hookStateFiles: Array<[string, string]> = [
      ["tmux-sessions", "pane-1.json"],
      ["tmux-sessions", "pane-1.json.4242.tmp"],
      ["tmux-sessions", ".rec-abc123.tmp"],
      ["hc-sessions", "addr-t1.json"],
      ["rex-sessions", "block-b1.json"],
      ["hooks", "pane-2.json"],
    ];
    for (const [sub, fileName] of hookStateFiles) {
      await mkdir(join(stateBase, sub), { recursive: true });
      await writeFile(join(stateBase, sub, fileName), '{"hook":true}\n');
    }
    const claudeQuotaPath = join(stateBase, "claude-quota.json");
    const claudeQuotaTmp = join(stateBase, ".claude-quota-xyz.tmp");
    await writeFile(claudeQuotaPath, '{"fiveHour":{"usedPercent":10}}\n');
    await writeFile(claudeQuotaTmp, "{}\n");

    // Plugin runtime state NOT written by hooks — MUST survive `install-tmux-hooks --uninstall`
    const attachmentPath = join(stateBase, "attachments", "12345678-1234-4234-8234-1234567890ab.png");
    const agyQuotaPath = join(stateBase, "agy-quota.json");
    const agyQuotaTmp = join(stateBase, "agy-quota.json.4242.0a1b2c3d.tmp");
    const finishedUnseenPath = join(stateBase, "finished-unseen.json");
    const finishedUnseenTmp = join(stateBase, "finished-unseen.json.4242.0a1b2c3d.tmp");
    await mkdir(join(stateBase, "attachments"), { recursive: true });
    await writeFile(attachmentPath, "png-bytes");
    await writeFile(agyQuotaPath, '{"updatedAt":"2026-01-01T00:00:00Z"}\n');
    await writeFile(agyQuotaTmp, "{}\n");
    await writeFile(finishedUnseenPath, '{"version":1,"entries":[]}\n');
    await writeFile(finishedUnseenTmp, "{}\n");

    // 1. Dry-run hook-only uninstall touches nothing and reports ONLY hook-written artifacts
    const hookDryLogs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      hookDryLogs.push(String(msg ?? ""));
    });
    try {
      expect(runInstallTmuxHooks(["--uninstall", "--dry-run"], {}, fakeHome)).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
    const hookDryOutput = hookDryLogs.join("\n");
    expect(hookDryOutput).toContain(join(stateBase, "tmux-sessions", "pane-1.json"));
    expect(hookDryOutput).toContain(join(stateBase, "hc-sessions", "addr-t1.json"));
    expect(hookDryOutput).toContain(join(stateBase, "rex-sessions", "block-b1.json"));
    expect(hookDryOutput).toContain(join(stateBase, "hooks", "pane-2.json"));
    expect(hookDryOutput).toContain(claudeQuotaPath);
    expect(hookDryOutput).not.toContain("attachments");
    expect(hookDryOutput).not.toContain("agy-quota.json");
    expect(hookDryOutput).not.toContain("finished-unseen.json");

    // Nothing deleted by dry-run
    expect(existsSync(join(stateBase, "tmux-sessions", "pane-1.json"))).toBe(true);
    expect(existsSync(attachmentPath)).toBe(true);
    expect(existsSync(agyQuotaPath)).toBe(true);
    expect(existsSync(finishedUnseenPath)).toBe(true);

    // 2. Real hook-only uninstall removes hooks & hook-written state, preserves runtime state & Pi companion
    expect(runInstallTmuxHooks(["--uninstall"], {}, fakeHome)).toBe(0);
    expect(existsSync(join(claudeDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(false);
    expect(existsSync(join(claudeDir, "hooks", "paseo-mux-claude-statusline.sh"))).toBe(false);
    expect(existsSync(join(codexDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(false);
    expect(existsSync(join(agyDir, "hooks", "paseo-mux-tmux-session.sh"))).toBe(false);
    expect(existsSync(join(piDir, "extensions", "paseo-mux-tmux-session.ts"))).toBe(false);
    expect(existsSync(join(stateBase, "tmux-sessions"))).toBe(false);
    expect(existsSync(join(stateBase, "hc-sessions"))).toBe(false);
    expect(existsSync(join(stateBase, "rex-sessions"))).toBe(false);
    expect(existsSync(join(stateBase, "hooks"))).toBe(false);
    expect(existsSync(claudeQuotaPath)).toBe(false);
    expect(existsSync(claudeQuotaTmp)).toBe(false);

    // Unrelated runtime state & Pi companion MUST survive intact
    expect(await readFile(attachmentPath, "utf8")).toBe("png-bytes");
    expect(await readFile(agyQuotaPath, "utf8")).toBe('{"updatedAt":"2026-01-01T00:00:00Z"}\n');
    expect(await readFile(agyQuotaTmp, "utf8")).toBe("{}\n");
    expect(await readFile(finishedUnseenPath, "utf8")).toBe('{"version":1,"entries":[]}\n');
    expect(await readFile(finishedUnseenTmp, "utf8")).toBe("{}\n");
    expect(existsSync(join(piDir, "extensions", "paseo-mux-pi-input.ts"))).toBe(true);

    // 3. Full uninstall (`uninstall-hooks.mjs`) dry-run & real run still clean everything cleanly (with no duplicate logs)
    const fullDryLogs: string[] = [];
    const fullLogSpy = vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      fullDryLogs.push(String(msg ?? ""));
    });
    try {
      expect(runUninstallHooks(["--dry-run"], {}, fakeHome)).toBe(0);
    } finally {
      fullLogSpy.mockRestore();
    }
    expect(fullDryLogs.filter((line) => line.endsWith(`: ${attachmentPath}`))).toHaveLength(1);
    expect(fullDryLogs.filter((line) => line.endsWith(`: ${agyQuotaPath}`))).toHaveLength(1);
    expect(fullDryLogs.filter((line) => line.endsWith(`: ${agyQuotaTmp}`))).toHaveLength(1);
    expect(fullDryLogs.filter((line) => line.endsWith(`: ${finishedUnseenPath}`))).toHaveLength(1);
    expect(fullDryLogs.filter((line) => line.endsWith(`: ${finishedUnseenTmp}`))).toHaveLength(1);

    expect(runUninstallHooks([], {}, fakeHome)).toBe(0);
    expect(existsSync(attachmentPath)).toBe(false);
    expect(existsSync(agyQuotaPath)).toBe(false);
    expect(existsSync(agyQuotaTmp)).toBe(false);
    expect(existsSync(finishedUnseenPath)).toBe(false);
    expect(existsSync(finishedUnseenTmp)).toBe(false);
    expect(existsSync(join(piDir, "extensions", "paseo-mux-pi-input.ts"))).toBe(false);
    expect(existsSync(stateBase)).toBe(false);
  });

  it("install-tmux-hooks --uninstall CLI honors PASEO_MUX_*_STATE_DIR overrides while preserving guardrails and runtime state", async () => {
    const fakeHome = join(dir, "home-cli-overrides");
    const xdgState = join(dir, "xdg-state");
    const stateBase = join(xdgState, "paseo-mux");
    const customTmux = join(dir, "custom-tmux");
    const customHc = join(dir, "custom-hc");
    const customRex = join(dir, "custom-rex");
    const outsidePrecious = join(dir, "outside-precious.json");
    const outsideDir = join(dir, "outside-dir");

    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    await mkdir(join(stateBase, "attachments"), { recursive: true });
    await mkdir(join(customTmux, "nested"), { recursive: true });
    await mkdir(customHc, { recursive: true });
    await mkdir(customRex, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    await writeFile(outsidePrecious, '{"precious":true}\n');
    await writeFile(join(outsideDir, "keep.txt"), "precious-dir\n");

    // Known hook records in custom override dirs + unknown files + symlinked known-name file
    await writeFile(join(customTmux, "pane-7.json"), "{}\n");
    await writeFile(join(customTmux, "keep.txt"), "keep-tmux\n");
    await writeFile(join(customTmux, "nested", "data.txt"), "keep-nested\n");
    await symlink(outsidePrecious, join(customTmux, "pane-99.json"));
    await writeFile(join(customHc, "addr-t9.json"), "{}\n");
    await writeFile(join(customRex, "block-b9.json"), "{}\n");

    // Symlinked default hc-sessions dir + symlinked claude-quota.json
    await symlink(outsideDir, join(stateBase, "hc-sessions"));
    await symlink(outsidePrecious, join(stateBase, "claude-quota.json"));

    // Runtime state that must survive hook-only uninstall
    const attachmentPath = join(stateBase, "attachments", "12345678-1234-4234-8234-1234567890ab.png");
    const agyQuotaPath = join(stateBase, "agy-quota.json");
    const finishedUnseenPath = join(stateBase, "finished-unseen.json");
    await writeFile(attachmentPath, "png");
    await writeFile(agyQuotaPath, "{}\n");
    await writeFile(finishedUnseenPath, '{"version":1,"entries":[]}\n');

    // Known-named file in $HOME must survive dangerous override check
    await writeFile(join(fakeHome, "pane-1.json"), "{}\n");

    const env = {
      PATH: process.env.PATH,
      HOME: fakeHome,
      XDG_STATE_HOME: xdgState,
      PASEO_MUX_TMUX_STATE_DIR: customTmux,
      PASEO_MUX_HC_STATE_DIR: customHc,
      PASEO_MUX_REX_STATE_DIR: customRex,
    };

    // Execute standalone CLI script to verify direct invocation defaults to hook-only scope
    const scriptPath = fileURLToPath(new URL("../scripts/install-tmux-hooks.mjs", import.meta.url));
    const dryOut = execFileSync(process.execPath, [scriptPath, "--uninstall", "--dry-run"], {
      env,
      encoding: "utf8",
    });
    expect(dryOut).toContain(join(customTmux, "pane-7.json"));
    expect(dryOut).toContain(join(customHc, "addr-t9.json"));
    expect(dryOut).toContain(join(customRex, "block-b9.json"));
    expect(dryOut).not.toContain("attachments");
    expect(dryOut).not.toContain("agy-quota.json");
    expect(dryOut).not.toContain("finished-unseen.json");

    execFileSync(process.execPath, [scriptPath, "--uninstall"], {
      env,
      encoding: "utf8",
    });

    // Known hook records removed, empty override dirs removed
    expect(existsSync(join(customTmux, "pane-7.json"))).toBe(false);
    expect(existsSync(customHc)).toBe(false);
    expect(existsSync(customRex)).toBe(false);

    // Unknown files, nested dir, symlinks, outside targets preserved
    expect(await readFile(join(customTmux, "keep.txt"), "utf8")).toBe("keep-tmux\n");
    expect(await readFile(join(customTmux, "nested", "data.txt"), "utf8")).toBe("keep-nested\n");
    expect((await lstat(join(customTmux, "pane-99.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(stateBase, "hc-sessions"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(stateBase, "claude-quota.json"))).isSymbolicLink()).toBe(true);
    expect(await readFile(outsidePrecious, "utf8")).toBe('{"precious":true}\n');
    expect(await readFile(join(outsideDir, "keep.txt"), "utf8")).toBe("precious-dir\n");

    // Runtime state preserved
    expect(await readFile(attachmentPath, "utf8")).toBe("png");
    expect(await readFile(agyQuotaPath, "utf8")).toBe("{}\n");
    expect(await readFile(finishedUnseenPath, "utf8")).toBe('{"version":1,"entries":[]}\n');

    // Dangerous override paths ($HOME, /tmp, /) still rejected in hook-only scope
    expect(
      runInstallTmuxHooks(
        ["--uninstall"],
        {
          HOME: fakeHome,
          XDG_STATE_HOME: xdgState,
          PASEO_MUX_TMUX_STATE_DIR: fakeHome,
          PASEO_MUX_HC_STATE_DIR: "/tmp",
          PASEO_MUX_REX_STATE_DIR: "/",
        },
        fakeHome,
      ),
    ).toBe(0);
    expect(existsSync(join(fakeHome, "pane-1.json"))).toBe(true);
  });
});
