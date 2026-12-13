import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkPaseoUsageGuard,
  clearPaseoUsageGuardCache,
  disablePaseoUsagePolling,
  PASEO_USAGE_GUARD_WARNING,
  resolvePaseoConfigPath,
} from "../server/paseo-usage-guard.js";
import { registerManagementRpcs } from "../server/rpc.js";
import { PASEO_CONFIG_BACKUP_PREFIX } from "../shared/persisted-names.js";
import { muxOverviewRpc, muxUsageGuardDisableRpc } from "../shared/rpc.js";
import { usageGuardBanner } from "../client/helpers-backend.js";
import {
  beginUsageGuardFix,
  dismissUsageGuardFix,
  failUsageGuardFix,
  INITIAL_USAGE_GUARD_FIX_STATE,
  resolveUsageGuardFixResult,
  usageGuardActionLabel,
} from "../client/usage-guard.js";
import { makeFakeAdapter } from "./fake-harness.js";
import { mockBackendRequest } from "./fake-backend.js";

let dir: string;
beforeEach(async () => {
  clearPaseoUsageGuardCache();
  dir = await mkdtemp(join(tmpdir(), "paseo-guard-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("checkPaseoUsageGuard", () => {
  it("reports safe=true when daemon.usage.enabled is explicitly false", async () => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: false }, secret: "do-not-leak" } }));
    const result = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(result).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
    expect(usageGuardBanner(result)).toBeNull();
  });

  it("reports safe=false with usageEnabled=true when daemon.usage.enabled is true", async () => {
    const customHome = join(dir, "custom-paseo");
    await mkdir(customHome, { recursive: true });
    const configPath = join(customHome, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: true } } }));
    const result = await checkPaseoUsageGuard({ home: dir, env: { PASEO_HOME: customHome } });
    expect(result).toEqual({ configPath, usageEnabled: true, safe: false, warning: PASEO_USAGE_GUARD_WARNING });
    expect(usageGuardBanner(result)).toContain(configPath);
    expect(usageGuardBanner(result)).toContain('"enabled": false');
  });

  it("reports safe=false with usageEnabled='default' when config.json is missing, malformed, or omits the flag", async () => {
    const missing = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(missing.usageEnabled).toBe("default");
    expect(missing.safe).toBe(false);
    expect(missing.warning).toBe(PASEO_USAGE_GUARD_WARNING);

    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    await writeFile(join(paseoHome, "config.json"), "{not-valid-json");
    const malformed = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(malformed.usageEnabled).toBe("default");
    expect(malformed.safe).toBe(false);

    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ daemon: {} }));
    const omitted = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(omitted.usageEnabled).toBe("default");
    expect(omitted.safe).toBe(false);
  });
});

