import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type { AgentSessionRef, PaneProcessInfo, PaneProcessInfoProcess } from "../../server/backend/protocol.js";
import type { HarnessAdapter, HarnessHostContext, TranscriptLocator, TranscriptSnapshot } from "../../server/harness/types.js";

export type ProcessFixture = Partial<PaneProcessInfoProcess> & { name: string };

export interface PathSafetyContractSpec {
  /**
   * Build a valid regular transcript path inside the adapter's confined root for `sandbox`
   * so contract tests can place a symlinked `.jsonl` inside that root.
   */
  readonly validTranscriptPath: (sandbox: { home: string; cwd: string; sessionId: string }) => string;
  /**
   * Whether `adapter.resolveSessionFile` directly confines `kind: "path"` refs (vs delegating path
   * confinement to the overview summary cache + `sessionRoots`).
   */
  readonly resolveSessionFileConfinesPathRef: boolean;
  /** Whether `adapter.resolveTranscript` confines `kind: "path"` refs to `sessionRoots`. */
  readonly resolveTranscriptConfinesToRoots: boolean;
  /** Minimal valid JSONL content placed in the external target of symlink tests. */
  readonly sampleValidContent: string;
  /** Optional custom locator builder for the `openTranscript` symlink test (defaults to `{ path, nativeSessionKey }`). */
  readonly makeSymlinkLocator?: (
    symlinkPath: string,
    sandbox: { home: string; cwd: string; sessionId: string },
  ) => TranscriptLocator;
}

export interface ResumeArgsContractSpec {
  /** Valid session references that MUST succeed with exact expected CLI arguments. */
  readonly validCases: readonly {
    readonly label: string;
    readonly ref: AgentSessionRef;
    readonly expectedArgs: readonly string[];
  }[];
  /** Additional invalid session references specific to this adapter (on top of the shared injection corpus). */
  readonly extraInvalidRefs?: readonly AgentSessionRef[];
}

export interface IncrementalTranscriptContractSpec {
  /** Prepare the transcript file path and `TranscriptLocator` inside a realpathed sandbox directory. */
  readonly prepare: (sandbox: { home: string; cwd: string }) => Promise<{
    readonly filePath: string;
    readonly locator: TranscriptLocator;
  }>;
  /** Complete JSONL lines for turn 1 (must end idle with `lastTurnEnd: "completed"` and >= 2 timeline items). */
  readonly turn1Lines: readonly string[];
  /** Complete JSONL lines appended for turn 2 (must end idle with `lastTurnEnd: "completed"` and grow items/chainIds). */
  readonly turn2Lines: readonly string[];
  /** Complete JSONL lines for an unrelated replacement session written after truncation/rewrite. */
  readonly replacementLines: readonly string[];
}

export interface CommandScanningContractSpec {
  /** Built-in command names expected in an empty sandbox. */
  readonly expectedBuiltins: readonly string[];
  /** Directory under `{ home, cwd }` where `.md` command/workflow files are discovered. */
  readonly commandRootDir: (sandbox: { home: string; cwd: string }) => string;
  /** Directory under `{ home, cwd }` where `<skill>/SKILL.md` skills are discovered. */
  readonly skillRootDir: (sandbox: { home: string; cwd: string }) => string;
  /** Prefix a listed skill carries when the CLI invokes skills under it (default none). */
  readonly skillNamePrefix?: string;
  /** Maximum nested subdirectory depth scanned under `commandRootDir` (`0` for flat-only directories). */
  readonly maxCommandDepth: number;
  /** Maximum files/entries discovered from `commandRootDir`. */
  readonly maxCommandFiles: number;
}

export interface HarnessContractSpec {
  /** Dimension 1: required for every adapter. */
  readonly occupant: {
    readonly validLeaders: readonly ProcessFixture[];
    readonly invalidLeaders: readonly ProcessFixture[];
  };
  /** Dimension 2: required when `adapter.binding === "native-ref"`. */
  readonly pathSafety?: PathSafetyContractSpec;
  /** Dimension 3: required when `adapter.resumeArgs` is defined. */
  readonly resumeArgs?: ResumeArgsContractSpec;
  /** Dimension 4: required when `adapter.turnEvidence === "transcript"`. */
  readonly incrementalTranscript?: IncrementalTranscriptContractSpec;
  /** Dimension 5: required when `adapter.listCommands` is defined. */
  readonly commandScanning?: CommandScanningContractSpec;
}

