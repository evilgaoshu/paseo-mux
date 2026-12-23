import { describe, expect, it } from "vitest";
import {
  collectRestartFailureDiagnostics,
  extractSessionFrozenEntries,
  formatRestartFailureDiagnostics,
  sanitizePluginLogLine,
} from "./support/e2e-restart-diagnostics.js";

describe("e2e-restart-diagnostics (7c failure self-explanation, #565)", () => {
  const baseMs = Date.parse("2026-12-22T18:14:00.000Z");

  it("extracts session_frozen reason and filters plugin logs to the restart window", () => {
    const logs = [
      {
        timestamp: "2026-12-22T18:13:40.000Z",
        stream: "stdout",
        message: "[paseo-mux:session] level=info event=session_reconnected paneId=hc:t0 terminalId=hc:t0 adapter=claude",
      },
      {
        timestamp: "2026-12-22T18:13:59.500Z",
        stream: "stdout",
        message: "[paseo-mux:session] level=warn event=session_disconnected paneId=hc:t2 terminalId=hc:t2 adapter=claude reasonCode=observer_disconnected",
      },
      {
        timestamp: "2026-12-22T18:14:00.400Z",
        stream: "stdout",
        message:
          "[paseo-mux:session] level=warn event=session_frozen paneId=hc:t2 terminalId=hc:t2 adapter=claude reason=session_changed prevPid=41234 refChanged=true hasRef=true",
      },
      {
        timestamp: "2026-12-22T18:14:00.500Z",
        stream: "stdout",
        message: "[paseo-mux:prompt] level=warn event=delivery_failed paneId=hc:t2 terminalId=hc:t2 adapter=claude code=not_written reason=session_readonly",
      },
    ];

    const frozen = extractSessionFrozenEntries(logs, { paneId: "hc:t2" });
    expect(frozen).toHaveLength(1);
    expect(frozen[0]).toMatchObject({
      reason: "session_changed",
      paneId: "hc:t2",
      terminalId: "hc:t2",
      adapter: "claude",
    });

    const formatted = formatRestartFailureDiagnostics({
      backend: "herdr-core",
      paneId: "hc:t2",
      agentId: "agent-7c",
      restartStartedMs: baseMs,
      logs,
      agentOutcome: "readonly",
      agentNoticeTitles: ["The native session changed"],
    });

    expect(formatted).toContain("backend=herdr-core paneId=hc:t2 agentId=agent-7c outcome=readonly");
    expect(formatted).toContain("reason=session_changed paneId=hc:t2 terminalId=hc:t2 adapter=claude prevPid=41234 refChanged=true hasRef=true");
    expect(formatted).toContain("event=session_disconnected");
    expect(formatted).toContain("event=delivery_failed");
    expect(formatted).not.toContain("paneId=hc:t0");
    expect(formatted).toContain("agent notices (titles only): The native session changed");
  });

  it("redacts explicit prompt text and sensitive key/value fields from every diagnostic line", () => {
    const promptCanary1 = "SECRET-PROMPT-BEFORE-RESTART-98765";
    const promptCanary2 = "SECRET-PROMPT-AFTER-RESTART-54321";
    const jsonCanary = "SECRET-JSON-CONTENT-11111";

    const logs = [
      {
        timestamp: "2026-12-22T18:14:00.100Z",
        stream: "stdout",
        message: `[paseo-mux:prompt] level=warn event=delivery_failed paneId=hc:t2 prompt="${promptCanary1}" text=${promptCanary2}`,
      },
      {
        timestamp: "2026-12-22T18:14:00.200Z",
        stream: "stderr",
        message: `unexpected raw error echoing ${promptCanary2} and {"content":"${jsonCanary}","message":"${promptCanary1}"}`,
      },
      {
        timestamp: "2026-12-22T18:14:00.300Z",
        stream: "stdout",
        message: "[paseo-mux:session] level=warn event=session_frozen paneId=hc:t2 terminalId=hc:t2 adapter=claude reason=agent_unavailable prevPid=5555 hasRef=true",
      },
    ];

    const formatted = formatRestartFailureDiagnostics({
      backend: "herdr-core",
      paneId: "hc:t2",
      agentId: "agent-7c",
      restartStartedMs: baseMs,
      logs,
      redactTexts: [promptCanary1, promptCanary2],
      agentOutcome: "readonly",
    });

    expect(formatted).toContain("reason=agent_unavailable");
    expect(formatted).not.toContain(promptCanary1);
    expect(formatted).not.toContain(promptCanary2);
    expect(formatted).not.toContain(jsonCanary);
    expect(formatted).toContain("[redacted]");
    expect(formatted).toContain("[redacted-prompt]");

    expect(sanitizePluginLogLine(`echo ${promptCanary1}\nsecond line`, [promptCanary1])).toBe(
      "echo [redacted-prompt] second line",
    );
  });

  it("collects diagnostics best-effort without throwing when RPC calls fail", async () => {
    const output = await collectRestartFailureDiagnostics({
      backend: "herdr-core",
      paneId: "hc:t2",
      agentId: "agent-7c",
      restartStartedMs: baseMs,
      pluginId: "paseo-mux",
      redactTexts: ["before-restart"],
      client: {
        getPluginLogs: async () => {
          throw new Error("daemon closed while sending before-restart");
        },
        fetchAgent: async () => ({
          agent: {
            metadata: { mux: { outcome: "readonly" } },
            notices: [{ title: "The native session changed", description: "before-restart leaked" }],
          },
        }),
      },
    });

    expect(output).toContain("outcome=readonly");
    expect(output).toContain("The native session changed");
    expect(output).toContain("getPluginLogs failed");
    expect(output).not.toContain("before-restart");
  });
});
