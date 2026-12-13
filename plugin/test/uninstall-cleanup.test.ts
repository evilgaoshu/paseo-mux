import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main as runTmuxHooks } from "../scripts/install-tmux-hooks.mjs";
import { computeHookSocketFallbackDir, HOOK_DECISION_SOCKET_NAME, HOOK_DECISION_SOCKET_SUBDIR } from "../server/hook-socket-path.mjs";
import { cleanupStateDirs } from "../server/uninstall-cleanup-core.mjs";
import {
  cleanupHooksIfPluginRemoved,
  isPluginRemovedFromPaseoConfig,
  isSafeStateDir,
} from "../server/uninstall-cleanup.js";
import { hookSessionTempPath } from "../server/backend/hook-store.js";

const dirs: string[] = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "uninstall-cleanup-"));
  dirs.push(root);
  const home = path.join(root, "home");
  const paseoHome = path.join(home, ".paseo");
  const claudeDir = path.join(home, ".claude");
  const codexDir = path.join(home, ".codex");
  const agyDir = path.join(home, ".gemini", "config");
  const piDir = path.join(home, ".pi", "agent");
  const stateBase = path.join(home, ".local", "state", "paseo-mux");

  for (const dir of [paseoHome, claudeDir, codexDir, agyDir, piDir, path.join(stateBase, "hc-sessions"), path.join(stateBase, "tmux-sessions")]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Pre-existing user Claude settings with 0600 mode and a user hook in the same matcher block.
  const claudeSettings = path.join(claudeDir, "settings.json");
  const initialClaudeConfig = {
    theme: "dark",
    hooks: {
      SessionStart: [
        { matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/user-hook.sh" }] },
      ],
    },
  };
  fs.writeFileSync(claudeSettings, `${JSON.stringify(initialClaudeConfig, null, 2)}\n`, { mode: 0o600 });

  // Install all 4 paseo-mux tmux/hc hooks using the real installer into our sandbox home.
  const env: Record<string, string> = { PASEO_HOME: paseoHome, HOME: home };
  expect(runTmuxHooks(["--optional"], env, home)).toBe(0);

  // Also place a managed Pi input companion AND a foreign file in extensions/ to verify selective removal.
  const piExtDir = path.join(piDir, "extensions");
  fs.mkdirSync(piExtDir, { recursive: true });
  const piCompanion = path.join(piExtDir, "paseo-mux-pi-input.ts");
  fs.writeFileSync(piCompanion, "// paseo-mux Pi input companion.\nexport default {};\n", { mode: 0o644 });
  const foreignExt = path.join(piExtDir, "user-custom-ext.ts");
  fs.writeFileSync(foreignExt, "// user custom extension\n", { mode: 0o644 });

  // Place a dummy state file inside hc-sessions and a symlinked custom state dir outside to ensure symlinks are skipped.
  fs.writeFileSync(path.join(stateBase, "hc-sessions", "addr-t6.json"), "{}\n");
  const externalTarget = path.join(root, "real-external");
  fs.mkdirSync(externalTarget, { recursive: true });
  const symlinkState = path.join(stateBase, "hooks");
  fs.symlinkSync(externalTarget, symlinkState);

  return {
    root,
    home,
    paseoHome,
    env,
    claudeSettings,
    initialClaudeConfig,
    claudeHook: path.join(claudeDir, "hooks", "paseo-mux-tmux-session.sh"),
    codexHook: path.join(codexDir, "hooks", "paseo-mux-tmux-session.sh"),
    codexHooksJson: path.join(codexDir, "hooks.json"),
    agyHook: path.join(agyDir, "hooks", "paseo-mux-tmux-session.sh"),
    agyHooksJson: path.join(agyDir, "hooks.json"),
    piHook: path.join(piExtDir, "paseo-mux-tmux-session.ts"),
    piCompanion,
    foreignExt,
    stateBase,
    externalTarget,
  };
}

afterEach(() => {
  while (dirs.length) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("uninstall-cleanup", () => {
  it("keeps all hooks intact on reload/restart (enabled: true still in config.json)", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: { "paseo-mux": { enabled: true, source: "directory", path: "/plugin" } } }),
    );
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(false);
    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(false);
    expect(fs.existsSync(sb.claudeHook)).toBe(true);
    expect(fs.existsSync(sb.codexHook)).toBe(true);
    expect(fs.existsSync(sb.agyHook)).toBe(true);
    expect(fs.existsSync(sb.piHook)).toBe(true);
    expect(fs.existsSync(sb.piCompanion)).toBe(true);
  });

  it("keeps all hooks intact on disable (enabled: false still in config.json)", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: { "paseo-mux": { enabled: false, source: "directory", path: "/plugin" } } }),
    );
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(false);
    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(false);
    expect(fs.existsSync(sb.claudeHook)).toBe(true);
    expect(fs.existsSync(sb.piCompanion)).toBe(true);
  });

  it("fails closed when config.json is missing, corrupt, or lacks a plugins map", () => {
    const sb = makeSandbox();
    // Missing config.json
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(false);
    expect(cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home }).cleaned).toBe(false);
    expect(fs.existsSync(sb.claudeHook)).toBe(true);

    // Corrupt JSON
    fs.writeFileSync(path.join(sb.paseoHome, "config.json"), "{not-json");
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(false);
    expect(cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home }).cleaned).toBe(false);
    expect(fs.existsSync(sb.claudeHook)).toBe(true);

    // Valid JSON without `plugins` object
    fs.writeFileSync(path.join(sb.paseoHome, "config.json"), JSON.stringify({ version: 1 }));
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(false);
    expect(cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home }).cleaned).toBe(false);
    expect(fs.existsSync(sb.claudeHook)).toBe(true);
  });

  it("fails closed if another plugin ID still references the same pluginDir", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: { "custom-mux-id": { enabled: true, source: "directory", path: "/my/paseo-mux/plugin" } } }),
    );
    expect(
      isPluginRemovedFromPaseoConfig({
        paseoHome: sb.paseoHome,
        pluginDir: "/my/paseo-mux/plugin",
        env: sb.env,
        home: sb.home,
      }),
    ).toBe(false);
  });

  it("cleans up all 4 hooks, Pi companion, and real state dirs on remove while preserving user hooks, 0600 mode, foreign files, and symlinks", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: { "other-plugin": { enabled: true } } }),
    );
    expect(isPluginRemovedFromPaseoConfig({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home })).toBe(true);

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(true);

    // All 4 managed hooks + Pi companion removed
    expect(fs.existsSync(sb.claudeHook)).toBe(false);
    expect(fs.existsSync(sb.codexHook)).toBe(false);
    expect(fs.existsSync(sb.agyHook)).toBe(false);
    expect(fs.existsSync(sb.piHook)).toBe(false);
    expect(fs.existsSync(sb.piCompanion)).toBe(false);

    // Generated empty hooks.json files deleted
    expect(fs.existsSync(sb.codexHooksJson)).toBe(false);
    expect(fs.existsSync(sb.agyHooksJson)).toBe(false);

    // Claude settings.json restored to exact pre-install JSON with 0600 mode preserved
    const restoredClaude = JSON.parse(fs.readFileSync(sb.claudeSettings, "utf8"));
    expect(restoredClaude).toEqual(sb.initialClaudeConfig);
    expect(fs.lstatSync(sb.claudeSettings).mode & 0o777).toBe(0o600);

    // Foreign extension untouched
    expect(fs.existsSync(sb.foreignExt)).toBe(true);

    // Real state dirs removed, symlinked state dir target untouched
    expect(fs.existsSync(path.join(sb.stateBase, "hc-sessions"))).toBe(false);
    expect(fs.existsSync(path.join(sb.stateBase, "tmux-sessions"))).toBe(false);
    expect(fs.existsSync(sb.externalTarget)).toBe(true);
  });

  it("deletes ONLY known pattern files in STATE_DIR overrides and preserves unrelated files, subdirs, and symlink entries", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: {} }),
    );

    const customTmuxDir = path.join(sb.root, "custom-tmux-state");
    const customHcDir = path.join(sb.root, "custom-hc-state");
    const customRexDir = path.join(sb.root, "custom-rex-state");
    for (const d of [customTmuxDir, customHcDir, customRexDir]) fs.mkdirSync(d, { recursive: true });

    // Known files that MUST be removed
    const knownPane = path.join(customTmuxDir, "pane-42.json");
    const knownAddr = path.join(customHcDir, "addr-t9.json");
    const knownBlock = path.join(customRexDir, "block-b123.json");
    fs.writeFileSync(knownPane, "{}\n");
    fs.writeFileSync(knownAddr, "{}\n");
    fs.writeFileSync(knownBlock, "{}\n");

    // Unrelated files, nested subdirs, and symlink with a known filename that MUST be preserved
    const unrelatedFile = path.join(customTmuxDir, "important-notes.txt");
    const unrelatedJson = path.join(customTmuxDir, "sample.json");
    const nestedDir = path.join(customTmuxDir, "precious-subdir");
    const nestedFile = path.join(nestedDir, "keep.txt");
    const externalPrecious = path.join(sb.root, "outside-precious.json");
    const symlinkKnownName = path.join(customTmuxDir, "pane-99.json");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(unrelatedFile, "do not delete\n");
    fs.writeFileSync(unrelatedJson, '{"keep":true}\n');
    fs.writeFileSync(nestedFile, "nested data\n");
    fs.writeFileSync(externalPrecious, '{"precious":true}\n');
    fs.symlinkSync(externalPrecious, symlinkKnownName);

    // Attachments dir: known UUID image removed, unknown user file preserved
    const attachmentsDir = path.join(sb.stateBase, "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const knownAttach = path.join(attachmentsDir, "12345678-1234-4234-8234-1234567890ab.png");
    const unknownAttach = path.join(attachmentsDir, "family-photo.png");
    fs.writeFileSync(knownAttach, "png");
    fs.writeFileSync(unknownAttach, "precious-photo");

    // Known state files removed, unknown file in stateBase preserved
    const agyQuota = path.join(sb.stateBase, "agy-quota.json");
    const finishedUnseen = path.join(sb.stateBase, "finished-unseen.json");
    const unknownStateBase = path.join(sb.stateBase, "user-note.txt");
    fs.writeFileSync(agyQuota, "{}\n");
    fs.writeFileSync(finishedUnseen, '{"version":1,"entries":[]}\n');
    fs.writeFileSync(unknownStateBase, "keep me\n");

    const env = {
      ...sb.env,
      PASEO_MUX_TMUX_STATE_DIR: customTmuxDir,
      PASEO_MUX_HC_STATE_DIR: customHcDir,
      PASEO_MUX_REX_STATE_DIR: customRexDir,
    };

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env, home: sb.home });
    expect(res.cleaned).toBe(true);

    // Known files removed
    expect(fs.existsSync(knownPane)).toBe(false);
    expect(fs.existsSync(knownAddr)).toBe(false);
    expect(fs.existsSync(knownBlock)).toBe(false);
    expect(fs.existsSync(knownAttach)).toBe(false);
    expect(fs.existsSync(agyQuota)).toBe(false);
    expect(fs.existsSync(finishedUnseen)).toBe(false);

    // Empty state dirs removed via rmdir
    expect(fs.existsSync(customHcDir)).toBe(false);
    expect(fs.existsSync(customRexDir)).toBe(false);

    // Non-empty dirs & all unrelated files/subdirs/symlinks preserved intact
    expect(fs.existsSync(customTmuxDir)).toBe(true);
    expect(fs.readFileSync(unrelatedFile, "utf8")).toBe("do not delete\n");
    expect(fs.readFileSync(unrelatedJson, "utf8")).toBe('{"keep":true}\n');
    expect(fs.readFileSync(nestedFile, "utf8")).toBe("nested data\n");
    expect(fs.lstatSync(symlinkKnownName).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(externalPrecious, "utf8")).toBe('{"precious":true}\n');
    expect(fs.readFileSync(unknownAttach, "utf8")).toBe("precious-photo");
    expect(fs.readFileSync(unknownStateBase, "utf8")).toBe("keep me\n");
  });

  it("refuses dangerous or shallow STATE_DIR paths ($HOME, /, /tmp, XDG_STATE_HOME, shallow dirs, symlinked dirs)", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: {} }),
    );

    // Even a file matching a known pattern inside $HOME must NEVER be deleted when STATE_DIR=$HOME
    const homeKnownNamed = path.join(sb.home, "pane-1.json");
    const homeUserFile = path.join(sb.home, "important.txt");
    fs.writeFileSync(homeKnownNamed, "{}\n");
    fs.writeFileSync(homeUserFile, "keep\n");

    const env = {
      ...sb.env,
      PASEO_MUX_TMUX_STATE_DIR: sb.home,
      PASEO_MUX_HC_STATE_DIR: "/tmp",
      PASEO_MUX_REX_STATE_DIR: "/",
    };

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env, home: sb.home });
    expect(res.cleaned).toBe(true);
    expect(fs.existsSync(sb.home)).toBe(true);
    expect(fs.existsSync(homeKnownNamed)).toBe(true);
    expect(fs.existsSync(homeUserFile)).toBe(true);

    // Direct guardrail unit assertions
    const checkOpts = { home: sb.home, env: sb.env };
    expect(isSafeStateDir("/", checkOpts).safe).toBe(false);
    expect(isSafeStateDir(sb.home, checkOpts).safe).toBe(false);
    expect(isSafeStateDir("~", checkOpts).safe).toBe(false);
    expect(isSafeStateDir("/tmp", checkOpts).safe).toBe(false);
    expect(isSafeStateDir("/var/tmp", checkOpts).safe).toBe(false);
    expect(isSafeStateDir(sb.root, checkOpts).safe).toBe(false); // ancestor of sb.home
    expect(isSafeStateDir(path.join(sb.home, ".local", "state"), checkOpts).safe).toBe(false);
    expect(isSafeStateDir(path.join(sb.home, ".local"), checkOpts).safe).toBe(false);
    expect(isSafeStateDir(path.join(sb.home, ".config"), checkOpts).safe).toBe(false);
    expect(isSafeStateDir("/usr/local", checkOpts).safe).toBe(false);
    expect(isSafeStateDir("/etc", checkOpts).safe).toBe(false);
    expect(isSafeStateDir("/home/other", checkOpts).safe).toBe(false);
    expect(isSafeStateDir(path.join(sb.stateBase, "hooks"), checkOpts).safe).toBe(false); // symlink
    // Symlinked parent whose realpath resolves to $HOME must also be rejected
    const parentAlias = path.join(sb.root, "parent-alias");
    fs.symlinkSync(sb.root, parentAlias);
    expect(isSafeStateDir(path.join(parentAlias, "home"), checkOpts).safe).toBe(false);
    expect(isSafeStateDir(path.join(sb.stateBase, "tmux-sessions"), checkOpts).safe).toBe(true);
  });

  it("removes stale hook entries after $HOME move while skipping symlinked config files", () => {
    const sb = makeSandbox();
    fs.writeFileSync(
      path.join(sb.paseoHome, "config.json"),
      JSON.stringify({ version: 1, plugins: {} }),
    );

    // Simulate moved $HOME in Claude settings.json (old absolute path ending in paseo-mux-tmux-session.sh)
    const movedClaudeConfig = {
      theme: "dark",
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: "/old/home/.claude/hooks/paseo-mux-tmux-session.sh" }] },
          { matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/user-hook.sh" }] },
        ],
      },
    };
    fs.writeFileSync(sb.claudeSettings, `${JSON.stringify(movedClaudeConfig, null, 2)}\n`, { mode: 0o600 });

    // Replace codex hooks.json with a symlink (e.g. Nix/Stow managed config)
    const nixStoreHooks = path.join(sb.root, "nix-codex-hooks.json");
    const originalCodexText = fs.readFileSync(sb.codexHooksJson, "utf8");
    fs.writeFileSync(nixStoreHooks, originalCodexText);
    fs.rmSync(sb.codexHooksJson);
    fs.symlinkSync(nixStoreHooks, sb.codexHooksJson);

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(true);

    // Stale moved hook removed while user hook preserved
    const afterClaude = JSON.parse(fs.readFileSync(sb.claudeSettings, "utf8"));
    expect(afterClaude).toEqual({
      theme: "dark",
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/user-hook.sh" }] },
        ],
      },
    });

    // Symlinked codex hooks.json untouched
    expect(fs.lstatSync(sb.codexHooksJson).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(nixStoreHooks, "utf8")).toBe(originalCodexText);
  });

  it("removes orphaned server atomic-write temp files so the state base can be rmdir'ed", () => {
    const sb = makeSandbox();
    fs.writeFileSync(path.join(sb.paseoHome, "config.json"), JSON.stringify({ version: 1, plugins: {} }));
    // Drop the symlinked legacy hooks dir from the sandbox so the state base can become empty.
    fs.unlinkSync(path.join(sb.stateBase, "hooks"));

    const rexDir = path.join(sb.stateBase, "rex-sessions");
    fs.mkdirSync(rexDir, { recursive: true });
    const rexTmp = path.join(rexDir, ".rex-4242-deadbeef.tmp");
    const quotaTmps = [
      path.join(sb.stateBase, "agy-quota.json.4242.0a1b2c3d.tmp"),
      path.join(sb.stateBase, "claude-quota.json.4242.0a1b2c3d.tmp"),
      path.join(sb.stateBase, "finished-unseen.json.4242.0a1b2c3d.tmp"),
    ];
    for (const file of [rexTmp, ...quotaTmps]) fs.writeFileSync(file, "{}\n");
    // Lookalike user file that must survive.
    const lookalike = path.join(rexDir, ".rex-notes.tmp");
    fs.writeFileSync(lookalike, "keep\n");

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(true);
    expect(fs.existsSync(rexTmp)).toBe(false);
    for (const file of quotaTmps) expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(lookalike, "utf8")).toBe("keep\n");

    fs.unlinkSync(lookalike);
    const again = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(again.cleaned).toBe(true);
    expect(fs.existsSync(sb.stateBase)).toBe(false);
  });

  it("removes orphaned session-hook temp files in the exact shape the hook writers produce", () => {
    const sb = makeSandbox();
    fs.writeFileSync(path.join(sb.paseoHome, "config.json"), JSON.stringify({ version: 1, plugins: {} }));
    fs.unlinkSync(path.join(sb.stateBase, "hooks"));

    const tmuxDir = path.join(sb.stateBase, "tmux-sessions");
    const hcDir = path.join(sb.stateBase, "hc-sessions");
    const rexDir = path.join(sb.stateBase, "rex-sessions");
    fs.mkdirSync(rexDir, { recursive: true });
    const orphans = [
      // Server writer (`writeHookSessionRecord`), derived from the same helper so a naming change is caught here.
      hookSessionTempPath(path.join(tmuxDir, "pane-3.json"), undefined, 4242),
      hookSessionTempPath(path.join(hcDir, "addr-t6.json"), undefined, 4242),
      hookSessionTempPath(path.join(hcDir, "addr-box__t7.json"), undefined, 4242),
      hookSessionTempPath(path.join(rexDir, "block-abc.json"), undefined, 4242),
      hookSessionTempPath(path.join(rexDir, "block-abc.json"), "rex", 4242),
      // Pi hook script (`writeAtomicJson` in install-tmux-hooks.mjs): `<file>.<pid>.tmp`.
      path.join(tmuxDir, "pane-3.json.4242.tmp"),
      path.join(hcDir, "addr-t6.json.4242.tmp"),
      path.join(rexDir, "block-abc.json.4242.tmp"),
      // Older accepted shape: `<file>.<pid>.<hex>.tmp`.
      path.join(tmuxDir, "pane-3.json.4242.0a1b2c3d.tmp"),
    ];
    for (const file of orphans) fs.writeFileSync(file, "{}\n");
    // Lookalikes that do not come from a writer must survive.
    const lookalikes = [
      path.join(tmuxDir, "pane-3.json.notes.tmp"),
      path.join(tmuxDir, "pane-3.json.4242-.tmp"),
      path.join(hcDir, "addr-t6.json.4242-xyz.tmp"),
    ];
    for (const file of lookalikes) fs.writeFileSync(file, "keep\n");

    const res = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(res.cleaned).toBe(true);
    for (const file of orphans) expect(fs.existsSync(file), file).toBe(false);
    for (const file of lookalikes) expect(fs.readFileSync(file, "utf8")).toBe("keep\n");

    for (const file of lookalikes) fs.unlinkSync(file);
    const again = cleanupHooksIfPluginRemoved({ paseoHome: sb.paseoHome, env: sb.env, home: sb.home });
    expect(again.cleaned).toBe(true);
    expect(fs.existsSync(sb.stateBase)).toBe(false);
  });

  it("cleanupStateDirs scope='hooks' cleans only hook state, preserves plugin runtime state, and rejects unknown scopes", () => {
    const sb = makeSandbox();
    fs.unlinkSync(path.join(sb.stateBase, "hooks"));

    const tmuxRecord = path.join(sb.stateBase, "tmux-sessions", "pane-5.json");
    const rexDir = path.join(sb.stateBase, "rex-sessions");
    fs.mkdirSync(rexDir, { recursive: true });
    const rexRecord = path.join(rexDir, "block-b5.json");
    const claudeQuota = path.join(sb.stateBase, "claude-quota.json");
    const agyQuota = path.join(sb.stateBase, "agy-quota.json");
    const finishedUnseen = path.join(sb.stateBase, "finished-unseen.json");
    const attachmentsDir = path.join(sb.stateBase, "attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const attachment = path.join(attachmentsDir, "12345678-1234-4234-8234-1234567890ab.png");
    for (const file of [tmuxRecord, rexRecord, claudeQuota, agyQuota, finishedUnseen, attachment]) {
      fs.writeFileSync(file, "{}\n");
    }

    // Invalid scope fails closed instead of widening to full cleanup
    expect(() =>
      cleanupStateDirs({
        env: sb.env,
        home: sb.home,
        scope: "hook" as unknown as "hooks",
      }),
    ).toThrow(RangeError);
    expect(fs.existsSync(attachment)).toBe(true);

    // scope='hooks' removes only hook-written records and preserves attachments/agy-quota/finished-unseen
    const hookRes = cleanupStateDirs({ env: sb.env, home: sb.home, scope: "hooks" });
    expect(hookRes.removedFiles).toContain(tmuxRecord);
    expect(hookRes.removedFiles).toContain(path.join(sb.stateBase, "hc-sessions", "addr-t6.json"));
    expect(hookRes.removedFiles).toContain(rexRecord);
    expect(hookRes.removedFiles).toContain(claudeQuota);
    expect(fs.existsSync(path.join(sb.stateBase, "tmux-sessions"))).toBe(false);
    expect(fs.existsSync(path.join(sb.stateBase, "hc-sessions"))).toBe(false);
    expect(fs.existsSync(rexDir)).toBe(false);
    expect(fs.existsSync(claudeQuota)).toBe(false);

    expect(fs.existsSync(attachment)).toBe(true);
    expect(fs.existsSync(agyQuota)).toBe(true);
    expect(fs.existsSync(finishedUnseen)).toBe(true);

    // Default scope ('all') removes the remaining plugin runtime state and empty stateBase
    const fullRes = cleanupStateDirs({ env: sb.env, home: sb.home });
    expect(fullRes.removedFiles).toContain(attachment);
    expect(fullRes.removedFiles).toContain(agyQuota);
    expect(fullRes.removedFiles).toContain(finishedUnseen);
    expect(fs.existsSync(sb.stateBase)).toBe(false);
  });

  it("removes hook decision Unix sockets in <stateBase>/hook/s and /tmp fallback dir while skipping symlinks, regular files, FIFOs, foreign owners, and unknown sockets", () => {
    const createUnixSocket = (sockPath: string) => {
      execFileSync(
        "python3",
        ["-c", "import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(sys.argv[1]); s.close()", sockPath],
      );
    };

    // Use short /tmp sandbox so Unix socket paths stay well under macOS's 104-byte sun_path limit.
    const root = fs.mkdtempSync(path.join("/tmp", "pmx-cln-"));
    dirs.push(root);
    const home = path.join(root, "h");
    const xdgState = path.join(root, "st");
    const stateBase = path.join(xdgState, "paseo-mux");
    const hookDir = path.join(stateBase, HOOK_DECISION_SOCKET_SUBDIR);
    fs.mkdirSync(hookDir, { recursive: true, mode: 0o700 });

    const primarySock = path.join(hookDir, HOOK_DECISION_SOCKET_NAME);
    createUnixSocket(primarySock);
    expect(fs.lstatSync(primarySock).isSocket()).toBe(true);

    const fallbackDir = computeHookSocketFallbackDir(stateBase);
    dirs.push(fallbackDir);
    fs.mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
    const fallbackSock = path.join(fallbackDir, HOOK_DECISION_SOCKET_NAME);
    createUnixSocket(fallbackSock);
    expect(fs.lstatSync(fallbackSock).isSocket()).toBe(true);

    // scope='hooks' cleans both primary <stateBase>/hook/s and deterministic /tmp fallback/s and removes empty dirs
    const hookRes = cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "hooks" });
    expect(hookRes.removedFiles).toContain(primarySock);
    expect(hookRes.removedFiles).toContain(fallbackSock);
    expect(fs.existsSync(primarySock)).toBe(false);
    expect(fs.existsSync(hookDir)).toBe(false);
    expect(fs.existsSync(fallbackSock)).toBe(false);
    expect(fs.existsSync(fallbackDir)).toBe(false);

    // Now test safety guards: regular file named 's', unknown socket name, symlinked 's', FIFO 's', symlinked hook dir, and UID mismatch.
    // 1. Regular file named 's' and unknown socket 'other.sock' must NEVER be deleted
    fs.mkdirSync(hookDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(primarySock, "not-a-socket\n");
    const otherSock = path.join(hookDir, "other.sock");
    createUnixSocket(otherSock);
    const resNonSock = cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "all" });
    expect(resNonSock.removedFiles).not.toContain(primarySock);
    expect(resNonSock.removedFiles).not.toContain(otherSock);
    expect(fs.readFileSync(primarySock, "utf8")).toBe("not-a-socket\n");
    expect(fs.lstatSync(otherSock).isSocket()).toBe(true);
    expect(fs.existsSync(hookDir)).toBe(true);

    // 2. Symlink named 's' pointing to a real socket outside must NEVER be deleted
    const externalSock = path.join(root, "ext.sock");
    createUnixSocket(externalSock);
    fs.unlinkSync(primarySock);
    fs.unlinkSync(otherSock);
    fs.symlinkSync(externalSock, primarySock);
    cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "all" });
    expect(fs.lstatSync(primarySock).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(externalSock).isSocket()).toBe(true);

    // 3. FIFO named 's' must NEVER be deleted (when mkfifo is available)
    fs.unlinkSync(primarySock);
    let mkfifoOk = false;
    try {
      execFileSync("mkfifo", [primarySock]);
      mkfifoOk = true;
    } catch {
      // Skip FIFO sub-assertion if mkfifo is unavailable.
    }
    if (mkfifoOk) {
      expect(fs.lstatSync(primarySock).isFIFO()).toBe(true);
      cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "all" });
      expect(fs.lstatSync(primarySock).isFIFO()).toBe(true);
      fs.unlinkSync(primarySock);
    }

    // 4. UID mismatch skips cleanup even on a real Unix socket
    createUnixSocket(primarySock);
    const wrongUid = (process.getuid ? process.getuid() : 0) + 1;
    cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "all", getuid: () => wrongUid });
    expect(fs.lstatSync(primarySock).isSocket()).toBe(true);
    fs.unlinkSync(primarySock);
    fs.rmdirSync(hookDir);

    // 5. Symlinked hook/ directory must NEVER be traversed or removed
    const targetDir = path.join(root, "real-hook-target");
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const targetSock = path.join(targetDir, HOOK_DECISION_SOCKET_NAME);
    createUnixSocket(targetSock);
    fs.symlinkSync(targetDir, hookDir);
    cleanupStateDirs({ env: { HOME: home, XDG_STATE_HOME: xdgState }, home, scope: "all" });
    expect(fs.lstatSync(hookDir).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(targetSock).isSocket()).toBe(true);
  });
});