const UNIVERSAL_SHELLS_AND_MUXES = [
  "bash",
  "zsh",
  "fish",
  "sh",
  "dash",
  "login",
  "tmux",
  "screen",
  "zellij",
] as const;

const SHARED_INJECTION_ID_REFS: readonly AgentSessionRef[] = [
  { kind: "id", value: "" },
  { kind: "id", value: "   " },
  { kind: "id", value: "--evil" },
  { kind: "id", value: "-rf" },
  { kind: "id", value: "../etc/passwd" },
  { kind: "id", value: "a/b" },
  { kind: "id", value: "a\\b" },
  { kind: "id", value: "id with space" },
  { kind: "id", value: "id\ninjected" },
  { kind: "id", value: "id\0null" },
];

const SHARED_INJECTION_PATH_REFS: readonly AgentSessionRef[] = [
  { kind: "path", value: "" },
  { kind: "path", value: "--evil.jsonl" },
  { kind: "path", value: "relative.jsonl" },
  { kind: "path", value: "/tmp/../etc/passwd.jsonl" },
  { kind: "path", value: "/tmp/evil\0.jsonl" },
  { kind: "path", value: "/tmp/not-jsonl.txt" },
];

const SAFE_COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function paneOf(proc: ProcessFixture, overrides: Partial<PaneProcessInfo> = {}): PaneProcessInfo {
  return {
    pane_id: "contract-pane-1",
    shell_pid: 50,
    foreground_process_group_id: 100,
    tty: "/dev/pts/1",
    foreground_processes: [{ pid: proc.pid ?? 100, ...proc }],
    ...overrides,
  };
}

function comparableSnapshot(snapshot: TranscriptSnapshot): Record<string, unknown> {
  const { extendsPrevious: _fn, ...rest } = snapshot;
  return rest;
}

