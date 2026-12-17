import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearCliVersionsCache,
  execCliVersion,
  probeCliVersions,
  probeRexBinaryStatus,
  sanitizeCliVersion,
  setDefaultCliVersionRunner,
  type AgentCliVersionTarget,
  type CliVersionRunner,
  type CliVersionTarget,
} from "../server/cli-versions.js";
import { MAX_CLI_VERSION_CHARS } from "../server/diagnostics.js";
import { buildAgentCliVersionTargets, defaultAgentCliVersionTargets, harnesses } from "../server/harness/registry.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cli-versions-test-"));
  tempDirs.push(dir);
  return dir;
}

async function writeExecScript(dir: string, name: string, body: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

afterEach(async () => {
  clearCliVersionsCache();
  setDefaultCliVersionRunner(async () => null);
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("sanitizeCliVersion", () => {
  it("normalizes real backend and agent CLI version strings cleanly", () => {
    expect(sanitizeCliVersion("hc 0.1.23\n", "/Users/bob")).toBe("hc 0.1.23");
    expect(sanitizeCliVersion("2.1.332 (Claude Code)\n", "/Users/bob")).toBe("2.1.332 (Claude Code)");
    expect(sanitizeCliVersion("codex-cli 0.174.0\n", "/Users/bob")).toBe("codex-cli 0.174.0");
    expect(sanitizeCliVersion("1.8.0\n", "/Users/bob")).toBe("1.8.0");
    expect(sanitizeCliVersion("1.5.25\n", "/Users/bob")).toBe("1.5.25");
    expect(sanitizeCliVersion("tmux 3.5a\n", "/Users/bob")).toBe("tmux 3.5a");
    expect(sanitizeCliVersion("rex 1.0.1\n", "/Users/bob")).toBe("rex 1.0.1");
  });

  it("picks the first non-empty trimmed line, strips ANSI/control chars, and returns null for blank inputs", () => {
    expect(sanitizeCliVersion("\n  \r\n\u001b[32mrex\t0.5.0\u001b[0m\u0007\ncommit abc123\n", "/Users/bob")).toBe("rex 0.5.0");
    expect(sanitizeCliVersion("", "/Users/bob")).toBeNull();
    expect(sanitizeCliVersion("   \n\t\r\n  ", "/Users/bob")).toBeNull();
    expect(sanitizeCliVersion("\u001b[31m\u001b[0m", "/Users/bob")).toBeNull();
    expect(sanitizeCliVersion(null, "/Users/bob")).toBeNull();
    expect(sanitizeCliVersion(undefined, "/Users/bob")).toBeNull();
  });

  it("abbreviates home paths before capping to MAX_CLI_VERSION_CHARS", () => {
    const out = sanitizeCliVersion(`${"v".repeat(110)} /Users/bob/.local/bin/tool`, "/Users/bob");
    expect(out).toHaveLength(MAX_CLI_VERSION_CHARS);
    expect(out).not.toContain("bob");
    expect(out).toBe(`${"v".repeat(110)} ~/.local/`);
  });
});

describe("probeCliVersions", () => {
  it("derives agent CLI targets from the harness registry (skipping adapters without cliVersion)", () => {
    const derived = buildAgentCliVersionTargets(harnesses);
    expect(derived).toEqual(defaultAgentCliVersionTargets);
    expect(derived.map((t) => [t.id, t.command, t.args])).toEqual([
      ["pi", "pi", ["--version"]],
      ["claude", "claude", ["--version"]],
      ["codex", "codex", ["--version"]],
      ["agy", "agy", ["--version"]],
    ]);
  });

  it("probes paseo, backend, and adapter-declared agent CLIs in parallel with expected args and REX_AUTOSTART=0", async () => {
    const seen: CliVersionTarget[] = [];
    const gates: Array<() => void> = [];
    const versions: Record<string, string | null> = {
      paseo: "0.20.3\n",
      herdrCore: "hc 0.1.23\n",
      rex: "rex 1.0.1\ncommit: abc123\n",
      tmux: "tmux 3.5a\n",
      claude: "2.1.332 (Claude Code)\n",
      codex: "codex-cli 0.174.0\n",
      pi: "1.8.0\n",
      agy: "1.5.25\n",
    };

    const run: CliVersionRunner = async (target) => {
      seen.push(target);
      await new Promise<void>((resolve) => {
        gates.push(resolve);
        if (gates.length === 8) {
          for (const release of gates) release();
        }
      });
      return versions[target.id] ?? null;
    };

    const result = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: defaultAgentCliVersionTargets,
      run,
    });

    expect(seen.map((t) => [t.id, t.command, t.args])).toEqual([
      ["paseo", "paseo", ["--version"]],
      ["herdrCore", "herdr-core", ["--version"]],
      ["rex", "rex", ["--autostart=false", "version"]],
      ["tmux", "tmux", ["-V"]],
      ["agy", "agy", ["--version"]],
      ["claude", "claude", ["--version"]],
      ["codex", "codex", ["--version"]],
      ["pi", "pi", ["--version"]],
    ]);
    expect(seen.find((t) => t.id === "rex")?.extraEnv).toEqual({ REX_AUTOSTART: "0" });
    expect(result).toEqual({
      paseo: "0.20.3",
      backends: {
        herdrCore: "hc 0.1.23",
        rex: "rex 1.0.1",
        tmux: "tmux 3.5a",
      },
      agents: {
        agy: "1.5.25",
        claude: "2.1.332 (Claude Code)",
        codex: "codex-cli 0.174.0",
        pi: "1.8.0",
      },
    });
  });

  it("normalizes, deduplicates, and validates agent targets (rejecting invalid ids or empty commands/args)", async () => {
    const seen: string[] = [];
    const run: CliVersionRunner = async (target) => {
      seen.push(target.id);
      return `${target.id} 1.0.0`;
    };

    const candidates: AgentCliVersionTarget[] = [
      { id: "pi", command: "pi", args: ["--version"] },
      { id: "evil;rm -rf /", command: "sh", args: ["-c", "echo bad"] },
      { id: "bad-empty-cmd", command: "   ", args: ["--version"] },
      { id: "bad-empty-args", command: "tool", args: [] },
      { id: "claude", command: "claude", args: ["--version"] },
      { id: "pi", command: "pi-dup", args: ["--version"] },
    ];

    const res = await probeCliVersions({
      agents: candidates,
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      run,
    });

    expect(seen).toEqual(["paseo", "herdrCore", "rex", "tmux", "claude", "pi"]);
    expect(res).toEqual({
      paseo: "paseo 1.0.0",
      backends: {
        herdrCore: "herdrCore 1.0.0",
        rex: "rex 1.0.0",
        tmux: "tmux 1.0.0",
      },
      agents: {
        claude: "claude 1.0.0",
        pi: "pi 1.0.0",
      },
    });

    const backendOnly = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      run,
    });
    expect(backendOnly.agents).toEqual({});
  });

  it("expands leading ~ in rexBin setting", async () => {
    let rexCommand = "";
    const run: CliVersionRunner = async (target) => {
      if (target.id === "rex") rexCommand = target.command;
      return target.id === "rex" ? "rex 1.0.1" : null;
    };

    const res = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      rexBin: "~/custom/bin/rex",
      run,
    });
    expect(rexCommand).toBe("/Users/bob/custom/bin/rex");
    expect(res.backends.rex).toBe("rex 1.0.1");
  });

  it("caches results for TTL, deduplicates in-flight probes, isolates cache keys, and supports force/reset", async () => {
    let clock = 10_000;
    let calls = 0;
    let versionNum = 1;
    const run: CliVersionRunner = async (target) => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return target.id === "herdrCore" ? `hc 0.1.${versionNum}` : null;
    };

    const opts = {
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "pi", command: "pi", args: ["--version"] }] as const,
      ttlMs: 60_000,
      now: () => clock,
      run,
    };

    // Concurrent calls share one in-flight probe (paseo, herdrCore, rex[version + --version fallback], tmux, pi = 6 runner calls).
    const [a, b] = await Promise.all([probeCliVersions(opts), probeCliVersions(opts)]);
    expect(calls).toBe(6);
    expect(a.backends.herdrCore).toBe("hc 0.1.1");
    expect(b.backends.herdrCore).toBe("hc 0.1.1");

    // Mutating returned object does not corrupt cache.
    a.backends.herdrCore = "mutated";
    a.paseo = "mutated";
    const c = await probeCliVersions(opts);
    expect(calls).toBe(6);
    expect(c.backends.herdrCore).toBe("hc 0.1.1");
    expect(c.paseo).toBeNull();

    // Different rexBin re-probes only rex (primary + fallback = 2 calls), reusing cached paseo/herdrCore/tmux/pi.
    await probeCliVersions({ ...opts, rexBin: "/opt/rex" });
    expect(calls).toBe(8);

    // Different PATH isolates cache keys for every target (all 6 runner calls).
    await probeCliVersions({ ...opts, env: { PATH: "/opt/alt/bin" } });
    expect(calls).toBe(14);

    // Advancing within TTL still hits cache.
    clock += 59_999;
    versionNum = 2;
    const withinTtl = await probeCliVersions(opts);
    expect(calls).toBe(14);
    expect(withinTtl.backends.herdrCore).toBe("hc 0.1.1");

    // Advancing past TTL triggers a fresh probe.
    clock += 1;
    const expired = await probeCliVersions(opts);
    expect(calls).toBe(20);
    expect(expired.backends.herdrCore).toBe("hc 0.1.2");

    // force: true bypasses and refreshes cache.
    versionNum = 3;
    const forced = await probeCliVersions({ ...opts, force: true });
    expect(calls).toBe(26);
    expect(forced.backends.herdrCore).toBe("hc 0.1.3");
    const afterForce = await probeCliVersions(opts);
    expect(calls).toBe(26);
    expect(afterForce.backends.herdrCore).toBe("hc 0.1.3");

    // clearCliVersionsCache resets cache immediately.
    versionNum = 4;
    clearCliVersionsCache();
    const afterClear = await probeCliVersions(opts);
    expect(calls).toBe(32);
    expect(afterClear.backends.herdrCore).toBe("hc 0.1.4");

    // ttlMs: 0 bypasses cache every time.
    versionNum = 5;
    const uncached = await probeCliVersions({ ...opts, ttlMs: 0 });
    expect(calls).toBe(38);
    expect(uncached.backends.herdrCore).toBe("hc 0.1.5");
  });

  it("agentsOnly skips paseo and backend CLIs and shares per-target cache without poisoning backends (#393)", async () => {
    const clock = 10_000;
    const seen: string[] = [];
    const run: CliVersionRunner = async (target) => {
      seen.push(target.id);
      await new Promise((r) => setTimeout(r, 5));
      return `${target.id} 1.0.0`;
    };
    const agents: readonly AgentCliVersionTarget[] = [
      { id: "claude", command: "claude", args: ["--version"] },
      { id: "pi", command: "pi", args: ["--version"] },
    ];

    const agentsOnlyRes = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents,
      agentsOnly: true,
      ttlMs: 60_000,
      now: () => clock,
      run,
    });
    expect(seen).toEqual(["claude", "pi"]);
    expect(agentsOnlyRes).toEqual({
      paseo: null,
      backends: { herdrCore: null, rex: null, tmux: null },
      agents: { claude: "claude 1.0.0", pi: "pi 1.0.0" },
    });

    // A subsequent full probe (even with an explicit rexBin) reuses cached agent entries and probes only backends + paseo.
    seen.length = 0;
    const fullRes = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      rexBin: "/opt/rex",
      agents,
      ttlMs: 60_000,
      now: () => clock,
      run,
    });
    expect(seen).toEqual(["paseo", "herdrCore", "rex", "tmux"]);
    expect(fullRes).toEqual({
      paseo: "paseo 1.0.0",
      backends: { herdrCore: "herdrCore 1.0.0", rex: "rex 1.0.0", tmux: "tmux 1.0.0" },
      agents: { claude: "claude 1.0.0", pi: "pi 1.0.0" },
    });

    // A follow-up agentsOnly call hits the shared per-target cache with zero runner invocations.
    seen.length = 0;
    const cachedAgents = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "claude", command: "claude", args: ["--version"] }],
      agentsOnly: true,
      ttlMs: 60_000,
      now: () => clock,
      run,
    });
    expect(seen).toEqual([]);
    expect(cachedAgents.agents).toEqual({ claude: "claude 1.0.0" });

    // Concurrent agentsOnly + full probes coalesce in-flight agent probes instead of spawning duplicates.
    clearCliVersionsCache();
    seen.length = 0;
    const [concurrentAgents, concurrentFull] = await Promise.all([
      probeCliVersions({
        env: { PATH: "/usr/bin" },
        home: "/Users/bob",
        agents,
        agentsOnly: true,
        ttlMs: 60_000,
        now: () => clock,
        run,
      }),
      probeCliVersions({
        env: { PATH: "/usr/bin" },
        home: "/Users/bob",
        agents,
        ttlMs: 60_000,
        now: () => clock,
        run,
      }),
    ]);
    expect(seen.sort()).toEqual(["claude", "herdrCore", "paseo", "pi", "rex", "tmux"]);
    expect(concurrentAgents.agents).toEqual({ claude: "claude 1.0.0", pi: "pi 1.0.0" });
    expect(concurrentFull.agents).toEqual({ claude: "claude 1.0.0", pi: "pi 1.0.0" });
    expect(concurrentFull.backends.rex).toBe("rex 1.0.0");
  });

  it("skips fallbackArgs on ENOENT or timeout/signal errors from runner, while keeping fallback on non-zero exit (#393)", async () => {
    const enoentAttempts: (readonly string[])[] = [];
    const enoentRes = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "tool", command: "tool", args: ["version"], fallbackArgs: [["--version"]] }],
      agentsOnly: true,
      ttlMs: 0,
      run: async (target) => {
        enoentAttempts.push(target.args);
        throw Object.assign(new Error("spawn tool ENOENT"), { code: "ENOENT" });
      },
    });
    expect(enoentAttempts).toEqual([["version"]]);
    expect(enoentRes.agents.tool).toBeNull();

    const timeoutAttempts: (readonly string[])[] = [];
    const timeoutRes = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "tool", command: "tool", args: ["version"], fallbackArgs: [["--version"]] }],
      agentsOnly: true,
      ttlMs: 0,
      run: async (target) => {
        timeoutAttempts.push(target.args);
        throw Object.assign(new Error("Command timed out"), { code: null, killed: true, signal: "SIGTERM" });
      },
    });
    expect(timeoutAttempts).toEqual([["version"]]);
    expect(timeoutRes.agents.tool).toBeNull();

    const exit2Attempts: (readonly string[])[] = [];
    const exit2Res = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "tool", command: "tool", args: ["version"], fallbackArgs: [["--version"]] }],
      agentsOnly: true,
      ttlMs: 0,
      run: async (target) => {
        exit2Attempts.push(target.args);
        if (target.args[0] === "version") {
          throw Object.assign(new Error("unknown flag"), { code: 2, killed: false, signal: null });
        }
        return "tool 2.0.0";
      },
    });
    expect(exit2Attempts).toEqual([["version"], ["--version"]]);
    expect(exit2Res.agents.tool).toBe("tool 2.0.0");
  });

  it("falls back to rex --version only when rex version fails", async () => {
    const rexArgsTried: (readonly string[])[] = [];
    const res = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      ttlMs: 0,
      run: async (target) => {
        if (target.id !== "rex") return null;
        rexArgsTried.push(target.args);
        if (target.args[1] === "version") return null;
        if (target.args[1] === "--version") return "rex 0.9.9-legacy";
        return null;
      },
    });
    expect(rexArgsTried).toEqual([["--autostart=false", "version"], ["--autostart=false", "--version"]]);
    expect(res.backends.rex).toBe("rex 0.9.9-legacy");

    // When `version` succeeds, `--version` is not invoked.
    const primaryOnly: (readonly string[])[] = [];
    const res2 = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      ttlMs: 0,
      run: async (target) => {
        if (target.id !== "rex") return null;
        primaryOnly.push(target.args);
        return "rex 1.0.1\ncommit: abc123";
      },
    });
    expect(primaryOnly).toEqual([["--autostart=false", "version"]]);
    expect(res2.backends.rex).toBe("rex 1.0.1");
  });

  it("never throws when a runner rejects and sanitizes unsanitized runner outputs", async () => {
    const run: CliVersionRunner = async (target) => {
      if (target.id === "herdrCore") throw new Error("boom");
      if (target.id === "tmux") return "\n  \u001b[36mtmux 3.8\u001b[0m  \nextra";
      if (target.id === "pi") return "/Users/bob/.local/bin/pi 1.8.0";
      return null;
    };

    const res = await probeCliVersions({
      env: { PATH: "/usr/bin" },
      home: "/Users/bob",
      agents: [{ id: "pi", command: "pi", args: ["--version"] }],
      run,
    });

    expect(res).toEqual({
      paseo: null,
      backends: { herdrCore: null, rex: null, tmux: "tmux 3.8" },
      agents: { pi: "~/.local/bin/pi 1.8.0" },
    });
  });

  it("uses the default runner configured via setDefaultCliVersionRunner", async () => {
    setDefaultCliVersionRunner(async (target) => (target.id === "tmux" ? "tmux 3.9" : null));
    const res = await probeCliVersions({ env: { PATH: "/usr/bin" }, home: "/Users/bob" });
    expect(res).toEqual({
      paseo: null,
      backends: { herdrCore: null, rex: null, tmux: "tmux 3.9" },
      agents: {},
    });
  });
});

