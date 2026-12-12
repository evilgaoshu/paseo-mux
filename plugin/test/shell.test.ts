import { describe, expect, it, vi } from "vitest";
import type { LiveLocalProcess } from "../server/backend/process-instance.js";
import { isPlainShellForeground, isPlainShellProcess } from "../server/shell.js";
import { verifySurvivingParentShell } from "../server/signal-guard.js";

describe("isPlainShellProcess", () => {
  it("accepts interactive login and flagged shells", () => {
    expect(isPlainShellProcess({ name: "zsh", argv: ["-zsh"] })).toBe(true);
    expect(isPlainShellProcess({ name: "-zsh", argv: ["-zsh"] })).toBe(true);
    expect(isPlainShellProcess({ name: "/bin/bash", argv: ["/bin/bash", "-l"] })).toBe(true);
    expect(isPlainShellProcess({ name: "bash", argv: ["bash", "--rcfile", "/tmp/rc", "-i"] })).toBe(true);
    expect(isPlainShellProcess({ name: "fish", argv: ["fish", "-i"] })).toBe(true);
    expect(isPlainShellProcess({ name: "fish", argv: ["fish", "-C", "set -x FOO bar"] })).toBe(true);
    expect(isPlainShellProcess({ name: "zsh", cmdline: "-zsh -o emacs" })).toBe(true);
    expect(isPlainShellProcess({ name: "dash", argv: ["/bin/sh"] })).toBe(true);
    expect(isPlainShellProcess({ name: "bash", argv: ["bash", "--"] })).toBe(true);
  });

  it("rejects shell wrappers, script runners, and non-shell executables", () => {
    expect(isPlainShellProcess({ name: "sh", argv: ["/bin/sh", "-c", "claude"] })).toBe(false);
    expect(isPlainShellProcess({ name: "bash", argv: ["bash", "-ic", "codex"] })).toBe(false);
    expect(isPlainShellProcess({ name: "bash", argv: ["bash", "/tmp/wrapper.sh"] })).toBe(false);
    expect(isPlainShellProcess({ name: "fish", argv: ["fish", "--command=pi"] })).toBe(false);
    expect(isPlainShellProcess({ name: "pwsh", argv: ["pwsh", "-File", "run.ps1"] })).toBe(false);
    expect(isPlainShellProcess({ name: "sh", argv: ["sh", "-C", "wrapper.sh"] })).toBe(false);
    expect(isPlainShellProcess({ name: "sh", cmdline: "/bin/sh -c 'exec claude'" })).toBe(false);
    expect(isPlainShellProcess({ name: "env", argv: ["/usr/bin/env", "claude"] })).toBe(false);
    expect(isPlainShellProcess({ name: "login", argv: ["/usr/bin/login", "-fp", "alice"] })).toBe(false);
    expect(isPlainShellProcess({ name: "vim", argv: ["vim", "README.md"] })).toBe(false);
    expect(isPlainShellProcess({ name: "node", argv: ["node", "cli.js"] })).toBe(false);
  });

  it("isPlainShellForeground still rejects a shell leader with a non-shell sibling in the same foreground group", () => {
    expect(
      isPlainShellForeground({
        foreground_process_group_id: 100,
        foreground_processes: [
          { pid: 100, name: "zsh", argv: ["-zsh"] },
          { pid: 101, name: "node", argv: ["node", "cli.js"] },
        ],
      }),
    ).toBe(false);
    expect(
      isPlainShellForeground({
        foreground_process_group_id: 100,
        foreground_processes: [{ pid: 100, name: "zsh", argv: ["-zsh"] }],
      }),
    ).toBe(true);
  });
});

describe("verifySurvivingParentShell", () => {
  const mkParent = (name: string, argv: string[], pid = 100): LiveLocalProcess => ({
    pid,
    name,
    argv,
    cmdline: argv.join(" "),
    instanceId: `${pid}@1`,
  });

  it("returns direct_launch without inspecting local processes when shell_pid === agentPid", async () => {
    const inspect = vi.fn(async (pid: number) => mkParent("zsh", ["-zsh"], pid));
    await expect(verifySurvivingParentShell({ shell_pid: 200 }, 200, inspect)).resolves.toEqual({
      ok: false,
      reason: "direct_launch",
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("returns unverifiable when shell_pid is missing/invalid or inspection throws", async () => {
    const inspect = vi.fn(async (pid: number) => mkParent("zsh", ["-zsh"], pid));
    for (const shell_pid of [null, undefined, 0, -5, 1.5]) {
      const res = await verifySurvivingParentShell({ shell_pid }, 200, inspect);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe("unverifiable");
    }
    expect(inspect).not.toHaveBeenCalled();

    const failInspect = vi.fn(async () => {
      throw new Error("ENOENT");
    });
    const res = await verifySurvivingParentShell({ shell_pid: 100 }, 200, failInspect);
    expect(res).toEqual({ ok: false, reason: "unverifiable", detail: "ENOENT" });
  });

  it("returns non_shell_root for wrappers and non-shells, and ok for plain interactive shells", async () => {
    const wrapper = await verifySurvivingParentShell({ shell_pid: 100 }, 200, async (pid) =>
      mkParent("sh", ["/bin/sh", "-c", "claude"], pid),
    );
    expect(wrapper).toEqual({ ok: false, reason: "non_shell_root", detail: "/bin/sh -c claude" });

    const ok = await verifySurvivingParentShell({ shell_pid: 100 }, 200, async (pid) =>
      mkParent("zsh", ["-zsh"], pid),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.shellPid).toBe(100);
      expect(ok.parent.name).toBe("zsh");
    }
  });
});
