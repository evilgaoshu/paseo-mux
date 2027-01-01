/**
 * With the input companion Pi takes text literally, so a prompt template would reach the model as the words `/review`,
 * and `/reload` replaces the companion the chat is bound to. Both are refused with nothing sent (#693).
 */
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { listPiCommands } from "../server/harness/pi/commands.js";
import { installPiCompanion, piCompanionInstalled } from "../server/harness/pi/companion-install.js";
import { inspectPiInput, piInputReachable } from "../server/harness/pi/input.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import type { PromptDeliveryContext } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { cleanupPi, REF, startPi, waitFor } from "./pi-fake.js";

const IDLE_SCREEN = readFileSync(fileURLToPath(new URL("./fixtures/tui/pi/idle.screen.txt", import.meta.url)), "utf8");
const CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  nativeInterrupt: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

let root: string;
let env: NodeJS.ProcessEnv;
const list = (remote = false) => listPiCommands({ cwd: join(root, "work"), remote, host: { home: root, env } });
const names = async (remote?: boolean) => (await list(remote)).map((item) => item.name);

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pmx-pi-unsupported-")));
  env = { PI_CODING_AGENT_DIR: join(root, "agent") };
  await put("agent/prompts/review.md", "---\nname: audit\ndescription: Look again\n---\nReview $1\n");
  await put("agent/prompts/team/nested.md", "Nested\n");
  await put("agent/prompts/compact.md", "Mine\n");
  await put("work/.pi/prompts/ship.md", "Ship\n");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await cleanupPi();
});

function recorder(paneId: string) {
  const typed: string[] = [];
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: IDLE_SCREEN } };
    if (method !== "agent.prompt") throw new Error(`unexpected ${method}`);
    typed.push((params as { text: string }).text);
    return {
      type: "agent_prompted" as const,
      agent: {
        terminal_id: paneId, pane_id: paneId, workspace_id: "w", tab_id: "t", name: "pi", agent: "pi",
        agent_status: "idle" as const, focused: true, interactive_ready: true, revision: 1,
        agent_session: { source: "tmux:pi", agent: "pi", kind: "path" as const, value: REF.value },
      },
    };
  });
  return { typed, request };
}

const context = (request: PromptDeliveryContext["request"], delivery: "auto" | "steer" = "auto"): PromptDeliveryContext => ({
  delivery, signal: new AbortController().signal, request, capabilities: () => CAPS,
});

async function withCompanion() {
  const companion = await startPi();
  await waitFor(() => piInputReachable(process.pid, companion.deps));
  const { instanceId } = await inspectPiInput(process.pid, REF, undefined, companion.deps);
  const { typed, request } = recorder("tmux:%1");
  const listedCommands = await list();
  const send = (text: string, delivery: "auto" | "steer" = "auto") =>
    submitPiPrompt(
      { pid: process.pid, instanceId, paneId: "tmux:%1", terminalId: "tmux:%1", ref: REF },
      text,
      { ...context(request, delivery), listedCommands, cwd: join(root, "work") },
      { inputDeps: companion.deps, companionInstalled: async () => false },
    );
  return { send, typed, sent: () => companion.pi.sent.map((item) => item.text), pi: companion.pi };
}

describe("Pi prompt templates with the input companion", () => {
  it.each(["auto", "steer"] as const)("refuses a listed template, with and without arguments (%s)", async (delivery) => {
    const chat = await withCompanion();
    chat.pi.idle = delivery === "auto";
    for (const text of ["/review", "/review the diff", "/review\nthe diff", "  /ship  "]) {
      const name = text.trim().split(/\s/)[0]!;
      expect(await chat.send(text, delivery), text).toEqual({
        type: "rejected",
        message: `Mux cannot run the Pi prompt template ${name}, so nothing was sent. Run it in the terminal instead.`,
      });
    }
    expect(chat.sent()).toEqual([]);
    expect(chat.typed).toEqual([]);
  });

  it("refuses one the menu leaves out: behind a symlink, or with a name it does not show", async () => {
    await put("dotfiles/linked.md", "Linked\n");
    await symlink(join(root, "dotfiles/linked.md"), join(root, "work/.pi/prompts/linked.md"));
    await put("work/.pi/prompts/评审.md", "Review\n");
    const chat = await withCompanion();
    for (const name of ["linked", "评审"]) {
      expect(await names()).not.toContain(name);
      expect(await chat.send(`/${name} now`), name).toMatchObject({ type: "rejected", message: expect.stringContaining(`template /${name}, so nothing`) });
    }
    expect(chat.sent()).toEqual([]);
  });

  it("sends anything that names no template", async () => {
    const chat = await withCompanion();
    chat.pi.idle = false;
    const texts = ["run /review", "/reviewer", "/review/src", "/audit", "/Review", "/Ship", "/tmp/review"];
    for (const text of texts) expect(await chat.send(text, "steer"), text).toEqual({ type: "accepted" });
    expect(chat.sent()).toEqual(texts);
  });

  it("lists templates as Pi names them: after the file, from the folder itself only", async () => {
    const listed = await names();
    expect(listed).toEqual(expect.arrayContaining(["review", "ship"]));
    expect(listed).not.toContain("audit");
    expect(listed.filter((name) => name.includes("nested"))).toEqual([]);
  });
});

describe("Pi /reload", () => {
  const refusal = { type: "rejected", message: expect.stringContaining("would make this chat read-only, so nothing was sent") };
  const typedTarget = (paneId: string) => ({ pid: 4242, ref: REF, instanceId: "backend:4242@1", paneId, terminalId: paneId });

  it("is refused while a companion answers, also when none is on disk", async () => {
    const chat = await withCompanion();
    expect(await chat.send("/reload")).toEqual(refusal);
    expect(await chat.send(" /reload ")).toEqual(refusal);
    expect(chat.typed).toEqual([]);
    // Only the bare word is the command in Pi.
    expect(await chat.send("/reload endpoint fails")).toEqual({ type: "accepted" });
    expect(chat.typed).toEqual(["/reload endpoint fails"]);
    expect(chat.sent()).toEqual([]);
  });

  it("is refused when it would start an installed companion, and typed when there is none or the pane is remote", async () => {
    for (const [paneId, installed, expected] of [
      ["tmux:%1", true, refusal],
      ["tmux:%1", false, { type: "accepted" }],
      ["hc:box/pane", true, { type: "accepted" }],
    ] as const) {
      const { typed, request } = recorder(paneId);
      const result = await submitPiPrompt(typedTarget(paneId), "/reload", context(request), { companionInstalled: async () => installed });
      expect(result, `${paneId} ${installed}`).toEqual(expected);
      expect(typed).toEqual(expected === refusal ? [] : ["/reload"]);
    }
  });

  it("is in the / menu only where it is sent", async () => {
    expect(await names()).toContain("reload");
    await installPiCompanion({ env, home: root });
    expect(await names()).not.toContain("reload");
    expect(await names(true)).toContain("reload");
  });

  it("counts an outdated companion as installed, a foreign file as none, and an unreadable one as installed", async () => {
    const { path } = await installPiCompanion({ env, home: root });
    expect(await piCompanionInstalled(env, root)).toBe(true);
    await writeFile(path, `${readFileSync(path, "utf8")}\n// older`);
    expect(await piCompanionInstalled(env, root)).toBe(true);
    await writeFile(path, "export default () => {};\n");
    expect(await piCompanionInstalled(env, root)).toBe(false);
    await rm(dirname(path), { recursive: true });
    await symlink(dirname(path), dirname(path));
    expect(await piCompanionInstalled(env, root)).toBe(true);
  });
});