describe("execCliVersion (real subprocesses via temp stub scripts)", () => {
  it("captures stdout, falls back to stderr, closes stdin immediately, and passes --autostart=false + REX_AUTOSTART=0", async () => {
    const binDir = await makeTempDir();
    await writeExecScript(binDir, "paseo", 'printf "0.20.3\\n"');
    await writeExecScript(binDir, "herdr-core", 'printf "hc 0.1.23\\n"');
    // Mimics real Superlogical `rex 1.0.1` which supports `rex --autostart=false version` and rejects `--version` with exit 2:
    await writeExecScript(
      binDir,
      "rex",
      'if [ "$1" = "--autostart=false" ] && [ "$2" = "version" ]; then printf "rex 1.0.1 autostart=%s\\ncommit: abc123\\n" "$REX_AUTOSTART"; exit 0; fi; printf "Error: unknown flag: %s\\n" "$2" >&2; exit 2',
    );
    await writeExecScript(binDir, "tmux", 'printf "tmux 3.5a\\n" >&2');
    // Mimics `agy --version` reading stdin until EOF before emitting version (using Node directly so minimal PATH works):
    await writeExecScript(
      binDir,
      "agy",
      `exec "${process.execPath}" -e "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('1.5.27\\n'))"`,
    );
    await writeExecScript(binDir, "pi", 'printf "%s/.local/bin/pi 1.8.0\\n" "$HOME"');

    const res = await probeCliVersions({
      env: { PATH: binDir, HOME: binDir },
      home: binDir,
      agents: [
        { id: "agy", command: "agy", args: ["--version"] },
        { id: "pi", command: "pi", args: ["--version"] },
        { id: "claude", command: "claude", args: ["--version"] },
      ],
      timeoutMs: 2_000,
      ttlMs: 0,
      run: execCliVersion,
    });

    expect(res).toEqual({
      paseo: "0.20.3",
      backends: {
        herdrCore: "hc 0.1.23",
        rex: "rex 1.0.1 autostart=0",
        tmux: "tmux 3.5a",
      },
      agents: {
        claude: null,
        pi: "~/.local/bin/pi 1.8.0",
        agy: "1.5.27",
      },
    });
  });

  it("falls back to --version when a stub rex binary rejects 'version'", async () => {
    const binDir = await makeTempDir();
    const logFile = join(binDir, "rex-calls.log");
    await writeExecScript(
      binDir,
      "rex",
      `printf "%s\\n" "$*" >> "${logFile}"\nif [ "$1" = "--autostart=false" ] && [ "$2" = "--version" ]; then printf "rex 0.9.0\\n"; exit 0; fi; exit 2`,
    );

    const res = await probeCliVersions({
      env: { PATH: binDir, HOME: binDir },
      home: binDir,
      timeoutMs: 2_000,
      ttlMs: 0,
      run: execCliVersion,
    });
    expect(res.backends.rex).toBe("rex 0.9.0");
    const logged = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(logged).toEqual(["--autostart=false version", "--autostart=false --version"]);
  });

  it("skips fallbackArgs after a primary timeout instead of doubling timeout latency (#393)", async () => {
    const binDir = await makeTempDir();
    const rexLog = join(binDir, "hang-rex.log");
    const hangRex = await writeExecScript(
      binDir,
      "hang-rex",
      `printf "%s\\n" "$*" >> "${rexLog}"\nexec "${process.execPath}" -e "setTimeout(() => process.stdout.write('late\\n'), 5000)"`,
    );
    const agentLog = join(binDir, "hang-agent.log");
    const hangAgent = await writeExecScript(
      binDir,
      "hang-agent",
      `printf "%s\\n" "$*" >> "${agentLog}"\nexec "${process.execPath}" -e "setTimeout(() => process.stdout.write('late\\n'), 5000)"`,
    );

    const res = await probeCliVersions({
      env: { PATH: binDir, HOME: binDir },
      home: binDir,
      rexBin: hangRex,
      agents: [{ id: "hang", command: hangAgent, args: ["version"], fallbackArgs: [["--version"], ["-v"]] }],
      timeoutMs: 500,
      ttlMs: 0,
      run: execCliVersion,
    });
    expect(res.backends.rex).toBeNull();
    expect(res.agents.hang).toBeNull();
    expect((await readFile(rexLog, "utf8")).trim().split("\n")).toEqual(["--autostart=false version"]);
    expect((await readFile(agentLog, "utf8")).trim().split("\n")).toEqual(["version"]);

    // probeRexBinaryStatus uses the same non-retryable fallback guard.
    const statusLog = join(binDir, "status-rex.log");
    const statusRex = await writeExecScript(
      binDir,
      "status-rex",
      `printf "%s\\n" "$*" >> "${statusLog}"\nexec "${process.execPath}" -e "setTimeout(() => process.stdout.write('late\\n'), 5000)"`,
    );
    const rexStatus = await probeRexBinaryStatus({
      env: { PATH: binDir },
      home: binDir,
      rexBin: statusRex,
      timeoutMs: 500,
      run: execCliVersion,
    });
    expect(rexStatus).toEqual({ resolvedPath: null, version: null });
    expect((await readFile(statusLog, "utf8")).trim().split("\n")).toEqual(["--autostart=false version"]);
  });

  it("returns null on non-zero exit, missing binary, timeout, and maxBuffer overflow", async () => {
    const binDir = await makeTempDir();
    const failing = await writeExecScript(binDir, "fail-cli", 'printf "oops\\n"; exit 1');
    // Use Node directly so minimal `PATH: binDir` cannot break `sleep` / `dd` / `tr` on Linux or macOS.
    const hanging = await writeExecScript(
      binDir,
      "hang-cli",
      `exec "${process.execPath}" -e "setTimeout(() => process.stdout.write('late\\n'), 5000)"`,
    );
    const noisy = await writeExecScript(
      binDir,
      "noisy-cli",
      `exec "${process.execPath}" -e "process.stdout.write('x'.repeat(32768))"`,
    );

    const baseOpts = {
      env: { PATH: binDir },
      home: binDir,
      timeoutMs: 250,
      maxBufferBytes: 4096,
    };

    const [failRes, missingRes, hangRes, noisyRes, noisyUnderLimitRes] = await Promise.all([
      execCliVersion({ id: "herdrCore", command: failing, args: ["--version"] }, baseOpts),
      execCliVersion({ id: "claude", command: join(binDir, "does-not-exist"), args: ["--version"] }, baseOpts),
      execCliVersion({ id: "codex", command: hanging, args: ["--version"] }, baseOpts),
      execCliVersion({ id: "pi", command: noisy, args: ["--version"] }, baseOpts),
      execCliVersion(
        { id: "pi", command: noisy, args: ["--version"] },
        { ...baseOpts, timeoutMs: 2_000, maxBufferBytes: 65536 },
      ),
    ]);

    expect(failRes).toBeNull();
    expect(missingRes).toBeNull();
    expect(hangRes).toBeNull();
    expect(noisyRes).toBeNull();
    // Confirms `noisy-cli` actually wrote >4 KiB (maxBuffer overflow) rather than failing to execute.
    expect(noisyUnderLimitRes).toBe("x".repeat(120));
  });
});
