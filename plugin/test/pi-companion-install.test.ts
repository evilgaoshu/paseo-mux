import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANION_NAME, main } from "../scripts/install-pi-companion.mjs";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { COMPANION_INSTALL_NAME } from "../shared/companion.js";
import { installPiCompanion, PI_COMPANION_MARKER, piCompanionDiagnostic, piCompanionInstallStatus } from "../server/harness/pi/companion-install.js";
import { COMPANION_SOURCE } from "../server/harness/pi/companion-source.js";

const SOURCE = fileURLToPath(new URL("../harness-extension/pi.ts", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/install-pi-companion.mjs", import.meta.url));
let home: string;
let output: string[];
const run = (argv: string[] = [], env: Record<string, string> = {}): number => main(argv, env, home) as number;
const agentDir = () => path.join(home, ".pi", "agent");
const target = () => path.join(agentDir(), "extensions", "paseo-mux-pi-input.ts");
const status = async (env: NodeJS.ProcessEnv = {}) => (await piCompanionInstallStatus(env, home)).state;
const read = (file: string) => fs.readFile(file, "utf8");
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
async function put(file: string, content: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "p4h-pi-home-"));
  output = [];
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((line: string) => { output.push(line); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

describe("Pi companion hash", () => {
  it("the bundled source is exactly the extension file, so the hash matches it", async () => {
    expect(COMPANION_SOURCE === await read(SOURCE), "run `npm run sync:companion-source` after changing harness-extension/pi.ts").toBe(true);
    expect(COMPANION_SHA256).toBe(createHash("sha256").update(await fs.readFile(SOURCE)).digest("hex"));
  });

  it("agrees on the file name and marker, and imports only Node built-ins at runtime", async () => {
    const source = await read(SOURCE);
    expect(COMPANION_NAME).toBe(COMPANION_INSTALL_NAME);
    expect(source.startsWith(PI_COMPANION_MARKER)).toBe(true);
    const specifiers = [...source.matchAll(/(?:from|import\()\s*"([^"]+)"/g)].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((name) => !name.startsWith("node:"))).toEqual([]);
  });
});

describe("installPiCompanion (the Install button)", () => {
  const install = (options: { replace?: boolean; env?: NodeJS.ProcessEnv } = {}) => installPiCompanion({ env: {}, ...options, home });

  it("refuses without a Pi profile and creates nothing", async () => {
    await expect(install()).rejects.toThrow("no Pi profile");
    expect(await exists(path.join(home, ".pi"))).toBe(false);
  });

  it("installs the bundled companion, stays idempotent, and updates its own outdated file", async () => {
    await fs.mkdir(agentDir(), { recursive: true });
    expect(await install()).toEqual({ state: "current", path: target() });
    expect(await read(target())).toBe(await read(SOURCE));
    expect((await fs.stat(target())).mode & 0o777).toBe(0o644);
    expect(await install()).toMatchObject({ state: "current" });
    await fs.writeFile(target(), `${PI_COMPANION_MARKER}\n// old\n`);
    expect(await status()).toBe("outdated");
    expect(await install()).toMatchObject({ state: "current" });
    expect((await fs.readdir(path.dirname(target()))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("leaves a foreign file alone unless asked to replace it, and never replaces a directory", async () => {
    await put(target(), "// someone else's extension\n");
    await expect(install()).rejects.toThrow("left untouched");
    expect(await read(target())).toBe("// someone else's extension\n");
    expect(await install({ replace: true })).toMatchObject({ state: "current" });
    await fs.rm(target());
    await fs.mkdir(target());
    await expect(install({ replace: true })).rejects.toThrow("is a directory");
  });

  it("replaces a link at the target instead of writing through it", async () => {
    const outside = path.join(home, "outside.ts");
    await fs.writeFile(outside, "outside\n");
    await fs.mkdir(path.dirname(target()), { recursive: true });
    await fs.symlink(outside, target());
    await expect(install()).rejects.toThrow("left untouched");
    expect(await install({ replace: true })).toMatchObject({ state: "current" });
    expect(await read(outside)).toBe("outside\n");
    expect((await fs.lstat(target())).isFile()).toBe(true);
  });

  it("follows PI_CODING_AGENT_DIR and refuses a profile inside ~/.omp", async () => {
    const custom = path.join(home, "custom-pi");
    await fs.mkdir(custom, { recursive: true });
    expect(await install({ env: { PI_CODING_AGENT_DIR: custom } })).toMatchObject({ state: "current", path: path.join(custom, "extensions", COMPANION_INSTALL_NAME) });
    const omp = path.join(home, ".omp", "agent");
    await fs.mkdir(omp, { recursive: true });
    await expect(install({ env: { PI_CODING_AGENT_DIR: omp } })).rejects.toThrow("inside ~/.omp");
    expect(await exists(path.join(omp, "extensions"))).toBe(false);
  });
});

describe("install-pi-companion", () => {
  it("skips cleanly, creating nothing, when there is no Pi profile", async () => {
    expect(run()).toBe(0);
    expect(run([], { PI_CODING_AGENT_DIR: path.join(home, "absent") })).toBe(0);
    expect(output.join("\n")).toContain("no Pi profile");
    expect(await fs.readdir(home)).toEqual([]);
    expect(await status()).toBe("missing");
  });

  it("exits 0 as a real process without a Pi profile", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT], { env: { HOME: home } });
    expect(stdout).toContain("Skipped the Pi input companion");
    expect(await fs.readdir(home)).toEqual([]);
  });

  it("installs, stays idempotent, updates its own file and uninstalls, leaving the backend's integration alone", async () => {
    const herdr = path.join(agentDir(), "extensions", "herdr-agent-state.ts");
    await put(herdr, "// herdr\n");
    const missingDiag = (await piCompanionDiagnostic({}, home)).diagnostic ?? "";
    expect(missingDiag).toContain("Enable input (or ⋯)");
    expect(missingDiag).toContain("press Install");
    expect(missingDiag).toContain("Settings → Plugins → Mux → Pi input companion");
    expect(missingDiag).not.toContain("Install companion");
    expect(run()).toBe(0);
    expect(await read(target())).toBe(await read(SOURCE));
    expect(await status()).toBe("current");
    expect(await piCompanionDiagnostic({}, home)).toEqual({ ok: true });
    expect(run()).toBe(0);
    expect(output.at(-1)).toContain("already current");

    await put(target(), `${PI_COMPANION_MARKER} older\n`);
    expect(await status()).toBe("outdated");
    const outdatedDiag = (await piCompanionDiagnostic({}, home)).diagnostic ?? "";
    expect(outdatedDiag).toContain("outdated");
    expect(outdatedDiag).toContain("Enable input (or ⋯)");
    expect(outdatedDiag).toContain("press Update");
    expect(outdatedDiag).toContain("Update companion");
    expect(outdatedDiag).toContain("Settings → Plugins → Mux → Pi input companion");
    expect(outdatedDiag).not.toContain("Install companion");
    expect(outdatedDiag).not.toContain("press Install");
    expect(run()).toBe(0);
    expect(await status()).toBe("current");

    expect(run(["--uninstall"])).toBe(0);
    expect(await exists(target())).toBe(false);
    expect(run(["--uninstall"])).toBe(0);
    expect(await fs.readdir(path.dirname(target()))).toEqual(["herdr-agent-state.ts"]);
    expect(await read(herdr)).toBe("// herdr\n");
  });

  it("refuses a foreign file unless forced, and stays non-fatal under --optional", async () => {
    await put(target(), "// mine\n");
    expect(await status()).toBe("foreign");
    const foreignDiag = (await piCompanionDiagnostic({}, home)).diagnostic ?? "";
    expect(foreignDiag).toContain("Enable input (or ⋯)");
    expect(foreignDiag).toContain("confirm Replace");
    expect(foreignDiag).toContain("Replace file");
    expect(foreignDiag).toContain("Settings → Plugins → Mux → Pi input companion");
    expect(foreignDiag).not.toContain("Install companion");
    expect(run()).toBe(1);
    expect(run(["--optional"])).toBe(0);
    expect(run(["--uninstall"])).toBe(1);
    expect(await read(target())).toBe("// mine\n");
    expect(run(["--force"])).toBe(0);
    expect(await status()).toBe("current");
    await put(target(), "// mine again\n");
    expect(run(["--uninstall", "--force"])).toBe(0);
    expect(await exists(target())).toBe(false);
    await fs.mkdir(target(), { recursive: true });
    expect(run()).toBe(1);
    expect(run(["--optional"])).toBe(0);
  });

  it("never writes through a link", async () => {
    const herdr = path.join(agentDir(), "extensions", "herdr-agent-state.ts");
    await put(herdr, `${PI_COMPANION_MARKER} not really\n`);
    await fs.symlink(herdr, target());
    expect(await status()).toBe("foreign");
    expect(run()).toBe(1);
    expect(run(["--uninstall"])).toBe(1);
    expect(run(["--force"])).toBe(0);
    expect((await fs.lstat(target())).isSymbolicLink()).toBe(false);
    expect(await read(herdr)).toBe(`${PI_COMPANION_MARKER} not really\n`);
  });

  it("follows PI_CODING_AGENT_DIR and ignores PI_CONFIG_DIR", async () => {
    const custom = path.join(home, "profiles", "pi");
    await fs.mkdir(custom, { recursive: true });
    await fs.mkdir(agentDir(), { recursive: true });
    for (const value of [custom, "~/profiles/pi", `file://${custom}`]) {
      expect(run(["--print-path"], { PI_CODING_AGENT_DIR: value })).toBe(0);
      expect(output.at(-1)).toBe(path.join(custom, "extensions", COMPANION_NAME));
    }
    expect(run([], { PI_CODING_AGENT_DIR: custom })).toBe(0);
    expect(await status({ PI_CODING_AGENT_DIR: custom })).toBe("current");
    expect(await exists(target())).toBe(false);

    await fs.mkdir(path.join(home, ".other", "agent"), { recursive: true });
    expect(run([], { PI_CONFIG_DIR: ".other" })).toBe(0);
    expect(await exists(target())).toBe(true);
    expect(await fs.readdir(path.join(home, ".other", "agent"))).toEqual([]);

    expect(run(["--optional"], { PI_CODING_AGENT_DIR: "file://remote-host/pi" })).toBe(0);
    expect(() => run([], { PI_CODING_AGENT_DIR: "file://remote-host/pi" })).toThrow();
  });

  it("never touches ~/.omp, even when pointed there directly or through a link", async () => {
    const omp = path.join(home, ".omp", "agent");
    await fs.mkdir(omp, { recursive: true });
    await fs.symlink(omp, path.join(home, "alias"));
    for (const value of [omp, path.join(home, "alias")]) {
      expect(run([], { PI_CODING_AGENT_DIR: value })).toBe(0);
      expect(run(["--force"], { PI_CODING_AGENT_DIR: value })).toBe(0);
      expect(run(["--uninstall", "--force"], { PI_CODING_AGENT_DIR: value })).toBe(0);
    }
    expect(await fs.readdir(omp)).toEqual([]);
    expect(run()).toBe(0);
    expect(await fs.readdir(omp)).toEqual([]);
  });

  it("rejects unknown arguments", () => {
    expect(run(["--nope"])).toBe(1);
  });
});
