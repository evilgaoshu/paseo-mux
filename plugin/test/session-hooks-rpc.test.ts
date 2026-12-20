import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main as runInstallTmuxHooks } from "../scripts/install-tmux-hooks.mjs";
import {
  CLAUDE_STATUSLINE_MARKER,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HOOK_SCRIPT_NAME,
  PI_HOOK_EXT_NAME,
  TMUX_HOOK_MARKER,
} from "../shared/persisted-names.js";
import { muxHooksOutputSchema, muxHooksRpc, type MuxHooksInput, type MuxHooksOutput } from "../shared/rpc.js";
import { harnesses } from "../server/harness/registry.js";
import { clearCliVersionsCache, setDefaultCliVersionRunner } from "../server/cli-versions.js";
import { registerHooksRpc } from "../server/rpc-hooks.js";
import { CHAINED_STATUSLINE_DETAIL } from "../server/hooks-installer-core.mjs";
import { buildChainedStatusLineCommand } from "../server/statusline-chain.mjs";

type HooksHandler = (input: MuxHooksInput) => Promise<MuxHooksOutput>;

interface DirEntrySnapshot {
  relPath: string;
  kind: "file" | "dir" | "symlink";
  mode: number;
  content?: string;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "paseo-mux-hooks-rpc-"));
  clearCliVersionsCache();
});

afterEach(async () => {
  setDefaultCliVersionRunner(async () => null);
  clearCliVersionsCache();
  await rm(dir, { recursive: true, force: true });
});

async function createAllProfileDirs(home: string): Promise<{
  claudeDir: string;
  codexDir: string;
  agyDir: string;
  piDir: string;
}> {
  const claudeDir = join(home, ".claude");
  const codexDir = join(home, ".codex");
  const agyDir = join(home, ".gemini", "config");
  const piDir = join(home, ".pi", "agent");
  await mkdir(claudeDir, { recursive: true });
  await mkdir(codexDir, { recursive: true });
  await mkdir(agyDir, { recursive: true });
  await mkdir(piDir, { recursive: true });
  return { claudeDir, codexDir, agyDir, piDir };
}

function createHooksRpcCaller(opts: {
  home: string;
  env?: Readonly<Record<string, string | undefined>>;
  agents?: Record<string, string | null>;
  useDefaultProbe?: boolean;
  onDirty?: () => void;
}): HooksHandler {
  let registered: HooksHandler | null = null;
  const server = {
    handle(def: { name: string }, handler: (input: unknown) => Promise<unknown>) {
      if (def.name === muxHooksRpc.name) {
        registered = (input: MuxHooksInput) => handler(input) as Promise<MuxHooksOutput>;
      }
    },
  };
  registerHooksRpc(server as never, {
    deps: {
      harnesses,
      env: opts.env ?? {},
      ...(opts.useDefaultProbe
        ? {}
        : {
            cliVersions: async () => ({
              paseo: null,
              backends: { herdrCore: null, rex: null, tmux: null },
              agents: opts.agents ?? {},
            }),
          }),
    },
    home: () => opts.home,
    now: () => Date.now(),
    ...(opts.onDirty ? { notifyOverviewDirty: opts.onDirty } : {}),
  });
  if (!registered) throw new Error("registerHooksRpc did not register mux.hooks");
  return async (input: MuxHooksInput) => {
    const out = await registered!(input);
    return muxHooksOutputSchema.parse(out);
  };
}

async function snapshotTree(root: string, normalizeHome: string): Promise<DirEntrySnapshot[]> {
  const out: DirEntrySnapshot[] = [];
  async function walk(current: string): Promise<void> {
    const entries = (await readdir(current)).sort();
    for (const name of entries) {
      const full = join(current, name);
      const relPath = relative(root, full).split("\\").join("/");
      const lst = await lstat(full);
      if (lst.isSymbolicLink()) {
        out.push({ relPath, kind: "symlink", mode: lst.mode & 0o777 });
      } else if (lst.isDirectory()) {
        out.push({ relPath, kind: "dir", mode: lst.mode & 0o777 });
        await walk(full);
      } else if (lst.isFile()) {
        const raw = await readFile(full, "utf8");
        const content = raw.split(normalizeHome).join("<HOME>");
        out.push({ relPath, kind: "file", mode: lst.mode & 0o777, content });
      }
    }
  }
  await walk(root);
  return out;
}