describe("disablePaseoUsagePolling", () => {
  it("backs up existing config.json, writes atomically preserving unrelated keys and mode, and invalidates cache", async () => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    const original = {
      version: 1,
      pluginsEnabled: true,
      topSecretToken: "super-secret-top-value",
      daemon: {
        listen: "127.0.0.1:6767",
        relay: { enabled: false, url: "https://relay.internal.example" },
        usage: {
          enabled: true,
          intervalSec: 300,
          nestedCustom: { keep: [1, 2, 3] },
        },
      },
      extraList: ["alpha", "beta"],
    };
    const originalRaw = `${JSON.stringify(original, null, 4)}\n`;
    await writeFile(configPath, originalRaw, { mode: 0o600 });
    await chmod(configPath, 0o600);

    // Prime cache with unsafe state before disabling.
    const before = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(before.safe).toBe(false);
    expect(before.usageEnabled).toBe(true);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const fixedNow = Date.parse("2026-12-13T07:45:12.345Z");
    const result = await disablePaseoUsagePolling({ home: dir, env: {}, now: () => fixedNow });

    expect(result.status).toBe("updated");
    if (result.status !== "updated") throw new Error("expected updated");
    expect(result.configPath).toBe(configPath);
    expect(result.created).toBe(false);
    expect(result.restartRequired).toBe(true);
    expect(result.backupPath).toBe(join(paseoHome, `${PASEO_CONFIG_BACKUP_PREFIX}2026-12-13T07-45-12-345Z`));
    expect(result.guard).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });

    // Privacy: never log or return any unrelated keys/values from config.json.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("super-secret-top-value");
    expect(serialized).not.toContain("relay.internal.example");
    expect(serialized).not.toContain("intervalSec");
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();

    // Backup holds exact original raw bytes (including 4-space indentation).
    const backupRaw = await readFile(result.backupPath!, "utf8");
    expect(backupRaw).toBe(originalRaw);

    // Updated config preserves every unrelated key and sets only daemon.usage.enabled = false.
    const updatedRaw = await readFile(configPath, "utf8");
    expect(updatedRaw.endsWith("\n")).toBe(true);
    const updated = JSON.parse(updatedRaw) as Record<string, unknown>;
    expect(updated).toEqual({
      ...original,
      daemon: {
        ...original.daemon,
        usage: {
          ...original.daemon.usage,
          enabled: false,
        },
      },
    });

    // Preserved file permissions (0600) and left no temp files behind.
    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
      expect((await stat(result.backupPath!)).mode & 0o777).toBe(0o600);
    }
    const entries = await readdir(paseoHome);
    expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(entries.sort()).toEqual(["config.json", basename(result.backupPath!)].sort());

    // Immediate checkPaseoUsageGuard sees safe=true without clearing cache manually.
    const after = await checkPaseoUsageGuard({ home: dir, env: {} });
    expect(after).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });
  });

  it("allocates a unique backup filename if a backup with the same timestamp already exists", async () => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    const fixedNow = Date.parse("2026-12-13T08:00:00.000Z");
    const existingBackup = join(paseoHome, `${PASEO_CONFIG_BACKUP_PREFIX}2026-12-13T08-00-00-000Z`);
    await writeFile(existingBackup, "earlier-backup-content");
    await writeFile(configPath, JSON.stringify({ daemon: { usage: { enabled: true } } }));

    const result = await disablePaseoUsagePolling({ home: dir, env: {}, now: () => fixedNow });
    expect(result.status).toBe("updated");
    if (result.status !== "updated") throw new Error("expected updated");
    expect(result.backupPath).not.toBe(existingBackup);
    expect(basename(result.backupPath!)).toMatch(/^config\.json\.paseo-mux-backup-2026-12-13T08-00-00-000Z-[0-9a-f]{6}$/);
    expect(await readFile(existingBackup, "utf8")).toBe("earlier-backup-content");
  });

  it("creates parent directory and minimal structure with restrictive permissions when config.json does not exist", async () => {
    const nestedHome = join(dir, "nested", "custom-paseo-home");
    const configPath = resolvePaseoConfigPath({ home: dir, env: { PASEO_HOME: nestedHome } });
    expect(configPath).toBe(join(nestedHome, "config.json"));

    const result = await disablePaseoUsagePolling({ home: dir, env: { PASEO_HOME: nestedHome } });
    expect(result).toEqual({
      status: "updated",
      configPath,
      backupPath: null,
      created: true,
      restartRequired: true,
      guard: { configPath, usageEnabled: false, safe: true, warning: null },
    });

    const content = await readFile(configPath, "utf8");
    expect(content).toBe(`${JSON.stringify({ daemon: { usage: { enabled: false } } }, null, 2)}\n`);
    if (process.platform !== "win32") {
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    }
    const entries = await readdir(nestedHome);
    expect(entries).toEqual(["config.json"]);
  });

  it("resolves relative PASEO_HOME identically to checkPaseoUsageGuard", async () => {
    const rel = "rel-paseo";
    const expectedPath = join(dir, rel, "config.json");
    expect(resolvePaseoConfigPath({ home: dir, env: { PASEO_HOME: rel } })).toBe(expectedPath);

    const result = await disablePaseoUsagePolling({ home: dir, env: { PASEO_HOME: rel } });
    expect(result.status).toBe("updated");
    expect(result.configPath).toBe(expectedPath);
    expect((await checkPaseoUsageGuard({ home: dir, env: { PASEO_HOME: rel } })).safe).toBe(true);
  });

  it("returns already_disabled without rewriting config.json or creating a backup when already false", async () => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    const original = '{"daemon":{"usage":{"enabled":false}},"keep":1}';
    await writeFile(configPath, original);

    const result = await disablePaseoUsagePolling({ home: dir, env: {} });
    expect(result).toEqual({
      status: "already_disabled",
      configPath,
      backupPath: null,
      created: false,
      restartRequired: false,
      guard: { configPath, usageEnabled: false, safe: true, warning: null },
    });
    expect(await readFile(configPath, "utf8")).toBe(original);
    expect(await readdir(paseoHome)).toEqual(["config.json"]);
  });

  it.each([
    { label: "corrupt JSON", content: "{not-valid-json secret-leak-token", reason: "invalid_json" as const },
    { label: "empty file", content: "   ", reason: "invalid_json" as const },
    { label: "array root", content: '["secret-item"]', reason: "invalid_root" as const },
    { label: "null root", content: "null", reason: "invalid_root" as const },
    { label: "primitive root", content: '"secret-string"', reason: "invalid_root" as const },
    { label: "null daemon", content: '{"daemon":null,"secret":"x"}', reason: "invalid_daemon" as const },
    { label: "array daemon", content: '{"daemon":["x"]}', reason: "invalid_daemon" as const },
    { label: "primitive daemon", content: '{"daemon":"bad-secret"}', reason: "invalid_daemon" as const },
    { label: "null daemon.usage", content: '{"daemon":{"usage":null}}', reason: "invalid_usage" as const },
    { label: "array daemon.usage", content: '{"daemon":{"usage":[true]}}', reason: "invalid_usage" as const },
    { label: "boolean daemon.usage", content: '{"daemon":{"usage":true}}', reason: "invalid_usage" as const },
  ])("refuses $label without writing or creating a backup", async ({ content, reason }) => {
    const paseoHome = join(dir, ".paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    await writeFile(configPath, content);

    const result = await disablePaseoUsagePolling({ home: dir, env: {} });
    expect(result.status).toBe("refused");
    if (result.status !== "refused") throw new Error("expected refused");
    expect(result.reason).toBe(reason);
    expect(result.backupPath).toBeNull();
    expect(result.configPath).toBe(configPath);
    expect(result.message).toContain("left untouched");
    expect(result.message).toContain('"enabled": false');
    expect(result.message).toContain("restart the Paseo daemon");
    // Privacy: no secret values from the file appear in the refusal output.
    expect(JSON.stringify(result)).not.toContain("secret");
    // File untouched and no backup or temp files created.
    expect(await readFile(configPath, "utf8")).toBe(content);
    expect(await readdir(paseoHome)).toEqual(["config.json"]);
  });

  it("refuses when config.json is a directory or a dangling symlink without creating backups", async () => {
    const paseoHome = join(dir, ".paseo");
    const configDir = join(paseoHome, "config.json");
    await mkdir(configDir, { recursive: true });

    const dirRes = await disablePaseoUsagePolling({ home: dir, env: {} });
    expect(dirRes.status).toBe("refused");
    if (dirRes.status !== "refused") throw new Error("expected refused");
    expect(dirRes.reason).toBe("not_a_file");
    expect(await readdir(paseoHome)).toEqual(["config.json"]);

    const linkHome = join(dir, "link-paseo");
    await mkdir(linkHome, { recursive: true });
    await symlink(join(dir, "does-not-exist.json"), join(linkHome, "config.json"));
    const linkRes = await disablePaseoUsagePolling({ home: dir, env: { PASEO_HOME: linkHome } });
    expect(linkRes.status).toBe("refused");
    if (linkRes.status !== "refused") throw new Error("expected refused");
    expect(linkRes.reason).toBe("not_a_file");
    expect(await readdir(linkHome)).toEqual(["config.json"]);
  });
});

