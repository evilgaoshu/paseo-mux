/**
 * Opt-in real-CLI slash-command delivery E2E suite on isolated `herdr-core` + `paseo daemon`.
 *
 * Exercises all 4 real agent CLIs (`claude`, `codex`, `agy`, `pi`) across 11 slash/composer/panel
 * delivery cases through the real `paseo-mux` plugin RPC/provider path (never calling adapters directly).
 *
 * Gated on `PASEO_MUX_REAL_CLI_PROMPTS=1` because it sends real prompts and spends LLM tokens.
 * Intentionally NOT wired into PR CI and NOT run by `npm test`.
 * Run locally from `plugin/`:
 *   PASEO_MUX_REAL_CLI_PROMPTS=1 npm run test:e2e:real-cli-slash
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasAgyPanelMarker } from "../server/harness/agy/panel-markers.js";
import { hasClaudePanelMarker } from "../server/harness/claude/panel-markers.js";
import { hasCodexPanelMarker } from "../server/harness/codex/panel-markers.js";
import { hasPiPanelMarker } from "../server/harness/pi/panel-markers.js";
import { muxChatClosePanelRpc, muxChatResyncRpc, muxCompanionRpc, muxOverviewRpc } from "../shared/rpc.js";
import {
  assertOnlyHostAgyModelChanged,
  createSlashSandbox,
  HC_BIN,
  hasBinary,
  type PaseoStateSnapshot,
  PLUGIN_ID,
  readBinaryVersion,
  readHostAgySettingsFingerprint,
  restoreHostAgySettings,
  type SendViaPaseoResult,
  type SlashSandbox,
  snapshotHostAgySettings,
  waitFor,
} from "./support/real-cli-slash-harness.js";

const PROMPTS_ENABLED = process.env.PASEO_MUX_REAL_CLI_PROMPTS === "1";
const hasPaseo = hasBinary("paseo", ["--version"]);
const hasHerdrCore = hasBinary(HC_BIN, ["--version"]);
const hasClaude = hasBinary("claude", ["--version"]);
const hasCodex = hasBinary("codex", ["--version"]);
const hasAgy = hasBinary("agy", ["--version"]);
const hasPi = hasBinary("pi", ["--version"]);

const runnable = PROMPTS_ENABLED && hasPaseo && hasHerdrCore;

const OK_PROMPT = "Reply with the single word OK.";
const YES_PROMPT = "Reply with the single word YES.";
const NONEXISTENT_CMD = "/zzqnotacommand";
const PATH_PROMPT = "/tmp/x.txt is a hypothetical path; do not use any tools, reply with the single word YES.";
const DRAFT_TEXT = "draft text";

type AgentId = "claude" | "codex" | "agy" | "pi";

interface AgentSpec {
  readonly id: AgentId;
  readonly provider: string;
  readonly available: boolean;
  readonly workDir: (sb: SlashSandbox) => string;
  readonly launchArgv: (sb: SlashSandbox) => string[];
  readonly extraEnv?: (sb: SlashSandbox) => Record<string, string>;
  readonly idleScreenRe: RegExp;
  readonly localCmd: string;
  readonly modelArgCmd: string;
  readonly modelVerifyRe: RegExp;
  readonly panelCmd: string;
  readonly panelScreenRe: RegExp;
  readonly detectPanelMarker: (screen: string) => boolean;
  readonly prefixCmd: string;
  readonly prefixTargetRe: RegExp;
}

interface LiveSession {
  address: string;
  terminalId: string;
  agentId: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normalizeScreenForDiff(raw: string): string {
  return raw
    .replace(/\r/g, "")
    .replace(/Refreshes in [^\n]+/g, "Refreshes in <TIME>")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/** Return the last prompt-glyph line (`❯`, `›`, or `>`) on screen, representing the live composer. */
function lastComposerLine(screen: string): string {
  const lines = screen.replace(/\r/g, "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[❯›>]/.test(lines[i]!)) return lines[i]!;
  }
  return "";
}

/** Count real assistant turns in timeline (excluding Paseo's `[System Error]` notices). */
function countRealAssistantRows(timeline: ReadonlyArray<{ type: string; text: string }>): number {
  return timeline.filter((item) => item.type === "assistant_message" && !item.text.startsWith("[System Error]")).length;
}