async function withSandbox<T>(
  prefix: string,
  run: (sandbox: { root: string; home: string; cwd: string; outsideDir: string }) => Promise<T>,
): Promise<T> {
  // Resolve temp root first so macOS `/var` -> `/private/var` symlinks never trip strict ancestor checks.
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, `harness-contract-${prefix}-`));
  const home = join(root, "home");
  const cwd = join(root, "work");
  const outsideDir = join(root, "outside");
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(cwd, { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);
  try {
    return await run({ root, home, cwd, outsideDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type ResolveTranscriptWithHost = (
  ref: AgentSessionRef | null,
  ctx: { cwd: string } & Partial<HarnessHostContext>,
) => Promise<TranscriptLocator | null>;

/**
 * Verify that `spec` covers every contract dimension required by `adapter`'s declared capabilities.
 * Throws synchronously before test registration so missing coverage fails fast.
 */
export function assertContractSpecCompleteness(adapter: HarnessAdapter, spec: HarnessContractSpec): void {
  if (spec.occupant.validLeaders.length === 0) {
    throw new Error(`Harness "${adapter.id}" contract spec must provide at least one occupant.validLeaders fixture`);
  }
  if (spec.occupant.invalidLeaders.length === 0) {
    throw new Error(`Harness "${adapter.id}" contract spec must provide at least one occupant.invalidLeaders fixture`);
  }
  if (!spec.pathSafety) {
    throw new Error(`Harness "${adapter.id}" must provide spec.pathSafety`);
  }
  if (adapter.resumeArgs && !spec.resumeArgs) {
    throw new Error(`Harness "${adapter.id}" implements resumeArgs and must provide spec.resumeArgs`);
  }
  if (!adapter.resumeArgs && spec.resumeArgs) {
    throw new Error(`Harness "${adapter.id}" does not implement resumeArgs; omit spec.resumeArgs`);
  }
  if (adapter.turnEvidence === "transcript" && !spec.incrementalTranscript) {
    throw new Error(`Harness "${adapter.id}" has turnEvidence="transcript" and must provide spec.incrementalTranscript`);
  }
  if (adapter.listCommands && !spec.commandScanning) {
    throw new Error(`Harness "${adapter.id}" implements listCommands and must provide spec.commandScanning`);
  }
  if (!adapter.listCommands && spec.commandScanning) {
    throw new Error(`Harness "${adapter.id}" does not implement listCommands; omit spec.commandScanning`);
  }
}

/**
 * Register the reusable 5-dimension harness contract test suite for a single `HarnessAdapter`.
 */
export function runHarnessContractTests(adapter: HarnessAdapter, spec: HarnessContractSpec): void {
  assertContractSpecCompleteness(adapter, spec);

  describe(`harness contract: ${adapter.id}`, () => {
    describe("1. isOccupant positive & negative cases", () => {
      it("rejects missing/zero pgid, empty process list, and non-leader processes", () => {
        const valid = spec.occupant.validLeaders[0]!;
        expect(adapter.isOccupant(paneOf(valid, { foreground_process_group_id: null }))).toBe(false);
        expect(adapter.isOccupant(paneOf(valid, { foreground_process_group_id: undefined }))).toBe(false);
        expect(adapter.isOccupant(paneOf(valid, { foreground_process_group_id: 0 }))).toBe(false);
        expect(adapter.isOccupant(paneOf(valid, { foreground_processes: [] }))).toBe(false);
        expect(adapter.isOccupant(paneOf({ ...valid, pid: 999 }, { foreground_process_group_id: 100 }))).toBe(false);
      });

      it("rejects interactive shells, login, and terminal multiplexers", () => {
        for (const prog of UNIVERSAL_SHELLS_AND_MUXES) {
          expect(adapter.isOccupant(paneOf({ name: prog, argv0: prog, argv: [prog] })), prog).toBe(false);
          expect(adapter.isOccupant(paneOf({ name: prog, argv0: `-${prog}`, argv: [`-${prog}`] })), `-${prog}`).toBe(
            false,
          );
          expect(
            adapter.isOccupant(paneOf({ name: prog, argv0: `/usr/bin/${prog}`, argv: [`/usr/bin/${prog}`] })),
            `/usr/bin/${prog}`,
          ).toBe(false);
        }
      });

      it("accepts adapter-specific valid foreground leaders and rejects invalid leaders", () => {
        for (const valid of spec.occupant.validLeaders) {
          expect(adapter.isOccupant(paneOf(valid)), `valid=${JSON.stringify(valid)}`).toBe(true);
        }
        for (const invalid of spec.occupant.invalidLeaders) {
          expect(adapter.isOccupant(paneOf(invalid)), `invalid=${JSON.stringify(invalid)}`).toBe(false);
        }
      });
    });

    if (spec.pathSafety) {
      const pathSpec = spec.pathSafety;
      describe("2. path traversal & symlink rejection", () => {
        it("rejects traversal, NUL, relative, non-jsonl, out-of-root, and symlinked refs", async () => {
          await withSandbox(`${adapter.id}-paths`, async ({ home, cwd, outsideDir }) => {
            const host: HarnessHostContext = { home, env: {} };
            const resolveTranscript = adapter.resolveTranscript.bind(adapter) as ResolveTranscriptWithHost;
            const sessionId = "contract-symlink-1234";

            const outsideTarget = join(outsideDir, "secret.jsonl");
            await writeFile(outsideTarget, pathSpec.sampleValidContent, "utf8");

            const symlinkInRoot = pathSpec.validTranscriptPath({ home, cwd, sessionId });
            await mkdir(dirname(symlinkInRoot), { recursive: true });
            await symlink(outsideTarget, symlinkInRoot);

            // Unsafe `kind: "path"` refs must be rejected by resolveTranscript.
            // Use raw template strings (not `path.join`) so literal `..` segments survive into the validator.
            const unsafePaths = [
              "",
              "relative.jsonl",
              `${home}/../etc/passwd.jsonl`,
              `${home}/bad\0name.jsonl`,
              join(home, "notes.txt"),
              symlinkInRoot,
            ];
            for (const unsafe of unsafePaths) {
              expect(
                await resolveTranscript({ kind: "path", value: unsafe }, { cwd, ...host }),
                `resolveTranscript(path=${JSON.stringify(unsafe)})`,
              ).toBeNull();
            }

            if (pathSpec.resolveTranscriptConfinesToRoots) {
              expect(
                await resolveTranscript({ kind: "path", value: outsideTarget }, { cwd, ...host }),
                "resolveTranscript must reject out-of-root path",
              ).toBeNull();
            }

            // Unsafe `kind: "id"` refs must be rejected by resolveTranscript.
            const unsafeIds = ["", "../etc/passwd", "a/b", "a\\b", "id\0null"];
            for (const badId of unsafeIds) {
              expect(
                await resolveTranscript({ kind: "id", value: badId }, { cwd, ...host }),
                `resolveTranscript(id=${JSON.stringify(badId)})`,
              ).toBeNull();
            }

            // `resolveSessionFile` checks (when implemented).
            if (adapter.resolveSessionFile) {
              for (const badId of unsafeIds) {
                expect(
                  await adapter.resolveSessionFile({ kind: "id", value: badId }, { cwd, ...host }),
                  `resolveSessionFile(id=${JSON.stringify(badId)})`,
                ).toBeNull();
              }
              expect(
                await adapter.resolveSessionFile({ kind: "id", value: sessionId }, { cwd, ...host }),
                "resolveSessionFile must not follow symlinked session file by id",
              ).toBeNull();

              if (pathSpec.resolveSessionFileConfinesPathRef) {
                for (const unsafe of [...unsafePaths, outsideTarget]) {
                  expect(
                    await adapter.resolveSessionFile({ kind: "path", value: unsafe }, { cwd, ...host }),
                    `resolveSessionFile(path=${JSON.stringify(unsafe)})`,
                  ).toBeNull();
                }
              }
            }

            // Direct `openTranscript` on a symlinked `.jsonl` must NEVER leak symlink target items.
            const locator = pathSpec.makeSymlinkLocator
              ? pathSpec.makeSymlinkLocator(symlinkInRoot, { home, cwd, sessionId })
              : { path: symlinkInRoot, nativeSessionKey: sessionId };
            const reader = adapter.openTranscript(locator);
            try {
              const snap = await reader.snapshot();
              expect(snap.items).toEqual([]);
              expect(
                (snap.unreadable === "unsafe" && snap.turnState === "unknown") || snap.turnState === "idle",
              ).toBe(true);
            } finally {
              reader.close();
            }
          });
        });
      });
    }

    if (spec.resumeArgs && adapter.resumeArgs) {
      const resumeSpec = spec.resumeArgs;
      const resumeArgs = adapter.resumeArgs.bind(adapter);
      describe("3. resumeArgs injection safety", () => {
        it("rejects flag injection, traversal, whitespace, newlines, NUL bytes, and invalid refs", () => {
          const allInvalid: AgentSessionRef[] = [
            ...SHARED_INJECTION_ID_REFS,
            ...SHARED_INJECTION_PATH_REFS,
            ...(resumeSpec.extraInvalidRefs ?? []),
          ];
          for (const ref of allInvalid) {
            expect(() => resumeArgs(ref), `invalid=${JSON.stringify(ref)}`).toThrow();
          }
        });

        it("produces expected argv for valid session references", () => {
          expect(resumeSpec.validCases.length).toBeGreaterThan(0);
          for (const valid of resumeSpec.validCases) {
            expect(resumeArgs(valid.ref), valid.label).toEqual(valid.expectedArgs);
          }
        });
      });
    }

    if (spec.incrementalTranscript) {
      const incSpec = spec.incrementalTranscript;
      describe("4. incremental transcript reading", () => {
        it("appends turn 2 incrementally matching a fresh full read and detects rewrites", async () => {
          await withSandbox(`${adapter.id}-transcript`, async ({ home, cwd }) => {
            const { filePath, locator } = await incSpec.prepare({ home, cwd });
            await mkdir(dirname(filePath), { recursive: true });
            await writeFile(filePath, `${incSpec.turn1Lines.join("\n")}\n`, "utf8");

            const reader = adapter.openTranscript(locator);
            try {
              const snap1 = await reader.snapshot();
              expect(snap1.unreadable).toBeUndefined();
              expect(snap1.turnState).toBe("idle");
              expect(snap1.lastTurnEnd).toBe("completed");
              expect(snap1.items.length).toBeGreaterThanOrEqual(2);
              expect(snap1.chainIds.length).toBeGreaterThan(0);
              expect(snap1.chainHead).toBe(snap1.chainIds.at(-1) ?? null);
              for (const item of snap1.items) {
                expect(() =>
                  ProviderEventSchema.parse({ type: "timeline.item", sessionId: "contract-session", item }),
                ).not.toThrow();
              }

              await appendFile(filePath, `${incSpec.turn2Lines.join("\n")}\n`, "utf8");
              const snap2 = await reader.snapshot();
              expect(snap2.unreadable).toBeUndefined();
              expect(snap2.turnState).toBe("idle");
              expect(snap2.lastTurnEnd).toBe("completed");
              expect(snap2.items.length).toBeGreaterThan(snap1.items.length);
              expect(snap2.chainIds.length).toBeGreaterThan(snap1.chainIds.length);
              expect(snap2.chainIds.slice(0, snap1.chainIds.length)).toEqual(snap1.chainIds);
              expect(snap2.chainHead).toBe(snap2.chainIds.at(-1) ?? null);
              expect(snap2.extendsPrevious(snap1)).toBe(true);
              for (const item of snap2.items) {
                expect(() =>
                  ProviderEventSchema.parse({ type: "timeline.item", sessionId: "contract-session", item }),
                ).not.toThrow();
              }

              // Fresh full-read reader on the exact same 2-turn file must match incremental state.
              const freshReader = adapter.openTranscript(locator);
              try {
                const fresh = await freshReader.snapshot();
                expect(comparableSnapshot(snap2)).toEqual(comparableSnapshot(fresh));
              } finally {
                freshReader.close();
              }

              // Truncating/replacing the transcript must break linear extension.
              await writeFile(filePath, `${incSpec.replacementLines.join("\n")}\n`, "utf8");
              const snap3 = await reader.snapshot();
              expect(snap3.extendsPrevious(snap2)).toBe(false);
            } finally {
              reader.close();
            }
          });
        });
      });
    }

    if (spec.commandScanning && adapter.listCommands) {
      const cmdSpec = spec.commandScanning;
      const listCommands = adapter.listCommands.bind(adapter);
      describe("5. command scanning bounds", () => {
        it("returns well-formed built-in commands in an empty sandbox", async () => {
          await withSandbox(`${adapter.id}-cmds-empty`, async ({ home, cwd }) => {
            const commands = await listCommands({ cwd, host: { home, env: {} } });
            const names = new Set(commands.map((c) => c.name));
            for (const builtin of cmdSpec.expectedBuiltins) {
              expect(names.has(builtin), `expected built-in "${builtin}"`).toBe(true);
            }
            for (const cmd of commands) {
              expect(cmd.name.length).toBeGreaterThan(0);
              expect(cmd.name.startsWith("/")).toBe(false);
              expect(cmd.description.trim().length).toBeGreaterThan(0);
            }
          });
        });

        it("rejects symlinked command files, skill files, skill directories, and command roots", async () => {
          await withSandbox(`${adapter.id}-cmds-symlink`, async ({ home, cwd, outsideDir }) => {
            const outsideCmd = join(outsideDir, "secret-cmd.md");
            const outsideSkillDir = join(outsideDir, "secret-skill");
            const outsideSkillFile = join(outsideSkillDir, "SKILL.md");
            await mkdir(outsideSkillDir, { recursive: true });
            await writeFile(outsideCmd, "---\ndescription: secret command\n---\n", "utf8");
            await writeFile(outsideSkillFile, "---\ndescription: secret skill\n---\n", "utf8");

            const cmdRoot = cmdSpec.commandRootDir({ home, cwd });
            const skillRoot = cmdSpec.skillRootDir({ home, cwd });
            await mkdir(cmdRoot, { recursive: true });
            await mkdir(join(skillRoot, "valid-skill"), { recursive: true });
            await mkdir(join(skillRoot, "linked-skill-file"), { recursive: true });

            await writeFile(join(cmdRoot, "valid-cmd.md"), "---\ndescription: valid command\n---\n", "utf8");
            await symlink(outsideCmd, join(cmdRoot, "linked-cmd.md"));
            await writeFile(join(skillRoot, "valid-skill", "SKILL.md"), "---\ndescription: valid skill\n---\n", "utf8");
            await symlink(outsideSkillFile, join(skillRoot, "linked-skill-file", "SKILL.md"));
            await symlink(outsideSkillDir, join(skillRoot, "linked-skill-dir"));

            const commands = await listCommands({ cwd, host: { home, env: {} } });
            const names = new Set(commands.map((c) => c.name));
            const prefix = cmdSpec.skillNamePrefix ?? "";
            expect(names.has("valid-cmd")).toBe(true);
            expect(names.has(`${prefix}valid-skill`)).toBe(true);
            expect(names.has("linked-cmd")).toBe(false);
            expect(names.has(`${prefix}linked-skill-file`)).toBe(false);
            expect(names.has(`${prefix}linked-skill-dir`)).toBe(false);
          });

          // Symlinked command root directory itself must be refused.
          await withSandbox(`${adapter.id}-cmds-linked-root`, async ({ home, cwd, outsideDir }) => {
            await writeFile(join(outsideDir, "from-linked-root.md"), "---\ndescription: escaped\n---\n", "utf8");
            const cmdRoot = cmdSpec.commandRootDir({ home, cwd });
            await mkdir(dirname(cmdRoot), { recursive: true });
            await symlink(outsideDir, cmdRoot);

            const commands = await listCommands({ cwd, host: { home, env: {} } });
            expect(commands.some((c) => c.name === "from-linked-root")).toBe(false);
          });
        });

        it("rejects invalid command names and enforces recursion depth and file count bounds", async () => {
          await withSandbox(`${adapter.id}-cmds-bounds`, async ({ home, cwd }) => {
            const cmdRoot = cmdSpec.commandRootDir({ home, cwd });
            await mkdir(cmdRoot, { recursive: true });

            await writeFile(join(cmdRoot, "bad-traversal.md"), "---\nname: ../escape\ndescription: bad\n---\n", "utf8");
            await writeFile(join(cmdRoot, "bad-flag.md"), "---\nname: -flag\ndescription: bad\n---\n", "utf8");
            await writeFile(join(cmdRoot, "bad-space.md"), "---\nname: has space\ndescription: bad\n---\n", "utf8");
            await writeFile(join(cmdRoot, "bad filename!.md"), "---\ndescription: bad filename\n---\n", "utf8");

            // Place a file deeper than `maxCommandDepth`.
            const deepSegments = Array.from({ length: cmdSpec.maxCommandDepth + 1 }, (_, i) => `d${i}`);
            const deepDir = join(cmdRoot, ...deepSegments);
            await mkdir(deepDir, { recursive: true });
            await writeFile(join(deepDir, "too-deep.md"), "---\ndescription: too deep\n---\n", "utf8");

            const checked = await listCommands({ cwd, host: { home, env: {} } });
            for (const cmd of checked) {
              expect(cmd.name).toMatch(SAFE_COMMAND_NAME_RE);
            }
            expect(checked.some((c) => c.name.includes("too-deep"))).toBe(false);
            expect(checked.some((c) => c.name === "../escape" || c.name === "-flag" || c.name === "has space")).toBe(
              false,
            );
          });

          // Enforce file count cap (`maxCommandFiles + 5` files -> strictly <= `maxCommandFiles` discovered).
          await withSandbox(`${adapter.id}-cmds-cap`, async ({ home, cwd }) => {
            const cmdRoot = cmdSpec.commandRootDir({ home, cwd });
            await mkdir(cmdRoot, { recursive: true });
            const total = cmdSpec.maxCommandFiles + 5;
            await Promise.all(
              Array.from({ length: total }, (_, i) =>
                writeFile(
                  join(cmdRoot, `cap-cmd-${String(i).padStart(3, "0")}.md`),
                  `---\ndescription: cap ${i}\n---\n`,
                  "utf8",
                ),
              ),
            );

            const commands = await listCommands({ cwd, host: { home, env: {} } });
            const discovered = commands.filter((c) => c.name.startsWith("cap-cmd-"));
            expect(discovered.length).toBeGreaterThan(0);
            expect(discovered.length).toBeLessThanOrEqual(cmdSpec.maxCommandFiles);
          });
        });
      });
    }
  });
}
