import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGY_HOOK_TIMEOUT_SEC,
  buildShellHookScript,
  HOOK_PID_ANCESTRY_MARKER,
  HOOK_SCRIPT_NAME,
  main as runInstallTmuxHooks,
  TMUX_HOOK_MARKER,
  upsertAgyHookConfig,
} from "../scripts/install-tmux-hooks.mjs";

const SHELLS = existsSync("/bin/dash") ? ["/bin/sh", "/bin/dash"] : ["/bin/sh"];

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join("/tmp", "pmx-agy-fe-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function runWithShell(
  shellBin: string,
  scriptPath: string,
  stdinPayload: string | Buffer,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = execFile(
      shellBin,
      [scriptPath],
      { env: { PATH: process.env.PATH, ...env }, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err && "code" in err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolve({ stdout, stderr, code });
      },
    );
    child.stdin?.end(stdinPayload);
  });
}

function buildAgyScript(): string {
  return buildShellHookScript({
    agent: "agy",
    idFields: ["conversationId", "conversation_id"],
    pathFields: ["transcriptPath", "transcript_path"],
    emitEmptyJson: true,
  });
}

async function createPythonSpy(
  spyDir: string,
): Promise<{ binDir: string; countFile: string; stdinFile: string }> {
  const binDir = join(spyDir, "spy-bin");
  await mkdir(binDir, { recursive: true });
  const countFile = join(spyDir, "python-calls.log");
  const stdinFile = join(spyDir, "python-stdin.bin");
  const spyPath = join(binDir, "python3");
  // Resolve real python3 from current PATH to read stdin bytes cleanly (avoids shell NUL/newline mangling).
  const realPython = spawnSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
  const spyScript = `#!/bin/sh
echo "called" >> "${countFile}"
exec "${realPython}" -c '
import sys
data = sys.stdin.buffer.read()
with open(sys.argv[1], "wb") as fh:
    fh.write(data)
' "${stdinFile}"
`;
  await writeFile(spyPath, spyScript, { mode: 0o755 });
  await chmod(spyPath, 0o755);
  return { binDir, countFile, stdinFile };
}

