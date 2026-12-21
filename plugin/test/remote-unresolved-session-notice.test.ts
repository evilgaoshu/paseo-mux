import { describe, expect, it } from "vitest";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { genericAdapter } from "../server/harness/generic/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import {
  PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION,
  PI_UNRESOLVED_SESSION_NOTICE,
  PI_UNRESOLVED_SESSION_REMOTE_DESCRIPTION,
} from "../server/harness/pi/session-prediction.js";

// #523: the Mux install buttons (Install companion, Install hooks, Settings → Plugins → Mux) only act on the machine
// running the Paseo daemon, so a notice for a remote pane must not tell the user to use them.

describe("unresolved-session-ref notice for local vs remote panes (#523)", () => {
  it("Pi: a local pane keeps the install-companion notice, a remote pane is sent to Paseo on the remote machine", () => {
    const local = piAdapter.unresolvedSessionNoticeFor!({ isRemote: false });
    const remote = piAdapter.unresolvedSessionNoticeFor!({ isRemote: true });
    expect(local).toEqual(PI_UNRESOLVED_SESSION_NOTICE);
    expect(local.description).toBe(PI_UNRESOLVED_SESSION_INSTALL_DESCRIPTION);
    expect(remote.title).toBe(local.title);
    expect(remote.description).toBe(PI_UNRESOLVED_SESSION_REMOTE_DESCRIPTION);
    expect(remote.description).toContain("remote machine");
    expect(remote.description).toContain("do not apply");
    // The companion socket, session hook file and live session refs are read only for local panes, so installing them on
    // the remote machine does not help this daemon: only Paseo on Pi's own machine can see the session file.
    expect(remote.description).toContain("does not reach this chat");
    expect(remote.description).toContain("Run Paseo with paseo-mux on the machine where Pi runs");
    expect(remote.description).not.toContain("~/.pi/agent/extensions");
    expect(remote.description).not.toBe(local.description);
  });

  it("Claude Code and agy already qualify their Paseo-host-only remedies with 'on a local pane'", () => {
    for (const adapter of [claudeAdapter, agyAdapter]) {
      const text = adapter.unresolvedSessionNotice!.description;
      expect(adapter.unresolvedSessionNoticeFor, adapter.id).toBeUndefined();
      expect(text, adapter.id).toContain("does not work for remote panes");
      // Every remedy that depends on the Paseo host (daemon env, Mux hook install) is introduced as a local-pane one.
      expect(text, adapter.id).toMatch(/on a local pane, (start the Paseo daemon|install)/);
    }
    // The CLI-flag remedies work on any host.
    expect(claudeAdapter.unresolvedSessionNotice!.description).toContain("claude --resume <session-id>");
    expect(agyAdapter.unresolvedSessionNotice!.description).toContain("agy --conversation <id>");
  });

  it("Codex points at a flag only (no Mux button) and Generic has no notice", () => {
    expect(codexAdapter.unresolvedSessionNoticeFor).toBeUndefined();
    expect(codexAdapter.unresolvedSessionNotice!.description).toContain("codex --no-daemon");
    expect(codexAdapter.unresolvedSessionNotice!.description).not.toMatch(/Install|Settings/);
    expect(genericAdapter.unresolvedSessionNotice).toBeUndefined();
    expect(genericAdapter.unresolvedSessionNoticeFor).toBeUndefined();
  });
});