describe("mux.usage-guard.disable RPC integration", () => {
  it("disables usage polling via RPC and makes subsequent mux.overview immediately report safe=true", async () => {
    const paseoHome = join(dir, "rpc-paseo");
    await mkdir(paseoHome, { recursive: true });
    const configPath = join(paseoHome, "config.json");
    await writeFile(configPath, JSON.stringify({ version: 1, daemon: { usage: { enabled: true }, relay: { enabled: false } } }));

    const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const stop = registerManagementRpcs(
      {
        handle: ((contract: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, handler);
        }) as never,
      },
      {
        readSettings: async () => ({ piEnabled: true }),
        backend: {
          connect: async () => ({ version: "0.9.3" }),
          request: mockBackendRequest(async (method) => {
            if (method === "workspace.list") return { type: "workspace_list", workspaces: [] };
            if (method === "tab.list") return { type: "tab_list", tabs: [] };
            if (method === "pane.list") return { type: "pane_list", panes: [] };
            if (method === "agent.list") return { type: "agent_list", agents: [] };
            return {};
          }),
        },
        harnesses: [makeFakeAdapter()],
        homedir: () => dir,
        env: { PASEO_HOME: paseoHome },
        now: () => Date.parse("2026-12-13T09:00:00.000Z"),
      },
    );

    const paseo = {
      agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) },
    };

    try {
      const overviewBefore = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo }));
      expect(overviewBefore.paseoUsageGuard).toEqual({
        configPath,
        usageEnabled: true,
        safe: false,
        warning: PASEO_USAGE_GUARD_WARNING,
      });

      const disableHandler = handlers.get(muxUsageGuardDisableRpc.name);
      expect(disableHandler).toBeDefined();
      const disableResult = muxUsageGuardDisableRpc.output.parse(await disableHandler!({}, { paseo }));
      expect(disableResult.status).toBe("updated");
      if (disableResult.status !== "updated") throw new Error("expected updated");
      expect(disableResult.restartRequired).toBe(true);
      expect(disableResult.backupPath).toBe(join(paseoHome, `${PASEO_CONFIG_BACKUP_PREFIX}2026-12-13T09-00-00-000Z`));
      expect(disableResult.guard).toEqual({ configPath, usageEnabled: false, safe: true, warning: null });

      const overviewAfter = muxOverviewRpc.output.parse(await handlers.get("mux.overview")!({}, { paseo }));
      expect(overviewAfter.paseoUsageGuard).toEqual({
        configPath,
        usageEnabled: false,
        safe: true,
        warning: null,
      });
    } finally {
      stop();
    }
  });
});