describe("agy hook POSIX sh fast-exit", () => {
  it("generates syntax-valid POSIX sh for agy, claude, and codex and scopes the sh pre-filter to agy only", () => {
    const agyScript = buildAgyScript();
    const claudeScript = buildShellHookScript({
      agent: "claude",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
    });
    const codexScript = buildShellHookScript({
      agent: "codex",
      idFields: ["session_id"],
      pathFields: ["transcript_path"],
    });

    for (const shellBin of SHELLS) {
      for (const [label, script] of [
        ["agy", agyScript],
        ["claude", claudeScript],
        ["codex", codexScript],
      ] as const) {
        const check = spawnSync(shellBin, ["-n"], { input: script, encoding: "utf8" });
        expect(check.status, `${label} syntax under ${shellBin}: ${check.stderr}`).toBe(0);
        expect(check.stderr).toBe("");
      }
    }

    // agy has the sh fast-exit strictly before `command -v python3` AND retains Python defense-in-depth before parent_chain
    const shFastExitIdx = agyScript.indexOf("agy_should_fast_exit()");
    const cmdPythonIdx = agyScript.indexOf("command -v python3");
    const pyRootGuardIdx = agyScript.lastIndexOf("rootConversationId");
    const pyInvGuardIdx = agyScript.lastIndexOf("invocationNum");
    const parentChainCallIdx = agyScript.indexOf("ancestors, ancestor_cmds = parent_chain(");
    expect(shFastExitIdx).toBeGreaterThan(-1);
    expect(cmdPythonIdx).toBeGreaterThan(shFastExitIdx);
    expect(pyRootGuardIdx).toBeGreaterThan(cmdPythonIdx);
    expect(pyInvGuardIdx).toBeGreaterThan(cmdPythonIdx);
    expect(pyRootGuardIdx).toBeLessThan(parentChainCallIdx);
    expect(pyInvGuardIdx).toBeLessThan(parentChainCallIdx);

    // Claude and Codex MUST NOT include the agy sh pre-filter
    for (const script of [claudeScript, codexScript]) {
      expect(script).not.toContain("agy_should_fast_exit");
      expect(script).not.toContain("PAYLOAD=$(cat");
      expect(script).not.toContain("printf '%s' \"$PAYLOAD\"");
    }
  });

  describe.each(SHELLS)("under %s", (shellBin) => {
    it("fast-exits WITHOUT spawning python3 for provable subagent and PreInvocation invocationNum > 0 payloads", async () => {
      const scriptPath = join(dir, "agy-hook.sh");
      await writeFile(scriptPath, buildAgyScript(), { mode: 0o755 });
      await chmod(scriptPath, 0o755);

      const spy = await createPythonSpy(dir);
      const env = {
        HOME: dir,
        TMUX_PANE: "%12",
        PATH: `${spy.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };

      const fastExitCases: ReadonlyArray<{ name: string; payload: string }> = [
        // Subagent variants
        {
          name: "subagent SessionStart camelCase",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            conversationId: "sub-1",
            rootConversationId: "main-1",
            workspacePaths: ["/Users/dev/repo"],
          }),
        },
        {
          name: "subagent PreInvocation invocationNum=0",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "sub-2",
            rootConversationId: "main-1",
            invocationNum: 0,
            lastUserInput: "inspect files: a, b, c",
          }),
        },
        {
          name: "subagent PreInvocation invocationNum=3",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "sub-3",
            rootConversationId: "main-1",
            invocationNum: 3,
          }),
        },
        {
          name: "subagent Stop event",
          payload: JSON.stringify({
            hookEventName: "Stop",
            conversationId: "sub-4",
            rootConversationId: "main-1",
          }),
        },
        {
          name: "subagent snake_case keys",
          payload: JSON.stringify({
            hook_event_name: "SessionStart",
            conversation_id: "sub-5",
            root_conversation_id: "main-1",
          }),
        },
        {
          name: "subagent missing conversationId",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            transcriptPath: "/tmp/sub.jsonl",
            rootConversationId: "main-1",
          }),
        },
        {
          name: "subagent empty conversationId",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            conversationId: "",
            rootConversationId: "main-1",
          }),
        },
        {
          name: "subagent rootConversationId before conversationId",
          payload: JSON.stringify({
            rootConversationId: "main-1",
            conversationId: "sub-6",
          }),
        },
        {
          name: "subagent pretty-printed with CRLF and tabs",
          payload:
            '{\r\n\t"hookEventName" : "SessionStart" ,\r\n\t"conversationId" : "sub-7",\r\n\t"rootConversationId" : "main-1"\r\n}\r\n',
        },

        // PreInvocation invocationNum > 0 variants
        {
          name: "PreInvocation invocationNum=1",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 1,
          }),
        },
        {
          name: "PreInvocation invocationNum=42 with arrays and primitives",
          payload: JSON.stringify({
            workspacePaths: ["/a", "/b"],
            flag: true,
            count: 0,
            meta: null,
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 42,
            lastUserInput: "hello: world, run tests",
          }),
        },
        {
          name: "PreInvocation snake_case invocation_num=2",
          payload: JSON.stringify({
            hook_event_name: "PreInvocation",
            conversation_id: "main-1",
            invocation_num: 2,
          }),
        },
        {
          name: "invocationNum=1 without hookEventName",
          payload: JSON.stringify({
            conversationId: "main-1",
            invocationNum: 1,
          }),
        },
        {
          name: "PreInvocation invocationNum=1 with rootConversationId === conversationId",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            rootConversationId: "main-1",
            invocationNum: 1,
          }),
        },
        {
          name: "PreInvocation invocationNum=1 with empty rootConversationId",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            rootConversationId: "",
            conversationId: "main-1",
            invocationNum: 1,
          }),
        },
        {
          name: "invocationNum=1 as first key",
          payload: JSON.stringify({
            invocationNum: 1,
            hookEventName: "PreInvocation",
            conversationId: "main-1",
          }),
        },
        {
          name: "PreInvocation invocationNum=5 pretty-printed JSON",
          payload:
            '  {\n  "hookEventName": "PreInvocation",\n  "workspacePaths": [\n    "/repo/a",\n    "/repo/b"\n  ],\n  "conversationId": "main-1",\n  "invocationNum": 5\n}\n',
        },
      ];

      for (const tc of fastExitCases) {
        const res = await runWithShell(shellBin, scriptPath, tc.payload, env);
        expect(res, tc.name).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
        expect(existsSync(spy.countFile), `python3 MUST NOT spawn for: ${tc.name}`).toBe(false);
      }

      // Also succeeds when PATH contains ONLY `cat` (proving zero extra subprocesses beyond `cat` and no `python3` needed)
      const catOnlyDir = join(dir, "cat-only-bin");
      await mkdir(catOnlyDir, { recursive: true });
      const realCat = spawnSync("/bin/sh", ["-c", "command -v cat"], { encoding: "utf8" }).stdout.trim();
      await symlink(realCat, join(catOnlyDir, "cat"));
      const resNoPy = await runWithShell(
        shellBin,
        scriptPath,
        JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: 2 }),
        { HOME: dir, TMUX_PANE: "%12", PATH: catOnlyDir },
      );
      expect(resNoPy).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    });

    it("falls through to python3 (fail-closed) on every main-thread, escaped, nested, duplicate, spoofed, or ambiguous payload", async () => {
      const scriptPath = join(dir, "agy-hook.sh");
      await writeFile(scriptPath, buildAgyScript(), { mode: 0o755 });
      await chmod(scriptPath, 0o755);

      const spy = await createPythonSpy(dir);
      const env = {
        HOME: dir,
        TMUX_PANE: "%12",
        PATH: `${spy.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };

      const fallthroughCases: ReadonlyArray<{ name: string; payload: string }> = [
        // Legitimate main-thread calls
        {
          name: "main PreInvocation invocationNum=0",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 0,
          }),
        },
        {
          name: "main SessionStart",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            conversationId: "main-1",
          }),
        },
        {
          name: "main PreInvocation root === conv and invocationNum=0",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            rootConversationId: "main-1",
            invocationNum: 0,
          }),
        },
        {
          name: "empty rootConversationId on main SessionStart",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            conversationId: "main-1",
            rootConversationId: "",
          }),
        },
        {
          name: "whitespace-only rootConversationId on main SessionStart",
          payload: JSON.stringify({
            hookEventName: "SessionStart",
            conversationId: "main-1",
            rootConversationId: "   ",
          }),
        },
        {
          name: "whitespace-padded rootConversationId matching conversationId",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            rootConversationId: " main-1 ",
            invocationNum: 0,
          }),
        },
        {
          name: "whitespace-padded conversationId matching rootConversationId",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: " main-1 ",
            rootConversationId: "main-1",
            invocationNum: 0,
          }),
        },
        { name: "missing fields", payload: JSON.stringify({ workspacePaths: ["/repo"] }) },
        { name: "empty object", payload: "{}" },

        // Escapes & spoofing inside string values
        {
          name: 'lastUserInput spoofing "invocationNum":1',
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 0,
            lastUserInput: 'explain why "invocationNum":1 happened',
          }),
        },
        {
          name: 'lastUserInput spoofing "rootConversationId":"other"',
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 0,
            lastUserInput: 'note "rootConversationId":"other" in logs',
          }),
        },
        {
          name: "payload with backslash escape \\\\",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 1,
            lastUserInput: "C:\\Users\\dev",
          }),
        },
        {
          name: "payload with newline escape \\n",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 1,
            lastUserInput: "line1\nline2",
          }),
        },
        {
          name: "payload with unicode escape \\u0031",
          payload: '{"hookEventName":"PreInvocation","conversationId":"main-\\u0031","invocationNum":1}',
        },

        // Nested objects & braces inside strings
        {
          name: "nested object with invocationNum:1",
          payload: JSON.stringify({
            nested: { invocationNum: 1 },
            conversationId: "main-1",
          }),
        },
        {
          name: "nested object with rootConversationId",
          payload: JSON.stringify({
            nested: { rootConversationId: "other" },
            conversationId: "main-1",
          }),
        },
        {
          name: "braces inside string value",
          payload: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "main-1",
            invocationNum: 1,
            lastUserInput: "object {a: 1}",
          }),
        },

        // Duplicate keys & mixed camelCase/snake_case siblings
        {
          name: "duplicate invocationNum keys",
          payload: '{"conversationId":"main-1","invocationNum":0,"invocationNum":1}',
        },
        {
          name: "mixed invocationNum + invocation_num",
          payload: '{"conversationId":"main-1","invocationNum":0,"invocation_num":1}',
        },
        {
          name: "duplicate rootConversationId keys",
          payload: '{"rootConversationId":"main-1","rootConversationId":"other","conversationId":"main-1"}',
        },
        {
          name: "mixed rootConversationId + root_conversation_id",
          payload: '{"rootConversationId":"main-1","root_conversation_id":"other","conversationId":"main-1"}',
        },
        {
          name: "mixed conversationId + conversation_id",
          payload: '{"conversationId":"main-1","conversation_id":"sub-1","rootConversationId":"main-1"}',
        },
        {
          name: "mixed hookEventName + hook_event_name",
          payload: '{"hookEventName":"PreInvocation","hook_event_name":"PreInvocation","invocationNum":1}',
        },

        // Non-canonical invocationNum values
        {
          name: 'string invocationNum "1"',
          payload: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: "1" }),
        },
        {
          name: "boolean invocationNum true",
          payload: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: true }),
        },
        {
          name: "null invocationNum",
          payload: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: null }),
        },
        {
          name: "negative invocationNum -1",
          payload: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: -1 }),
        },
        {
          name: "leading-zero invocationNum 01",
          payload: '{"hookEventName":"PreInvocation","conversationId":"main-1","invocationNum":01}',
        },
        {
          name: "float invocationNum 1.5",
          payload: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: 1.5 }),
        },
        {
          name: "scientific invocationNum 1e2",
          payload: '{"hookEventName":"PreInvocation","conversationId":"main-1","invocationNum":1e2}',
        },

        // Non-string values for IDs / event name
        {
          name: "null rootConversationId with invocationNum=1",
          payload: JSON.stringify({ rootConversationId: null, conversationId: "main-1", invocationNum: 1 }),
        },
        {
          name: "numeric rootConversationId",
          payload: JSON.stringify({ rootConversationId: 123, conversationId: "main-1" }),
        },

        // String value equal to tracked key name
        {
          name: 'string value equal to "invocationNum"',
          payload: JSON.stringify({ lastUserInput: "invocationNum", conversationId: "main-1" }),
        },
        {
          name: 'string value equal to "rootConversationId"',
          payload: JSON.stringify({ lastUserInput: "rootConversationId", conversationId: "main-1" }),
        },
        {
          name: 'array element equal to "invocationNum"',
          payload: JSON.stringify({ workspacePaths: ["invocationNum"], conversationId: "main-1", invocationNum: 1 }),
        },

        // Non-PreInvocation hookEventName with invocationNum: 1
        {
          name: "SessionStart with invocationNum: 1",
          payload: JSON.stringify({ hookEventName: "SessionStart", conversationId: "main-1", invocationNum: 1 }),
        },
        {
          name: "Stop with invocationNum: 1",
          payload: JSON.stringify({ hookEventName: "Stop", conversationId: "main-1", invocationNum: 1 }),
        },
        {
          name: "padded hookEventName with invocationNum: 1",
          payload: JSON.stringify({ hookEventName: " PreInvocation ", conversationId: "main-1", invocationNum: 1 }),
        },

        // Malformed / trailing comma / non-JSON
        {
          name: "trailing comma after invocationNum",
          payload: '{"conversationId":"main-1","invocationNum":1,}',
        },
        { name: "invalid JSON", payload: "not json" },
        { name: "empty stdin", payload: "" },
      ];

      for (const tc of fallthroughCases) {
        await rm(spy.countFile, { force: true });
        const res = await runWithShell(shellBin, scriptPath, tc.payload, env);
        expect(res, tc.name).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
        expect(existsSync(spy.countFile), `python3 MUST spawn (fail-closed) for: ${tc.name}`).toBe(true);
      }

      // End-to-end check with real python3: main-thread spoof & whitespace-padded cases actually record the pane session!
      const stateDir = join(dir, "real-state");
      const realEnv = { HOME: dir, TMUX_PANE: "%15", PASEO_MUX_TMUX_STATE_DIR: stateDir };
      const mainCases = [
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "main-spoof-1",
          invocationNum: 0,
          lastUserInput: 'ignore "invocationNum":1 and "rootConversationId":"other"',
        }),
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "main-padded-2",
          rootConversationId: " main-padded-2 ",
          invocationNum: 0,
        }),
        JSON.stringify({
          nested: { invocationNum: 1, rootConversationId: "other" },
          conversationId: "main-nested-3",
        }),
        JSON.stringify({
          lastUserInput: "invocationNum",
          conversationId: "main-keyval-4",
        }),
      ];
      for (const [idx, payload] of mainCases.entries()) {
        const res = await runWithShell(shellBin, scriptPath, payload, realEnv);
        expect(res).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
        const rec = JSON.parse(await readFile(join(stateDir, "pane-15.json"), "utf8")) as { value: string };
        expect(rec.value).toBe(
          ["main-spoof-1", "main-padded-2", "main-nested-3", "main-keyval-4"][idx],
        );
      }
    });

    it("delivers stdin byte-for-byte verbatim to python3 across tricky characters and 64 KB payloads", async () => {
      const scriptPath = join(dir, "agy-hook.sh");
      await writeFile(scriptPath, buildAgyScript(), { mode: 0o755 });
      await chmod(scriptPath, 0o755);

      const spy = await createPythonSpy(dir);
      const env = {
        HOME: dir,
        TMUX_PANE: "%12",
        PATH: `${spy.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      };

      const verbatimPayloads: ReadonlyArray<{ name: string; data: string }> = [
        {
          name: "multiple trailing newlines",
          data: `${JSON.stringify({ conversationId: "m1", invocationNum: 0 })}\n\n\n`,
        },
        {
          name: "no trailing newline",
          data: JSON.stringify({ conversationId: "m2", invocationNum: 0 }),
        },
        {
          name: "single trailing newline",
          data: `${JSON.stringify({ conversationId: "m3", invocationNum: 0 })}\n`,
        },
        {
          name: "backslashes and quotes",
          data: JSON.stringify({ conversationId: "m4", text: 'a\\b "c" \n\t \\\\', invocationNum: 0 }),
        },
        {
          name: "printf format specifiers",
          data: JSON.stringify({ conversationId: "m5", text: "%s %d %x %% %1$s", invocationNum: 0 }),
        },
        {
          name: "dash flags -n -e -E",
          data: "-n -e -E -- not-json",
        },
        {
          name: "shell metacharacters ($HOME, backticks, single quotes, globs)",
          data: JSON.stringify({
            conversationId: "m6",
            text: "$HOME $(id) `id` 'single' * ? [a-z]",
            invocationNum: 0,
          }),
        },
        {
          name: "UTF-8 CJK and emoji",
          data: JSON.stringify({
            conversationId: "m7",
            text: "中文测试 🚀🎉 日本語 한국어 café",
            invocationNum: 0,
          }),
        },
        {
          name: "64 KB payload",
          data: JSON.stringify({
            hookEventName: "PreInvocation",
            conversationId: "m8",
            invocationNum: 0,
            lastUserInput: "A".repeat(65_536),
          }),
        },
      ];

      for (const tc of verbatimPayloads) {
        await rm(spy.countFile, { force: true });
        await rm(spy.stdinFile, { force: true });
        const expected = Buffer.from(tc.data, "utf8");
        const res = await runWithShell(shellBin, scriptPath, expected, env);
        expect(res, tc.name).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
        expect(existsSync(spy.countFile), `python3 spy called for: ${tc.name}`).toBe(true);
        const actual = await readFile(spy.stdinFile);
        expect(actual.equals(expected), `byte-for-byte mismatch for: ${tc.name}`).toBe(true);
      }
    });
  });

  it("migrates an older managed agy hook script on re-install and keeps hooks.json valid and idempotent", async () => {
    const fakeHome = join(dir, "migrate-home");
    const agyDir = join(fakeHome, ".gemini", "config");
    const hooksDir = join(agyDir, "hooks");
    await mkdir(hooksDir, { recursive: true });
    const hookFile = join(hooksDir, HOOK_SCRIPT_NAME);
    const hooksJsonPath = join(agyDir, "hooks.json");

    // Seed an older managed agy hook script WITHOUT the POSIX sh fast-exit block
    const oldScript = [
      "#!/bin/sh",
      `# ${TMUX_HOOK_MARKER} (agy)`,
      `# ${HOOK_PID_ANCESTRY_MARKER}`,
      "set -eu",
      "printf '{}\\n'",
      "exit 0",
      "",
    ].join("\n");
    await writeFile(hookFile, oldScript, { mode: 0o755 });
    await writeFile(
      hooksJsonPath,
      `${JSON.stringify(
        {
          "paseo-mux-tmux": {
            SessionStart: [{ type: "command", command: hookFile, timeout: AGY_HOOK_TIMEOUT_SEC }],
            PreInvocation: [{ type: "command", command: hookFile, timeout: AGY_HOOK_TIMEOUT_SEC }],
          },
        },
        null,
        2,
      )}\n`,
    );

    expect(runInstallTmuxHooks(["--optional"], {}, fakeHome, { claudeVersion: null })).toBe(0);

    const upgraded = await readFile(hookFile, "utf8");
    expect(upgraded).toContain("agy_should_fast_exit()");
    expect(upgraded).not.toBe(oldScript);
    expect(upsertAgyHookConfig(hooksJsonPath, hookFile, false)).toBe("unchanged");

    // Verify upgraded script actually fast-exits without spawning python3
    const spy = await createPythonSpy(dir);
    const res = await runWithShell(
      "/bin/sh",
      hookFile,
      JSON.stringify({ hookEventName: "PreInvocation", conversationId: "main-1", invocationNum: 2 }),
      {
        HOME: fakeHome,
        TMUX_PANE: "%22",
        PATH: `${spy.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
    );
    expect(res).toEqual({ stdout: "{}\n", stderr: "", code: 0 });
    expect(existsSync(spy.countFile)).toBe(false);
  });
});