describe("mux.hooks RPC & shared hooks installer core", () => {
  it("reports status across not_installed, installed, outdated (script & config diff), and unsupported with zero disk writes", async () => {
    const home = join(dir, "status-home");
    const { claudeDir, codexDir, agyDir, piDir } = await createAllProfileDirs(home);

    const onDirty = vi.fn();
    const call = createHooksRpcCaller({
      home,
      agents: { claude: "2.1.332 (Claude Code)", codex: "0.172.0", agy: "1.5.25", pi: "1.8.0" },
      onDirty,
    });

    // 1. Fresh home -> all 4 not_installed, zero writes on disk
    const beforeSnap = await snapshotTree(home, home);
    const s0 = await call({ action: "status" });
    expect(await snapshotTree(home, home)).toEqual(beforeSnap);
    expect(onDirty).not.toHaveBeenCalled();
    expect(s0.ok).toBe(true);
    expect(s0.action).toBe("status");
    expect(s0.results).toEqual([]);
    expect(s0.agents.map((a) => [a.id, a.state])).toEqual([
      ["claude", "not_installed"],
      ["codex", "not_installed"],
      ["agy", "not_installed"],
      ["pi", "not_installed"],
    ]);
    expect(s0.agents.find((a) => a.id === "claude")?.cliVersion).toBe("2.1.332");
    expect(s0.removeFiles).toEqual([]);
    expect(s0.installFiles.map((f) => [f.target, f.action, f.displayPath])).toEqual([
      ["claude", "create", `~/.claude/hooks/${HOOK_SCRIPT_NAME}`],
      ["claude", "create", `~/.claude/hooks/${CLAUDE_STATUSLINE_SCRIPT_NAME}`],
      ["claude", "create", "~/.claude/settings.json"],
      ["codex", "create", `~/.codex/hooks/${HOOK_SCRIPT_NAME}`],
      ["codex", "create", "~/.codex/hooks.json"],
      ["agy", "create", `~/.gemini/config/hooks/${HOOK_SCRIPT_NAME}`],
      ["agy", "create", "~/.gemini/config/hooks.json"],
      ["pi", "create", `~/.pi/agent/extensions/${PI_HOOK_EXT_NAME}`],
    ]);

    // 2. Install all 4 -> all become installed, notifyOverviewDirty called once
    const installed = await call({ action: "install" });
    expect(installed.ok).toBe(true);
    expect(onDirty).toHaveBeenCalledTimes(1);
    expect(installed.results.map((r) => [r.id, r.outcome])).toEqual([
      ["claude", "installed"],
      ["codex", "installed"],
      ["agy", "installed"],
      ["pi", "installed"],
    ]);
    expect(installed.agents.every((a) => a.state === "installed")).toBe(true);
    expect(installed.installFiles).toEqual([]);
    expect(installed.removeFiles.length).toBeGreaterThanOrEqual(7);

    // 3. Idempotent re-install -> unchanged
    const rerun = await call({ action: "install" });
    expect(rerun.results.every((r) => r.outcome === "unchanged")).toBe(true);
    expect(rerun.agents.every((a) => a.state === "installed")).toBe(true);

    // 4. Outdated via script diff (older managed hook script for codex + pi)
    await writeFile(
      join(codexDir, "hooks", HOOK_SCRIPT_NAME),
      `#!/bin/sh\n# ${TMUX_HOOK_MARKER} (codex)\nexit 0\n`,
      { mode: 0o755 },
    );
    await writeFile(
      join(piDir, "extensions", PI_HOOK_EXT_NAME),
      `// ${TMUX_HOOK_MARKER} (pi)\nexport default function () {}\n`,
      { mode: 0o644 },
    );
    const sOutdatedScript = await call({ action: "status" });
    expect(sOutdatedScript.agents.find((a) => a.id === "codex")?.state).toBe("outdated");
    expect(sOutdatedScript.agents.find((a) => a.id === "pi")?.state).toBe("outdated");
    expect(sOutdatedScript.agents.find((a) => a.id === "codex")?.installFiles).toEqual([
      {
        path: join(codexDir, "hooks", HOOK_SCRIPT_NAME),
        displayPath: `~/.codex/hooks/${HOOK_SCRIPT_NAME}`,
        action: "update",
        target: "codex",
      },
    ]);

    // 5. Outdated via config diff (Claude installed at 2.1.332, now checked against 2.1.335 which adds Interrupt)
    const call335 = createHooksRpcCaller({
      home,
      agents: { claude: "2.1.335", codex: "0.172.0", agy: "1.5.25", pi: "1.8.0" },
    });
    const sOutdatedConfig = await call335({ action: "status" });
    const claude335 = sOutdatedConfig.agents.find((a) => a.id === "claude");
    expect(claude335?.state).toBe("outdated");
    expect(claude335?.installFiles).toEqual([
      {
        path: join(claudeDir, "settings.json"),
        displayPath: "~/.claude/settings.json",
        action: "modify",
        target: "claude",
      },
    ]);

    // 6. Outdated when managed config exists even if hook script was removed
    await rm(join(agyDir, "hooks", HOOK_SCRIPT_NAME));
    const sMissingScript = await call({ action: "status" });
    const agyMissing = sMissingScript.agents.find((a) => a.id === "agy");
    expect(agyMissing?.state).toBe("outdated");
    expect(agyMissing?.installFiles).toEqual([
      {
        path: join(agyDir, "hooks", HOOK_SCRIPT_NAME),
        displayPath: `~/.gemini/config/hooks/${HOOK_SCRIPT_NAME}`,
        action: "create",
        target: "agy",
      },
    ]);

    // 7. Unsupported when Claude < 1.0.62 and agy < 1.5.22
    const callOld = createHooksRpcCaller({
      home,
      agents: { claude: "1.0.61", codex: "0.172.0", agy: "1.5.21", pi: "1.8.0" },
    });
    const sOld = await callOld({ action: "status" });
    expect(sOld.agents.find((a) => a.id === "claude")?.state).toBe("unsupported");
    expect(sOld.agents.find((a) => a.id === "claude")?.installFiles).toEqual([]);
    expect(sOld.agents.find((a) => a.id === "agy")?.state).toBe("unsupported");
    expect(sOld.agents.find((a) => a.id === "agy")?.installFiles).toEqual([]);
  });

  it("supports per-target install and remove while keeping untouched agents and shared state intact", async () => {
    const home = join(dir, "targeted-home");
    const { claudeDir, codexDir } = await createAllProfileDirs(home);
    const call = createHooksRpcCaller({
      home,
      agents: { claude: "2.1.332", codex: "0.172.0", agy: "1.5.25", pi: "1.8.0" },
    });

    // Install only claude and codex
    const inst = await call({ action: "install", targets: ["claude", "codex"] });
    expect(inst.ok).toBe(true);
    expect(inst.results.map((r) => [r.id, r.outcome])).toEqual([
      ["claude", "installed"],
      ["codex", "installed"],
    ]);
    expect(inst.agents.map((a) => [a.id, a.state])).toEqual([
      ["claude", "installed"],
      ["codex", "installed"],
      ["agy", "not_installed"],
      ["pi", "not_installed"],
    ]);

    // Seed a shared tmux-sessions state record; removing ONLY claude must preserve it because codex is still installed.
    const stateFile = join(home, ".local", "state", "paseo-mux", "tmux-sessions", "pane-1.json");
    await mkdir(join(home, ".local", "state", "paseo-mux", "tmux-sessions"), { recursive: true });
    await writeFile(stateFile, '{"paneId":"%1"}\n');

    const remClaude = await call({ action: "remove", targets: ["claude"] });
    expect(remClaude.ok).toBe(true);
    expect(remClaude.results.map((r) => [r.id, r.outcome])).toEqual([["claude", "removed"]]);
    expect(existsSync(join(claudeDir, "hooks", HOOK_SCRIPT_NAME))).toBe(false);
    expect(existsSync(join(codexDir, "hooks", HOOK_SCRIPT_NAME))).toBe(true);
    expect(existsSync(stateFile)).toBe(true);

    // Removing the last remaining hook (codex) cleans up the shared state dir too.
    const remCodex = await call({ action: "remove", targets: ["codex"] });
    expect(remCodex.ok).toBe(true);
    expect(existsSync(join(codexDir, "hooks", HOOK_SCRIPT_NAME))).toBe(false);
    expect(existsSync(stateFile)).toBe(false);
  });

  it("refuses to overwrite foreign hook scripts, foreign config hooks, and symlinks, and chains a custom Claude statusLine", async () => {
    const home = join(dir, "foreign-home");
    const { claudeDir, codexDir, agyDir, piDir } = await createAllProfileDirs(home);

    // Foreign hook script at codex
    const foreignCodexHook = join(codexDir, "hooks", HOOK_SCRIPT_NAME);
    await mkdir(join(codexDir, "hooks"), { recursive: true });
    await writeFile(foreignCodexHook, "#!/bin/sh\necho custom-codex\n", { mode: 0o755 });

    // Custom user statusLine & foreign user hook in Claude settings.json
    const claudeSettings = join(claudeDir, "settings.json");
    await writeFile(
      claudeSettings,
      JSON.stringify(
        {
          statusLine: { type: "command", command: "/usr/local/bin/my-statusline.sh" },
          hooks: {
            SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/my-hook.sh" }] }],
          },
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    await chmod(claudeSettings, 0o600);

    // Symlinked agy hooks.json (Nix/Stow managed)
    const outsideAgyConfig = join(dir, "outside-agy-hooks.json");
    await writeFile(outsideAgyConfig, '{"custom":{"SessionStart":[]}}\n');
    const agyConfigSymlink = join(agyDir, "hooks.json");
    await symlink(outsideAgyConfig, agyConfigSymlink);

    // Dangling symlink at Pi extension path
    const piExtDir = join(piDir, "extensions");
    await mkdir(piExtDir, { recursive: true });
    const piSymlink = join(piExtDir, PI_HOOK_EXT_NAME);
    await symlink(join(dir, "does-not-exist.ts"), piSymlink);

    const call = createHooksRpcCaller({
      home,
      agents: { claude: "2.1.332", codex: "0.172.0", agy: "1.5.25", pi: "1.8.0" },
    });

    const st = await call({ action: "status" });
    expect(st.agents.find((a) => a.id === "codex")?.foreignConflict).toBe(true);
    expect(st.agents.find((a) => a.id === "codex")?.installFiles).toEqual([]);
    expect(st.agents.find((a) => a.id === "agy")?.foreignConflict).toBe(true);
    expect(st.agents.find((a) => a.id === "agy")?.installFiles.some((f) => f.path === agyConfigSymlink)).toBe(false);
    expect(st.agents.find((a) => a.id === "pi")?.foreignConflict).toBe(true);
    expect(st.agents.find((a) => a.id === "pi")?.installFiles).toEqual([]);
    // Claude plans the statusLine script and says the custom statusLine keeps running behind it
    const claudeStatus = st.agents.find((a) => a.id === "claude");
    expect(claudeStatus?.installFiles.some((f) => f.path.endsWith(CLAUDE_STATUSLINE_SCRIPT_NAME))).toBe(true);
    expect(claudeStatus?.detail).toContain(CHAINED_STATUSLINE_DETAIL);

    // Install: codex & pi skipped, agy symlink untouched, Claude installs hook, chains the custom statusLine, keeps user hook
    const inst = await call({ action: "install" });
    expect(inst.ok).toBe(true);
    expect(inst.results.find((r) => r.id === "codex")?.outcome).toBe("skipped");
    expect(inst.results.find((r) => r.id === "pi")?.outcome).toBe("skipped");
    expect(await readFile(foreignCodexHook, "utf8")).toBe("#!/bin/sh\necho custom-codex\n");
    expect((await lstat(agyConfigSymlink)).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideAgyConfig, "utf8")).toBe('{"custom":{"SessionStart":[]}}\n');
    expect((await lstat(piSymlink)).isSymbolicLink()).toBe(true);

    const slPath = join(claudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME);
    const parsedClaude = JSON.parse(await readFile(claudeSettings, "utf8"));
    expect(parsedClaude.statusLine).toEqual({
      type: "command",
      command: buildChainedStatusLineCommand(slPath, "/usr/local/bin/my-statusline.sh"),
    });
    expect(parsedClaude.hooks.SessionStart).toHaveLength(2);
    expect(existsSync(slPath)).toBe(true);
    expect((await stat(claudeSettings)).mode & 0o777).toBe(0o600);
    expect(inst.agents.find((a) => a.id === "claude")?.state).toBe("installed");

    // An unchained custom statusLine (hooks installed before chaining existed) is optional, not outdated,
    // while Install still offers to chain it.
    await writeFile(
      claudeSettings,
      `${JSON.stringify({ ...parsedClaude, statusLine: { type: "command", command: "/usr/local/bin/my-statusline.sh" } }, null, 2)}\n`,
    );
    const stUnchained = await call({ action: "status", targets: ["claude"] });
    expect(stUnchained.agents[0]?.state).toBe("installed");
    expect(stUnchained.installFiles.map((f) => f.path)).toEqual([claudeSettings]);
    expect((await call({ action: "install", targets: ["claude"] })).ok).toBe(true);

    // Remove: foreign files, custom hooks, and symlinks survive untouched; the custom statusLine is restored
    const rem = await call({ action: "remove" });
    expect(rem.ok).toBe(true);
    expect(await readFile(foreignCodexHook, "utf8")).toBe("#!/bin/sh\necho custom-codex\n");
    expect((await lstat(agyConfigSymlink)).isSymbolicLink()).toBe(true);
    expect(await readFile(outsideAgyConfig, "utf8")).toBe('{"custom":{"SessionStart":[]}}\n');
    expect((await lstat(piSymlink)).isSymbolicLink()).toBe(true);
    const afterClaude = JSON.parse(await readFile(claudeSettings, "utf8"));
    expect(afterClaude.statusLine).toEqual({ type: "command", command: "/usr/local/bin/my-statusline.sh" });
    expect(afterClaude.hooks.SessionStart).toEqual([
      { matcher: "startup", hooks: [{ type: "command", command: "/usr/local/bin/my-hook.sh" }] },
    ]);
  });

  it("enforces fail-closed version gating for old Claude (<1.0.62), old agy (<1.5.22), and unknown Claude (SessionStart only)", async () => {
    // 1. Old Claude (1.0.61) and old agy (1.5.21): refuse to write ANY files
    const oldHome = join(dir, "old-cli-home");
    const { claudeDir: oldClaudeDir, agyDir: oldAgyDir } = await createAllProfileDirs(oldHome);
    const callOld = createHooksRpcCaller({
      home: oldHome,
      agents: { claude: "1.0.61", agy: "1.5.21" },
    });
    const oldInst = await callOld({ action: "install", targets: ["claude", "agy"] });
    expect(oldInst.ok).toBe(true);
    expect(oldInst.results.map((r) => [r.id, r.outcome])).toEqual([
      ["claude", "skipped"],
      ["agy", "skipped"],
    ]);
    expect(existsSync(join(oldClaudeDir, "hooks", HOOK_SCRIPT_NAME))).toBe(false);
    expect(existsSync(join(oldClaudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME))).toBe(false);
    expect(existsSync(join(oldClaudeDir, "settings.json"))).toBe(false);
    expect(existsSync(join(oldAgyDir, "hooks", HOOK_SCRIPT_NAME))).toBe(false);
    expect(existsSync(join(oldAgyDir, "hooks.json"))).toBe(false);

    // Also verify prerelease below floor (1.0.62-beta.1, 1.5.22-rc.1) is treated as unsupported
    const preCall = createHooksRpcCaller({
      home: oldHome,
      agents: { claude: "1.0.62-beta.1", agy: "1.5.22-rc.1" },
    });
    const preStatus = await preCall({ action: "status", targets: ["claude", "agy"] });
    expect(preStatus.agents.map((a) => [a.id, a.state])).toEqual([
      ["claude", "unsupported"],
      ["agy", "unsupported"],
    ]);

    // 2. Unknown Claude version (null) -> fail-closed to SessionStart only (7 skippedEvents)
    const unknownHome = join(dir, "unknown-claude-home");
    const { claudeDir: unkClaudeDir } = await createAllProfileDirs(unknownHome);
    const callUnknown = createHooksRpcCaller({
      home: unknownHome,
      agents: { claude: null, agy: null },
    });
    const unkInst = await callUnknown({ action: "install", targets: ["claude", "agy"] });
    expect(unkInst.ok).toBe(true);
    expect(unkInst.results.map((r) => [r.id, r.outcome])).toEqual([
      ["claude", "installed"],
      ["agy", "installed"],
    ]);
    const unkSettings = JSON.parse(await readFile(join(unkClaudeDir, "settings.json"), "utf8"));
    expect(Object.keys(unkSettings.hooks)).toEqual(["SessionStart"]);
    expect(unkInst.agents.find((a) => a.id === "claude")?.skippedEvents).toHaveLength(7);

    // 3. Default async probeCliVersions path (no deps.cliVersions override) uses async runner, never blocks,
    // and probes ONLY adapter-declared agents (never paseo / herdr-core / rex / tmux backends, #393).
    const probeHome = join(dir, "probe-home");
    await createAllProfileDirs(probeHome);
    const seenProbeIds: string[] = [];
    setDefaultCliVersionRunner(async (target) => {
      seenProbeIds.push(target.id);
      if (target.id === "claude") return "2.1.335 (Claude Code)";
      if (target.id === "agy") return "1.5.25";
      return null;
    });
    const callProbed = createHooksRpcCaller({ home: probeHome, useDefaultProbe: true });
    const probedStatus = await callProbed({ action: "status" });
    expect(seenProbeIds).toEqual(["agy", "claude", "codex", "pi"]);
    expect(probedStatus.agents.find((a) => a.id === "claude")?.cliVersion).toBe("2.1.335");
    expect(probedStatus.agents.find((a) => a.id === "claude")?.skippedEvents).toEqual([]);
    expect(probedStatus.agents.find((a) => a.id === "agy")?.cliVersion).toBe("1.5.25");
    expect(probedStatus.agents.find((a) => a.id === "agy")?.state).toBe("not_installed");
  });

  it("maintains exact CLI-vs-RPC filesystem parity (paths, contents, and POSIX modes) for install and uninstall", async () => {
    const homeCli = join(dir, "parity-cli");
    const homeRpc = join(dir, "parity-rpc");
    const cliVersions = {
      claude: "2.1.332 (Claude Code)",
      codex: "0.172.0",
      agy: "1.5.25",
      pi: "1.8.0",
    };

    // Seed identical pre-existing configs, modes, foreign hooks, and custom statusLine in both homes.
    for (const home of [homeCli, homeRpc]) {
      const { claudeDir, codexDir, agyDir, piDir } = await createAllProfileDirs(home);

      const claudeSettings = join(claudeDir, "settings.json");
      await writeFile(
        claudeSettings,
        JSON.stringify(
          {
            theme: "dark",
            statusLine: { type: "command", command: "/opt/custom-statusline.sh" },
            hooks: {
              SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "/opt/user-claude-hook.sh" }] }],
            },
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
      await chmod(claudeSettings, 0o600);

      const codexHooks = join(codexDir, "hooks.json");
      await writeFile(
        codexHooks,
        JSON.stringify(
          {
            hooks: {
              SessionStart: [{ hooks: [{ type: "command", command: "/opt/user-codex-hook.sh" }] }],
            },
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
      await chmod(codexHooks, 0o600);

      const agyHooks = join(agyDir, "hooks.json");
      await writeFile(
        agyHooks,
        JSON.stringify({ "user-entry": { SessionStart: [{ type: "command", command: "/opt/user-agy.sh" }] } }, null, 2) +
          "\n",
        { mode: 0o600 },
      );
      await chmod(agyHooks, 0o600);

      await mkdir(join(piDir, "extensions"), { recursive: true });
      await writeFile(join(piDir, "extensions", "user-ext.ts"), "export default function () {}\n", { mode: 0o644 });
    }

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      // 1. Install parity
      expect(runInstallTmuxHooks(["--optional"], {}, homeCli, { cliVersions })).toBe(0);
      const callRpc = createHooksRpcCaller({ home: homeRpc, agents: cliVersions });
      const rpcInstall = await callRpc({ action: "install" });
      expect(rpcInstall.ok).toBe(true);

      const cliAfterInstall = await snapshotTree(homeCli, homeCli);
      const rpcAfterInstall = await snapshotTree(homeRpc, homeRpc);
      expect(rpcAfterInstall).toEqual(cliAfterInstall);

      // 2. Seed identical hook-written state + non-hook runtime state in both homes
      for (const home of [homeCli, homeRpc]) {
        const stateBase = join(home, ".local", "state", "paseo-mux");
        await mkdir(join(stateBase, "tmux-sessions"), { recursive: true, mode: 0o700 });
        await writeFile(join(stateBase, "tmux-sessions", "pane-42.json"), '{"paneId":"%42"}\n', { mode: 0o600 });
        await writeFile(join(stateBase, "claude-quota.json"), '{"updatedAt":"2026-01-01T00:00:00Z"}\n', { mode: 0o600 });
        // Non-hook runtime state must survive hook-only removal in both CLI and RPC
        await writeFile(join(stateBase, "agy-quota.json"), '{"updatedAt":"2026-01-01T00:00:00Z"}\n', { mode: 0o600 });
        await writeFile(join(stateBase, "finished-unseen.json"), '{"version":1,"entries":[]}\n', { mode: 0o600 });
      }

      // 3. Uninstall parity
      expect(runInstallTmuxHooks(["--uninstall"], {}, homeCli)).toBe(0);
      const rpcRemove = await callRpc({ action: "remove" });
      expect(rpcRemove.ok).toBe(true);

      const cliAfterRemove = await snapshotTree(homeCli, homeCli);
      const rpcAfterRemove = await snapshotTree(homeRpc, homeRpc);
      expect(rpcAfterRemove).toEqual(cliAfterRemove);

      // Sanity check: non-hook runtime state survived in both
      expect(existsSync(join(homeRpc, ".local", "state", "paseo-mux", "agy-quota.json"))).toBe(true);
      expect(existsSync(join(homeRpc, ".local", "state", "paseo-mux", "finished-unseen.json"))).toBe(true);
      expect(existsSync(join(homeRpc, ".local", "state", "paseo-mux", "tmux-sessions", "pane-42.json"))).toBe(false);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("handles foreign statusLine script file safely without overwriting it", async () => {
    const home = join(dir, "foreign-statusline-script");
    const { claudeDir } = await createAllProfileDirs(home);
    const slPath = join(claudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME);
    await mkdir(join(claudeDir, "hooks"), { recursive: true });
    await writeFile(slPath, "#!/bin/sh\necho user-owned-statusline\n", { mode: 0o755 });

    const call = createHooksRpcCaller({
      home,
      agents: { claude: "2.1.332" },
    });

    const st = await call({ action: "status", targets: ["claude"] });
    expect(st.agents[0]?.foreignConflict).toBe(true);
    expect(st.agents[0]?.foreignFiles).toEqual([`~/.claude/hooks/${CLAUDE_STATUSLINE_SCRIPT_NAME}`]);
    expect(st.installFiles.some((f) => f.path === slPath)).toBe(false);

    const inst = await call({ action: "install", targets: ["claude"] });
    expect(inst.ok).toBe(true);
    expect(await readFile(slPath, "utf8")).toBe("#!/bin/sh\necho user-owned-statusline\n");
    expect(inst.agents.find((a) => a.id === "claude")?.state).toBe("installed");

    // StatusLine script with our marker but outdated contents IS marked outdated and updated on install
    await writeFile(slPath, `#!/bin/sh\n# ${CLAUDE_STATUSLINE_MARKER}\nexit 0\n`, { mode: 0o755 });
    const stOutdated = await call({ action: "status", targets: ["claude"] });
    expect(stOutdated.agents[0]?.state).toBe("outdated");
    expect(stOutdated.agents[0]?.installFiles.some((f) => f.path === slPath && f.action === "update")).toBe(true);
  });
});