describe("client usage-guard state transitions", () => {
  it("transitions idle -> fixing -> fixed (updated with backup, created, already_disabled) with restart notice", () => {
    expect(INITIAL_USAGE_GUARD_FIX_STATE).toEqual({ status: "idle" });
    expect(usageGuardActionLabel(INITIAL_USAGE_GUARD_FIX_STATE)).toBe("Disable usage polling");

    const fixing = beginUsageGuardFix();
    expect(fixing).toEqual({ status: "fixing" });
    expect(usageGuardActionLabel(fixing)).toBe("Disabling…");

    const updatedWithBackup = resolveUsageGuardFixResult({
      status: "updated",
      configPath: "/home/u/.paseo/config.json",
      backupPath: "/home/u/.paseo/config.json.paseo-mux-backup-2026-12-13T09-00-00-000Z",
      created: false,
      restartRequired: true,
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null },
    });
    expect(updatedWithBackup.status).toBe("fixed");
    if (updatedWithBackup.status !== "fixed") throw new Error("expected fixed");
    expect(updatedWithBackup.title).toContain("restart Paseo daemon");
    expect(updatedWithBackup.message).toContain("backup saved to /home/u/.paseo/config.json.paseo-mux-backup-2026-12-13T09-00-00-000Z");
    expect(updatedWithBackup.message).toContain("Restart the Paseo daemon");

    const created = resolveUsageGuardFixResult({
      status: "updated",
      configPath: "/home/u/.paseo/config.json",
      backupPath: null,
      created: true,
      restartRequired: true,
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null },
    });
    expect(created.status).toBe("fixed");
    if (created.status !== "fixed") throw new Error("expected fixed");
    expect(created.message).toContain("Created /home/u/.paseo/config.json");
    expect(created.message).toContain("Restart the Paseo daemon");

    const already = resolveUsageGuardFixResult({
      status: "already_disabled",
      configPath: "/home/u/.paseo/config.json",
      backupPath: null,
      created: false,
      restartRequired: false,
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: false, safe: true, warning: null },
    });
    expect(already.status).toBe("fixed");
    if (already.status !== "fixed") throw new Error("expected fixed");
    expect(already.alreadyDisabled).toBe(true);
    expect(already.message).toContain("already disabled");

    expect(dismissUsageGuardFix()).toEqual(INITIAL_USAGE_GUARD_FIX_STATE);
  });

  it("transitions idle -> fixing -> refused on structured refusal or thrown RPC error with manual instructions", () => {
    const refused = resolveUsageGuardFixResult({
      status: "refused",
      configPath: "/home/u/.paseo/config.json",
      backupPath: null,
      reason: "invalid_json",
      message: 'Could not parse /home/u/.paseo/config.json as valid JSON; file was left untouched. Edit it manually to set "daemon": { "usage": { "enabled": false } }, then restart the Paseo daemon.',
      guard: { configPath: "/home/u/.paseo/config.json", usageEnabled: "default", safe: false, warning: PASEO_USAGE_GUARD_WARNING },
    });
    expect(refused.status).toBe("refused");
    if (refused.status !== "refused") throw new Error("expected refused");
    expect(refused.reason).toBe("invalid_json");
    expect(refused.message).toContain("left untouched");
    expect(refused.message).toContain('"enabled": false');
    expect(usageGuardActionLabel(refused)).toBe("Try again");

    const errored = failUsageGuardFix(new Error("EACCES: permission denied"), "/home/u/.paseo/config.json");
    expect(errored.status).toBe("refused");
    if (errored.status !== "refused") throw new Error("expected refused");
    expect(errored.reason).toBe("error");
    expect(errored.message).toContain("EACCES: permission denied");
    expect(errored.message).toContain("/home/u/.paseo/config.json");
    expect(errored.message).toContain('"enabled": false');
    expect(errored.message).toContain("restart the Paseo daemon");
    expect(usageGuardActionLabel(errored)).toBe("Try again");
  });
});
