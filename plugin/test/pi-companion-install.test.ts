import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain .mjs installer without declarations
import { COMPANION_NAME, main } from "../scripts/install-pi-companion.mjs";
import { COMPANION_SHA256 } from "../server/harness/pi/companion-hash.js";
import { COMPANION_INSTALL_NAME } from "../shared/companion.js";
import { PI_COMPANION_MARKER, piCompanionDiagnostic, piCompanionInstallStatus } from "../server/harness/pi/companion-install.js";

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
  it("matches the extension source", async () => {
    const actual = createHash("sha256").update(await fs.readFile(SOURCE)).digest("hex");
    expect(COMPANION_SHA256, `set COMPANION_SHA256 in server/harness/pi/companion-hash.ts to ${actual}`).toBe(actual);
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
    expect(run()).toBe(0);
    expect(await read(target())).toBe(await read(SOURCE));
    expect(await status()).toBe("current");
    expect(await piCompanionDiagnostic({}, home)).toEqual({ ok: true });
    expect(run()).toBe(0);
    expect(output.at(-1)).toContain("already current");

    await put(target(), `${PI_COMPANION_MARKER} older\n`);
    expect(await status()).toBe("outdated");
    expect((await piCompanionDiagnostic({}, home)).diagnostic).toContain("outdated");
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
    expect((await piCompanionDiagnostic({}, home)).diagnostic).toContain("--force");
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