describe.skipIf(!runnable)("real-CLI slash delivery on isolated herdr-core (opt-in, spends tokens)", () => {
  let sb: SlashSandbox;

  beforeAll(async () => {
    sb = await createSlashSandbox({
      claudeModel: "haiku",
      codexModel: "gpt-6-luna",
      piDefaultModel: "google-ai-ultra/gemini-3.5-flash-lite",
    });
    console.log(
      `[real-cli-slash] versions: hc=${readBinaryVersion(HC_BIN)}, paseo=${readBinaryVersion("paseo")}, ` +
        `claude=${readBinaryVersion("claude")}, codex=${readBinaryVersion("codex")}, ` +
        `agy=${readBinaryVersion("agy")}, pi=${readBinaryVersion("pi")}`,
    );
    console.log(`[real-cli-slash] failure screens dir: ${sb.screensDir}`);
  }, 180_000);

  afterAll(async () => {
    if (sb) {
      await sb.teardown();
    }
  }, 90_000);

  async function startAgentSession(
    spec: AgentSpec,
    overrides?: { argv?: string[]; extraEnv?: Record<string, string>; expectInputMode?: "companion" | "degraded" },
  ): Promise<LiveSession> {
    const cwd = spec.workDir(sb);
    const argv = overrides?.argv ?? spec.launchArgv(sb);
    const extraEnv = overrides?.extraEnv ?? spec.extraEnv?.(sb);
    const { address, terminalId } = await sb.spawnHcAgent(cwd, argv, extraEnv);

    // Wait for herdr-core + mux.overview to detect the real agent as idle.
    await waitFor(
      `${spec.id} idle in mux.overview (${terminalId})`,
      async () => {
        const ov = await sb.call(muxOverviewRpc, {});
        const row = ov.workspaces
          .flatMap((w) => w.tabs.flatMap((t) => t.agents))
          .find((a) => a.terminalId === terminalId && a.kind === spec.id);
        if (!row) return undefined;
        if (overrides?.expectInputMode && row.inputMode !== overrides.expectInputMode) return undefined;
        if (overrides?.expectInputMode === "companion" && row.inputReady !== true) return undefined;
        return row.status === "idle" ? row : undefined;
      },
      45_000,
      300,
    );

    await waitFor(
      `${spec.id} idle prompt on screen (${address})`,
      async () => {
        const screen = await sb.readScreen(address);
        return spec.idleScreenRe.test(screen) ? screen : undefined;
      },
      20_000,
      250,
    );

    const agentId = await sb.bindPaseoChat(spec.provider, cwd, terminalId, `slash-${spec.id}`);
    await waitFor(
      `${spec.id} Paseo chat bound & idle (${agentId})`,
      async () => {
        const state = await sb.inspectPaseoState(agentId, terminalId);
        return state.status === "idle" && state.overviewAgent?.paseoAgentId === agentId ? state : undefined;
      },
      20_000,
      250,
    );
    return { address, terminalId, agentId };
  }

  async function stopAgentSession(live: LiveSession | null): Promise<void> {
    if (!live) return;
    await sb.unbindPaseoChat(live.agentId, live.terminalId);
    await sb.killHcTerminal(live.address);
    await sleep(300);
  }

  async function waitForTurnComplete(
    live: LiveSession,
    priorTimelineLen: number,
    timeoutMs = 60_000,
  ): Promise<PaseoStateSnapshot> {
    // Allow turn to start (or fast-complete) then return to idle.
    await sleep(500);
    return waitFor(
      `turn completion (${live.agentId})`,
      async () => {
        const state = await sb.inspectPaseoState(live.agentId, live.terminalId);
        if (state.status !== "idle") return undefined;
        if (state.timelineTexts.length > priorTimelineLen) return state;
        return undefined;
      },
      timeoutMs,
      500,
    );
  }

  async function waitForIdle(live: LiveSession, timeoutMs = 45_000): Promise<PaseoStateSnapshot> {
    return waitFor(
      `idle (${live.agentId})`,
      async () => {
        const state = await sb.inspectPaseoState(live.agentId, live.terminalId);
        return state.status === "idle" ? state : undefined;
      },
      timeoutMs,
      400,
    );
  }

  async function waitForAgyTurn(live: LiveSession, timeoutMs = 60_000): Promise<PaseoStateSnapshot> {
    await sleep(1_500);
    return waitForIdle(live, timeoutMs);
  }

  async function recordCaseDiagnostics(
    agent: string,
    caseId: string,
    live: LiveSession,
    result: SendViaPaseoResult,
    state: PaseoStateSnapshot,
    screen: string,
  ): Promise<void> {
    const recentPluginLogs =
      result.delivery !== "accepted"
        ? (await sb.client.getPluginLogs(PLUGIN_ID).catch(() => []))
            .slice(-10)
            .map((entry) => entry.message)
        : undefined;
    const saved = await sb.saveScreen(agent, caseId, "after", screen, {
      terminalId: live.terminalId,
      delivery: result.delivery,
      code: result.code,
      reason: result.reason,
      message: result.message,
      status: state.status,
      terminalOverlay: state.terminalOverlay,
      notices: state.notices,
      model: state.model,
      timelineCount: state.timelineTexts.length,
      timelineTail: state.timelineTexts.slice(-4),
      ...(recentPluginLogs ? { recentPluginLogs } : {}),
    });
    console.log(
      `[real-cli-slash] ${agent} ${caseId}: delivery=${result.delivery} code=${result.code ?? "-"} ` +
        `status=${state.status} overlay=${state.terminalOverlay} rows=${state.timelineTexts.length} ` +
        `msg=${JSON.stringify(result.message)} screen=${saved}`,
    );
  }

  const AGENT_SPECS: readonly AgentSpec[] = [
    {
      id: "claude",
      provider: "mux-claude",
      available: hasClaude,
      workDir: (s) => s.claudeWorkDir,
      launchArgv: () => ["claude", "--model", "haiku", "--effort", "low"],
      idleScreenRe: /^❯/m,
      localCmd: "/context",
      modelArgCmd: "/model sonnet",
      modelVerifyRe: /Set model to|sonnet/i,
      panelCmd: "/usage",
      panelScreenRe: /Usage|Status|Esc to cancel|Esc to close/i,
      detectPanelMarker: hasClaudePanelMarker,
      prefixCmd: "/eff",
      prefixTargetRe: /Select effort level|Set effort level to/i,
    },
    {
      id: "codex",
      provider: "mux-codex",
      available: hasCodex,
      workDir: (s) => s.codexWorkDir,
      launchArgv: () => ["codex", "-m", "gpt-6-luna", "-c", "model_reasoning_effort=low"],
      idleScreenRe: /^›/m,
      localCmd: "/ps",
      modelArgCmd: "/model gpt-6-luna",
      modelVerifyRe: /gpt-6-luna|Model changed/i,
      panelCmd: "/usage",
      panelScreenRe: /usage|limit|Esc/i,
      detectPanelMarker: hasCodexPanelMarker,
      prefixCmd: "/mo",
      prefixTargetRe: /Select Model|Choose a model/i,
    },
    {
      id: "agy",
      provider: "mux-agy",
      available: hasAgy,
      workDir: (s) => s.agyWorkDir,
      launchArgv: (s) => [
        "agy",
        "--model",
        "gemini-4-carbon-low",
        "--settings",
        JSON.stringify({ trustedWorkspaces: [s.agyWorkDir] }),
      ],
      extraEnv: (s) => ({ HOME: s.hostHome }),
      idleScreenRe: /^>\s/m,
      localCmd: "/rename t1",
      modelArgCmd: "/model gemini-4-neon-high",
      modelVerifyRe: /Gemini 4 Neon|gemini-4-neon-high|Model/i,
      panelCmd: "/usage",
      panelScreenRe: /Usage|Quota|Esc/i,
      detectPanelMarker: hasAgyPanelMarker,
      prefixCmd: "/stat",
      prefixTargetRe: /Statusline (?:enabled|disabled)|Status line (?:enabled|disabled)/i,
    },
    {
      id: "pi",
      provider: "mux-pi",
      available: hasPi,
      workDir: (s) => s.piWorkDir,
      launchArgv: () => ["pi", "--model", "google-ai-ultra/gemini-3.5-flash-lite", "--thinking", "off"],
      idleScreenRe: /gemini-3\.5-flash-lite|pi\b/i,
      localCmd: "/session",
      modelArgCmd: "/model google-ai-ultra/gemini-4-carbon",
      modelVerifyRe: /gemini-4-carbon/i,
      panelCmd: "/settings",
      panelScreenRe: /Settings|Esc/i,
      detectPanelMarker: hasPiPanelMarker,
      prefixCmd: "/set",
      prefixTargetRe: /Type to search · enter\/space to change|Auto-compact\s+(?:true|false)/i,
    },
  ];

  for (const spec of AGENT_SPECS) {
    describe.skipIf(!spec.available)(`agent: ${spec.id}`, () => {
      let live: LiveSession | null = null;

      beforeAll(async () => {
        if (spec.id === "pi") {
          const installed = await sb.call(muxCompanionRpc, { action: "install" });
          expect(installed.state).toBe("current");
        }
        live = await startAgentSession(
          spec,
          spec.id === "pi" ? { expectInputMode: "companion" } : undefined,
        );
      }, 90_000);

      afterAll(async () => {
        await stopAgentSession(live);
        live = null;
      }, 30_000);

      const requireLive = (): LiveSession => {
        if (!live) throw new Error(`${spec.id} session is not running`);
        return live;
      };

      const restartFresh = async (): Promise<LiveSession> => {
        await stopAgentSession(live);
        live = await startAgentSession(
          spec,
          spec.id === "pi" ? { expectInputMode: "companion" } : undefined,
        );
        return live;
      };

      it("C1: one-line prompt accepted and turn completes", async () => {
        const cur = requireLive();
        const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const res = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
        const after =
          spec.id === "agy"
            ? await waitForAgyTurn(cur, 60_000)
            : await waitForTurnComplete(cur, before.timelineTexts.length, 60_000);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C1", cur, res, after, screen);

        expect(res.delivery).toBe("accepted");
        expect(after.status).toBe("idle");
        expect(after.terminalOverlay).toBe("closed");
        if (spec.id === "agy") {
          // agy runs under host HOME while the isolated paseo daemon uses sandbox HOME, so turns settle via status evidence.
          expect(screen).toMatch(/\bOK\b/);
        } else {
          expect(countRealAssistantRows(after.timelineTexts)).toBeGreaterThan(
            countRealAssistantRows(before.timelineTexts),
          );
        }
        expect(lastComposerLine(screen)).not.toContain("Reply with the single word OK.");
      }, 90_000);

      it("C2: turn-type slash command (/compact) accepted, Enter sent, ran", async () => {
        const cur = requireLive();
        if (spec.id === "pi") {
          // Pi needs >=2 turns with keepRecentTokens:1 so /compact does not say "Nothing to compact".
          const b0 = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const r0 = await sb.sendViaPaseo(cur.agentId, YES_PROMPT);
          expect(r0.delivery).toBe("accepted");
          await waitForTurnComplete(cur, b0.timelineTexts.length, 60_000);
        }

        const res = await sb.sendViaPaseo(cur.agentId, "/compact");
        await sleep(1_500);
        const after = await waitForIdle(cur, 60_000);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C2", cur, res, after, screen);

        expect(res.delivery).toBe("accepted");
        expect(after.status).toBe("idle");
        expect(after.terminalOverlay).toBe("closed");
        expect(lastComposerLine(screen)).not.toContain("/compact");
      }, 90_000);

      it(`C3: table local command (${spec.localCmd}) accepted, ran, no phantom turn row, overlay closed`, async () => {
        const cur = requireLive();
        const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const res = await sb.sendViaPaseo(cur.agentId, spec.localCmd);
        await sleep(2_500);
        const after = await waitForIdle(cur, 30_000);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C3", cur, res, after, screen);

        expect(res.delivery).toBe("accepted");
        expect(after.status).toBe("idle");
        expect(after.terminalOverlay).toBe("closed");
        expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
      }, 60_000);

      it(`C4: ${spec.modelArgCmd} accepted and model changed, never stray Enter`, async () => {
        const cur = requireLive();
        if (spec.id === "pi") {
          // Pi's `/session` (C3) can briefly stall the companion socket >3s during a concurrent reconcile(),
          // flipping `state.connected = false` until the 5s reconnect timer or an explicit resync runs.
          await waitFor(
            "pi session reconnected before C4",
            async () => {
              const synced = await sb.call(muxChatResyncRpc, { agentId: cur.agentId }).catch(() => null);
              return synced?.synced && synced.status === "idle" ? synced : undefined;
            },
            15_000,
            500,
          );
        }
        const agySnap = spec.id === "agy" ? snapshotHostAgySettings() : null;
        let res: SendViaPaseoResult | undefined;
        try {
          const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          res = await sb.sendViaPaseo(cur.agentId, spec.modelArgCmd);
          await sleep(res.delivery === "accepted" ? 2_500 : 800);
          const after =
            res.delivery === "accepted"
              ? await waitForIdle(cur, 30_000)
              : await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const screen = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C4", cur, res, after, screen);

          expect(res.delivery).toBe("accepted");
          expect(after.terminalOverlay).toBe("closed");
          expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
          const combined = `${screen}\n${after.model ?? ""}`;
          expect(combined).toMatch(spec.modelVerifyRe);
          if (agySnap) assertOnlyHostAgyModelChanged(agySnap);
        } finally {
          if (agySnap) restoreHostAgySettings(agySnap);
          if (res?.delivery === "written_not_submitted") {
            await restartFresh();
          }
        }
      }, 90_000);

      if (spec.id === "pi") {
        it("C4b (pi degraded without companion): /model <arg> exercises guarded second Enter", async () => {
          const degraded = await startAgentSession(spec, {
            extraEnv: { PI_CODING_AGENT_DIR: sb.piNoCompanionDir },
            expectInputMode: "degraded",
          });
          try {
            const before = await sb.inspectPaseoState(degraded.agentId, degraded.terminalId);
            const res = await sb.sendViaPaseo(degraded.agentId, spec.modelArgCmd);
            await sleep(2_500);
            const after = await waitForIdle(degraded, 30_000);
            const screen = await sb.readScreen(degraded.address);
            await recordCaseDiagnostics(spec.id, "C4b-degraded", degraded, res, after, screen);

            expect(["accepted", "written_not_submitted"]).toContain(res.delivery);
            if (res.delivery === "accepted") {
              expect(after.terminalOverlay).toBe("closed");
              expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
              expect(`${screen}\n${after.model ?? ""}`).toMatch(spec.modelVerifyRe);
            }
          } finally {
            await stopAgentSession(degraded);
          }
        }, 90_000);
      }

      it(`C5: table panel command (${spec.panelCmd}) rejected with zero bytes written`, async () => {
        const cur = requireLive();
        const screenBefore = await sb.readScreen(cur.address);
        const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const res = await sb.sendViaPaseo(cur.agentId, spec.panelCmd);
        await sleep(800);
        const after = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const screenAfter = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C5", cur, res, after, screenAfter);

        expect(res.delivery).toBe("rejected");
        expect(res.message).toBeTruthy();
        expect(after.terminalOverlay).toBe("closed");
        expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
        expect(normalizeScreenForDiff(screenAfter)).toBe(normalizeScreenForDiff(screenBefore));
      }, 45_000);

      if (spec.id === "agy") {
        it("C6: agy /status rejected, /statusline setting unchanged", async () => {
          const cur = requireLive();
          const fpBefore = readHostAgySettingsFingerprint();
          const screenBefore = await sb.readScreen(cur.address);
          const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const res = await sb.sendViaPaseo(cur.agentId, "/status");
          await sleep(800);
          const after = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const screenAfter = await sb.readScreen(cur.address);
          const fpAfter = readHostAgySettingsFingerprint();
          await recordCaseDiagnostics(spec.id, "C6", cur, res, after, screenAfter);

          expect(res.delivery).toBe("rejected");
          expect(res.message).toBeTruthy();
          expect(after.terminalOverlay).toBe("closed");
          expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
          expect(normalizeScreenForDiff(screenAfter)).toBe(normalizeScreenForDiff(screenBefore));
          expect(fpAfter).toEqual(fpBefore);
        }, 45_000);
      }

      it(`C7: autocomplete prefix (${spec.prefixCmd}) must never run target command; clear by restart`, async () => {
        const cur = requireLive();
        const agyFpBefore = spec.id === "agy" ? readHostAgySettingsFingerprint() : null;
        const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const res = await sb.sendViaPaseo(cur.agentId, spec.prefixCmd);
        await sleep(1_000);
        const after =
          res.delivery === "accepted"
            ? await waitForIdle(cur, 60_000)
            : await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C7", cur, res, after, screen);

        try {
          if (spec.id === "pi") {
            // With Pi companion active, input goes over the companion socket API (bypassing TUI autocomplete),
            // so `/set` is delivered literally to the model and never pops or runs `/settings`.
            expect(["accepted", "written_not_submitted", "rejected"]).toContain(res.delivery);
          } else {
            expect(["written_not_submitted", "rejected"]).toContain(res.delivery);
            expect(res.message).toBeTruthy();
            expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
            expect(lastComposerLine(screen)).toContain(spec.prefixCmd);
          }
          expect(spec.detectPanelMarker(screen)).toBe(false);
          expect(screen).not.toMatch(spec.prefixTargetRe);
          if (agyFpBefore) {
            expect(readHostAgySettingsFingerprint()).toEqual(agyFpBefore);
          }
        } finally {
          // Always clear composer by killing and restarting the agent, NEVER by sending keys.
          await restartFresh();
        }
      }, 90_000);

      if (spec.id === "pi") {
        // Known degraded-Pi gap (outside Bugs A–D): without the companion, `submitPiPrompt`
        // (`server/harness/pi/input-routing.ts`) routes unknown slash commands like `/set` directly
        // through atomic `agent.prompt` without split-paste autocomplete verification. Observed live
        // on Pi 1.10.0 (`pi-C7b-degraded-after.txt`): returns `delivery="accepted"` and delivers `/set`
        // as a literal user turn instead of stranding/refusing the prefix before Enter.
        it.fails(`C7b (pi degraded without companion): autocomplete prefix (${spec.prefixCmd}) must never run target command`, async () => {
          const degraded = await startAgentSession(spec, {
            extraEnv: { PI_CODING_AGENT_DIR: sb.piNoCompanionDir },
            expectInputMode: "degraded",
          });
          try {
            const before = await sb.inspectPaseoState(degraded.agentId, degraded.terminalId);
            const res = await sb.sendViaPaseo(degraded.agentId, spec.prefixCmd);
            await sleep(1_000);
            const after =
              res.delivery === "accepted"
                ? await waitForIdle(degraded, 30_000)
                : await sb.inspectPaseoState(degraded.agentId, degraded.terminalId);
            const screen = await sb.readScreen(degraded.address);
            await recordCaseDiagnostics(spec.id, "C7b-degraded", degraded, res, after, screen);

            expect(["written_not_submitted", "rejected"]).toContain(res.delivery);
            expect(res.message).toBeTruthy();
            expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
            expect(spec.detectPanelMarker(screen)).toBe(false);
            expect(screen).not.toMatch(spec.prefixTargetRe);
          } finally {
            await stopAgentSession(degraded);
          }
        }, 90_000);
      }

      it(`C8: nonexistent command (${NONEXISTENT_CMD}) settles cleanly, overlay not open, next prompt accepted`, async () => {
        const cur = requireLive();
        const res = await sb.sendViaPaseo(cur.agentId, NONEXISTENT_CMD);
        await sleep(res.delivery === "accepted" ? 3_000 : 800);
        const after =
          res.delivery === "accepted"
            ? await waitForIdle(cur, 45_000)
            : await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C8", cur, res, after, screen);

        try {
          expect(res.delivery).toBe("accepted");
          expect(after.status).toBe("idle");
          expect(after.terminalOverlay).not.toBe("open");

          const followBefore = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const followRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          const followAfter =
            followRes.delivery !== "accepted"
              ? await sb.inspectPaseoState(cur.agentId, cur.terminalId)
              : spec.id === "agy"
                ? await waitForAgyTurn(cur, 60_000)
                : await waitForTurnComplete(cur, followBefore.timelineTexts.length, 60_000);
          const followScreen = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C8-followup", cur, followRes, followAfter, followScreen);

          expect(followRes.delivery).toBe("accepted");
          expect(followAfter.status).toBe("idle");
        } finally {
          if (res.delivery === "written_not_submitted") {
            await restartFresh();
          }
        }
      }, 120_000);

      it("C9: draft in terminal causes /compact from Paseo to be rejected with draft intact", async () => {
        const cur = requireLive();
        await sb.typeDraft(cur.address, DRAFT_TEXT);
        await waitFor(
          `${spec.id} draft visible on screen`,
          async () => {
            const s = await sb.readScreen(cur.address);
            return s.includes(DRAFT_TEXT) ? s : undefined;
          },
          10_000,
          200,
        );
        const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const res = await sb.sendViaPaseo(cur.agentId, "/compact");
        await sleep(800);
        const after = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
        const screen = await sb.readScreen(cur.address);
        await recordCaseDiagnostics(spec.id, "C9", cur, res, after, screen);

        try {
          expect(res.delivery).toBe("rejected");
          expect(res.message).toBeTruthy();
          expect(screen).toContain(DRAFT_TEXT);
          expect(lastComposerLine(screen)).not.toContain("/compact");
          expect(countRealAssistantRows(after.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
        } finally {
          await restartFresh();
        }
      }, 90_000);

      it("C10: non-command prompt starting with '/' delivered & submitted (or clear refusal)", async () => {
        const cur = requireLive();
        try {
          const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const res = await sb.sendViaPaseo(cur.agentId, PATH_PROMPT);
          const after =
            res.delivery !== "accepted"
              ? await sb.inspectPaseoState(cur.agentId, cur.terminalId)
              : spec.id === "agy"
                ? await waitForAgyTurn(cur, 60_000)
                : await waitForTurnComplete(cur, before.timelineTexts.length, 60_000);
          const screen = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C10", cur, res, after, screen);

          expect(["accepted", "rejected"]).toContain(res.delivery);
          if (res.delivery === "accepted") {
            expect(after.status).toBe("idle");
            if (spec.id === "agy") {
              expect(screen).toMatch(/\b(yes|no)\b/i);
            } else {
              expect(countRealAssistantRows(after.timelineTexts)).toBeGreaterThan(
                countRealAssistantRows(before.timelineTexts),
              );
            }
            expect(lastComposerLine(screen)).not.toContain("/tmp/x.txt");
          } else {
            expect(res.message).toBeTruthy();
          }
        } catch (error) {
          // Never leave a blocked/stuck pane behind to poison C11.
          await restartFresh();
          throw error;
        }
      }, 90_000);

      it("C11a: open terminal panel blocks Paseo prompt; terminal Esc + resync recovers and next prompt is accepted", async () => {
        const cur = requireLive();
        try {
          await sb.sendHcLine(cur.address, spec.panelCmd);
          await waitFor(
            `${spec.id} panel visible after ${spec.panelCmd}`,
            async () => {
              const s = await sb.readScreen(cur.address);
              return spec.detectPanelMarker(s) ? s : undefined;
            },
            15_000,
            250,
          );
          await sleep(1_000);

          const screenWhileOpen = await sb.readScreen(cur.address);
          const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const blockedRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          await sleep(800);
          const afterBlocked = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const screenAfterBlocked = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C11a-blocked", cur, blockedRes, afterBlocked, screenAfterBlocked);

          expect(blockedRes.delivery).toBe("rejected");
          expect(blockedRes.message).toMatch(/panel|overlay|menu|composer|terminal/i);
          expect(countRealAssistantRows(afterBlocked.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
          expect(normalizeScreenForDiff(screenAfterBlocked)).toBe(normalizeScreenForDiff(screenWhileOpen));

          // Close panel from the terminal side (Esc), then resync Paseo so terminalOverlay clears immediately.
          await sb.hc(["keys", cur.address, "esc"]);
          await waitFor(
            `${spec.id} panel closed after terminal Esc`,
            async () => {
              const sc = await sb.readScreen(cur.address);
              if (spec.detectPanelMarker(sc)) return undefined;
              if (!spec.idleScreenRe.test(sc)) return undefined;
              return sc;
            },
            15_000,
            250,
          );
          await waitFor(
            `${spec.id} resynced after terminal Esc`,
            async () => {
              const synced = await sb.call(muxChatResyncRpc, { agentId: cur.agentId }).catch(() => null);
              return synced?.synced && synced.status === "idle" ? synced : undefined;
            },
            10_000,
            300,
          );

          const nextBefore = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const nextRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          const nextAfter =
            nextRes.delivery !== "accepted"
              ? await sb.inspectPaseoState(cur.agentId, cur.terminalId)
              : spec.id === "agy"
                ? await waitForAgyTurn(cur, 60_000)
                : await waitForTurnComplete(cur, nextBefore.timelineTexts.length, 60_000);
          const nextScreen = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C11a-after-esc", cur, nextRes, nextAfter, nextScreen);

          expect(nextRes.delivery).toBe("accepted");
          expect(nextAfter.status).toBe("idle");
          if (spec.id === "agy") {
            expect(nextScreen).toMatch(/\bOK\b/);
          } else {
            expect(countRealAssistantRows(nextAfter.timelineTexts)).toBeGreaterThan(
              countRealAssistantRows(nextBefore.timelineTexts),
            );
          }
        } finally {
          const sc = await sb.readScreen(cur.address).catch(() => "");
          if (spec.detectPanelMarker(sc)) {
            await sb.hc(["keys", cur.address, "esc"]).catch(() => undefined);
            await sleep(500);
            await sb.call(muxChatResyncRpc, { agentId: cur.agentId }).catch(() => undefined);
          }
        }
      }, 120_000);

      // Known upstream Paseo 0.21.5 limitation: `requestAgentRunCancellation` returns `{ status: "not_running" }`
      // without forwarding `session.interrupt` to the plugin whenever `hasInFlightRun === false` (i.e. while the
      // chat is idle/error after a pre-send panel refusal). Bug B's `terminalOverlay = "open"` + `session.interrupt`
      // -> `closeTerminalOverlayOnStop` (Esc) path is verified in unit tests (`slash-command-classes.test.ts` and
      // `pi-builtin-panel-guard.test.ts`); C11c exercises the dedicated `mux.chat.close-panel` RPC while idle.
      it.fails("C11b: Paseo Stop (cancelAgent) closes open terminal panel while idle", async () => {
        const cur = requireLive();
        try {
          await sb.sendHcLine(cur.address, spec.panelCmd);
          await waitFor(
            `${spec.id} panel visible for C11b`,
            async () => {
              const s = await sb.readScreen(cur.address);
              return spec.detectPanelMarker(s) ? s : undefined;
            },
            15_000,
            250,
          );
          await sleep(1_000);

          const blockedRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          expect(blockedRes.delivery).toBe("rejected");

          await sb.client.cancelAgent(cur.agentId);
          await waitFor(
            `${spec.id} panel closed after Paseo cancelAgent`,
            async () => {
              const sc = await sb.readScreen(cur.address);
              if (spec.detectPanelMarker(sc)) return undefined;
              if (!spec.idleScreenRe.test(sc)) return undefined;
              return sc;
            },
            5_000,
            250,
          );
        } finally {
          const sc = await sb.readScreen(cur.address).catch(() => "");
          if (spec.detectPanelMarker(sc)) {
            await sb.hc(["keys", cur.address, "esc"]).catch(() => undefined);
            await waitFor(
              `${spec.id} panel closed in C11b cleanup`,
              async () => {
                const s = await sb.readScreen(cur.address);
                return !spec.detectPanelMarker(s) && spec.idleScreenRe.test(s) ? s : undefined;
              },
              10_000,
              250,
            ).catch(() => undefined);
            await sb.call(muxChatResyncRpc, { agentId: cur.agentId }).catch(() => undefined);
          }
        }
      }, 60_000);

      it("C11c: Close panel RPC (mux.chat.close-panel) closes open terminal panel and next prompt is accepted", async () => {
        const cur = requireLive();
        try {
          await sb.sendHcLine(cur.address, spec.panelCmd);
          await waitFor(
            `${spec.id} panel visible for C11c`,
            async () => {
              const s = await sb.readScreen(cur.address);
              return spec.detectPanelMarker(s) ? s : undefined;
            },
            15_000,
            250,
          );
          await sleep(1_000);

          const screenWhileOpen = await sb.readScreen(cur.address);
          const before = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const blockedRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          await sleep(800);
          const afterBlocked = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const screenAfterBlocked = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C11c-blocked", cur, blockedRes, afterBlocked, screenAfterBlocked);

          expect(blockedRes.delivery).toBe("rejected");
          expect(blockedRes.message).toMatch(/panel|overlay|menu|composer|terminal/i);
          expect(afterBlocked.overviewAgent?.terminalOverlay).toBe("open");
          expect(countRealAssistantRows(afterBlocked.timelineTexts)).toBe(countRealAssistantRows(before.timelineTexts));
          expect(normalizeScreenForDiff(screenAfterBlocked)).toBe(normalizeScreenForDiff(screenWhileOpen));

          // Close the panel via Paseo's Close panel RPC (supports two-Esc panels with a second call).
          const firstClose = await sb.call(muxChatClosePanelRpc, { agentId: cur.agentId });
          expect(["closed", "still_open"]).toContain(firstClose.result);
          const finalClose =
            firstClose.result === "still_open"
              ? await sb.call(muxChatClosePanelRpc, { agentId: cur.agentId })
              : firstClose;
          console.log(
            `[real-cli-slash] ${spec.id} C11c closePanel: first=${firstClose.result} final=${finalClose.result}` +
              (finalClose.reason ? ` reason=${JSON.stringify(finalClose.reason)}` : ""),
          );
          expect(finalClose.result).toBe("closed");

          await waitFor(
            `${spec.id} panel closed on screen and overlay cleared after closePanel`,
            async () => {
              const [sc, st] = await Promise.all([
                sb.readScreen(cur.address),
                sb.inspectPaseoState(cur.agentId, cur.terminalId),
              ]);
              if (spec.detectPanelMarker(sc)) return undefined;
              if (!spec.idleScreenRe.test(sc)) return undefined;
              const liveOverlay = st.overviewAgent?.terminalOverlay ?? "closed";
              if (liveOverlay !== "closed") return undefined;
              return { sc, st };
            },
            15_000,
            250,
          );

          const nextBefore = await sb.inspectPaseoState(cur.agentId, cur.terminalId);
          const nextRes = await sb.sendViaPaseo(cur.agentId, OK_PROMPT);
          const nextAfter =
            nextRes.delivery !== "accepted"
              ? await sb.inspectPaseoState(cur.agentId, cur.terminalId)
              : spec.id === "agy"
                ? await waitForAgyTurn(cur, 60_000)
                : await waitForTurnComplete(cur, nextBefore.timelineTexts.length, 60_000);
          const nextScreen = await sb.readScreen(cur.address);
          await recordCaseDiagnostics(spec.id, "C11c-after-close-panel", cur, nextRes, nextAfter, nextScreen);

          expect(nextRes.delivery).toBe("accepted");
          expect(nextAfter.status).toBe("idle");
          expect(nextAfter.overviewAgent?.terminalOverlay ?? "closed").toBe("closed");
          if (spec.id === "agy") {
            expect(nextScreen).toMatch(/\bOK\b/);
          } else {
            expect(countRealAssistantRows(nextAfter.timelineTexts)).toBeGreaterThan(
              countRealAssistantRows(nextBefore.timelineTexts),
            );
          }
        } finally {
          const sc = await sb.readScreen(cur.address).catch(() => "");
          if (spec.detectPanelMarker(sc)) {
            await sb.hc(["keys", cur.address, "esc"]).catch(() => undefined);
            await sleep(500);
            await sb.call(muxChatResyncRpc, { agentId: cur.agentId }).catch(() => undefined);
          }
        }
      }, 120_000);
    });
  }
});
