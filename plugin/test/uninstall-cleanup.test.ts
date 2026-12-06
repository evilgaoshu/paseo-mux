import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { main as runTmuxHooks } from "../scripts/install-tmux-hooks.mjs";
import {
  cleanupHooksIfPluginRemoved,
  isPluginRemovedFromPaseoConfig,
} from "../server/uninstall-cleanup.js";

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
  const stateBase = path.join(home, ".local", "state", "paseo4herdr");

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

  // Install all 4 paseo4herdr tmux/hc hooks using the real installer into our sandbox home.
  const env: Record<string, string> = { PASEO_HOME: paseoHome, HOME: home };
  expect(runTmuxHooks(["--optional"], env, home)).toBe(0);

  // Also place a managed Pi input companion AND a foreign file in extensions/ to verify selective removal.
  const piExtDir = path.join(piDir, "extensions");
  fs.mkdirSync(piExtDir, { recursive: true });
  const piCompanion = path.join(piExtDir, "paseo4herdr-pi-input.ts");
  fs.writeFileSync(piCompanion, "// paseo4herdr Pi input companion.\nexport default {};\n", { mode: 0o644 });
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
    claudeHook: path.join(claudeDir, "hooks", "paseo4herdr-tmux-session.sh"),
    codexHook: path.join(codexDir, "hooks", "paseo4herdr-tmux-session.sh"),
    codexHooksJson: path.join(codexDir, "hooks.json"),
    agyHook: path.join(agyDir, "hooks", "paseo4herdr-tmux-session.sh"),
    agyHooksJson: path.join(agyDir, "hooks.json"),
    piHook: path.join(piExtDir, "paseo4herdr-tmux-session.ts"),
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
      JSON.stringify({ version: 1, plugins: { "custom-herdr-id": { enabled: true, source: "directory", path: "/my/paseo4herdr/plugin" } } }),
    );
    expect(
      isPluginRemovedFromPaseoConfig({
        paseoHome: sb.paseoHome,
        pluginDir: "/my/paseo4herdr/plugin",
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
});
