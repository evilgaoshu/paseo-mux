import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveProject,
  isMeaningfulWorkspaceLabel,
  projectNameFromPath,
} from "../client/helpers-place.js";
import {
  DEFAULT_OVERVIEW_SORT,
  defaultSortDirection,
  LOCAL_HOST,
  matchesQuery,
  OVERVIEW_GROUP_OPTIONS,
  type OverviewGroupBy,
  type OverviewSort,
} from "../client/view.js";
import { indexOverview } from "../client/view-index.js";
import { groupedSections, paneSections } from "../client/view-sections.js";
import { overviewAgentSchema, type OverviewAgent, type OverviewWorkspace } from "../shared/rpc.js";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: <T,>(spec: { ios?: T; default?: T }) => spec.ios ?? spec.default },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(
  ({ children }: { children?: unknown }) => children,
  { Content: ModalContent },
);

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal,
  ProviderIcon: undefined,
}));

function agent(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return overviewAgentSchema.parse({
    terminalId: id,
    paneId: `p-${id}`,
    name: null,
    title: id,
    kind: "claude",
    harness: "Claude Code",
    provider: "mux-claude",
    status: "idle",
    cwd: "/Users/yue/Repo/paseo-mux",
    paseoAgentId: null,
    attachCommand: "hc attach",
    attach: null,
    inputReady: true,
    canRestart: false,
    ...extra,
  });
}

function plain(id: string, extra: Partial<OverviewAgent> = {}): OverviewAgent {
  return agent(id, {
    kind: null,
    harness: null,
    provider: null,
    status: "unknown",
    title: null,
    plain: true,
    isShell: true,
    program: "zsh",
    ...extra,
  });
}

function tab(number: number, label: string, agents: OverviewAgent[]) {
  return { tabId: `tab-${number}-${label}`, number, label, focused: false, status: "idle" as const, agents };
}

function ws(
  workspaceId: string,
  number: number,
  label: string,
  tabs: ReturnType<typeof tab>[],
  extra: Partial<OverviewWorkspace> = {},
): OverviewWorkspace {
  return {
    workspaceId,
    number,
    label,
    focused: false,
    cwd: null,
    status: "idle",
    tabs,
    ...extra,
  };
}

const ids = (items: readonly { agent: OverviewAgent }[]) => items.map((x) => x.agent.terminalId);

afterEach(() => {
  vi.useRealTimers();
});

describe("project name derivation and worktree normalization", () => {
  it("distinguishes meaningful explicit workspace labels from generic/default/numeric/hash labels", () => {
    expect(isMeaningfulWorkspaceLabel("paseo-mux")).toBe(true);
    expect(isMeaningfulWorkspaceLabel("  My App  ")).toBe(true);
    expect(isMeaningfulWorkspaceLabel("ws-1")).toBe(true);

    expect(isMeaningfulWorkspaceLabel("")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("   ")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("default")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("Default")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("DEFAULT")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("0")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("12")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("sp0123456789abcdef")).toBe(false);
    expect(isMeaningfulWorkspaceLabel("hc:ws:sp0123456789abcdef")).toBe(false);
  });

  it("extracts repo names from normal paths, trailing slashes, Windows backslashes, and .worktrees paths", () => {
    expect(projectNameFromPath("/Users/yue/Repo/paseo-mux")).toBe("paseo-mux");
    expect(projectNameFromPath("/Users/yue/Repo/paseo-mux///")).toBe("paseo-mux");
    expect(projectNameFromPath("C:\\Users\\yue\\Repo\\paseo-mux\\")).toBe("paseo-mux");

    expect(projectNameFromPath("/Users/yue/Repo/paseo-mux/.worktrees/fix-xxx")).toBe("paseo-mux");
    expect(projectNameFromPath("/Users/yue/Repo/paseo-mux/.worktrees/fix-xxx/plugin/client/")).toBe("paseo-mux");
    expect(projectNameFromPath("C:\\Users\\yue\\Repo\\paseo-mux\\.worktrees\\feat-sort\\plugin")).toBe("paseo-mux");
    expect(projectNameFromPath("/Users/yue/Repo/quipu/.WORKTREES/sub/.worktrees/nested")).toBe("quipu");

    expect(projectNameFromPath(null)).toBeNull();
    expect(projectNameFromPath("")).toBeNull();
    expect(projectNameFromPath("   ")).toBeNull();
    expect(projectNameFromPath("/")).toBeNull();
    expect(projectNameFromPath("///")).toBeNull();
    expect(projectNameFromPath("\\")).toBeNull();
    expect(projectNameFromPath("C:\\")).toBeNull();
    expect(projectNameFromPath("C:/.worktrees/foo")).toBeNull();
    expect(projectNameFromPath("/.worktrees/foo")).toBeNull();
    expect(projectNameFromPath("/tmp/sp0123456789abcdef")).toBeNull();
    expect(projectNameFromPath(".")).toBeNull();
    expect(projectNameFromPath("..")).toBeNull();
  });

  it("applies Rule 1 (explicit workspace label -> agent.cwd -> workspace.cwd -> fallback)", () => {
    expect(deriveProject({ number: 1, label: "paseo-mux", cwd: "/other/dir" }, "/Users/yue/Repo/different")).toEqual({
      key: "named:paseo-mux",
      name: "paseo-mux",
      isFallback: false,
    });
    expect(deriveProject({ number: 0, label: "default", cwd: "/Users/yue/Repo/fallback-repo" }, "/Users/yue/Repo/paseo-mux/.worktrees/fix-1")).toEqual({
      key: "named:paseo-mux",
      name: "paseo-mux",
      isFallback: false,
    });
    expect(deriveProject({ number: 0, label: "0", cwd: "/Users/yue/Repo/quipu/.worktrees/pr-2" }, null)).toEqual({
      key: "named:quipu",
      name: "quipu",
      isFallback: false,
    });
    expect(deriveProject({ number: 0, label: "default", cwd: "/" }, "/")).toEqual({
      key: "fallback:default",
      name: "default",
      isFallback: true,
    });
    expect(deriveProject({ number: 2, label: "2", cwd: null }, null)).toEqual({
      key: "fallback:workspace 2",
      name: "workspace 2",
      isFallback: true,
    });
    expect(deriveProject({ number: 3, label: "sp0123456789abcdef", cwd: null }, null)).toEqual({
      key: "fallback:workspace 3",
      name: "workspace 3",
      isFallback: true,
    });
  });
});

describe("dynamic Scheme A grouping and sorting", () => {
  const NOW = Date.parse("2026-12-12T12:00:00Z");
  const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

  it("groups by project A->Z / Z->A, merges duplicate explicit names, splits generic workspaces by cwd/worktree, and keeps fallbacks last", () => {
    const workspaces: OverviewWorkspace[] = [
      // Two separate workspaces sharing explicit project name "paseo-mux" across backends -> merge!
      ws("hc:ws:1", 1, "paseo-mux", [
        tab(1, "t", [
          agent("hc:a1", { backend: "herdr-core", title: "Local work", status: "working", lastActivityAt: ago(5) }),
          plain("hc:sh1", { backend: "herdr-core" }),
        ]),
      ], { backend: "herdr-core", cwd: "/Users/yue/Repo/paseo-mux" }),
      ws("tmux:ws:2", 2, "paseo-mux", [
        tab(1, "t", [
          agent("tmux:%1", { backend: "tmux", title: "Urgent approval", status: "blocked", lastActivityAt: ago(20) }),
        ]),
      ], { backend: "tmux", cwd: "/Users/yue/Repo/paseo-mux" }),
      // Generic "default" workspace with panes in worktree of paseo-mux, another repo "alpha", and one with no cwd (fallback).
      ws("hc:ws:3", 3, "default", [
        tab(1, "t", [
          agent("hc:wt1", { backend: "herdr-core", title: "Worktree fix", status: "idle", cwd: "/Users/yue/Repo/paseo-mux/.worktrees/feat-sort/plugin", lastActivityAt: ago(2) }),
          agent("hc:alpha", { backend: "herdr-core", title: "Alpha task", status: "idle", cwd: "/Users/yue/Repo/alpha/" }),
          agent("hc:unrooted", { backend: "herdr-core", title: "Root task", status: "idle", cwd: "/" }),
        ]),
      ], { backend: "herdr-core", cwd: null }),
      // Empty workspace with explicit name "zebra" -> visible in project mode under `all`.
      ws("hc:ws:4", 4, "zebra", [], { backend: "herdr-core", cwd: "/Users/yue/Repo/zebra" }),
    ];

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "project", dir: "asc" });
    expect(asc.map((s) => s.title)).toEqual(["alpha", "paseo-mux", "zebra", "default"]);
    expect(asc.map((s) => s.key)).toEqual([
      "project:named:alpha",
      "project:named:paseo-mux",
      "project:named:zebra",
      "project:fallback:default",
    ]);

    // Merged paseo-mux section: 3 agents sorted by urgency (blocked -> working -> idle), then the plain terminal, both backends, ambiguous local workspaces -> newWorkspaceId null.
    const paseo = asc[1]!;
    expect(ids(paseo.items)).toEqual(["tmux:%1", "hc:a1", "hc:wt1", "hc:sh1"]);
    expect(paseo.backends).toEqual(["herdr-core", "tmux"]);
    expect(paseo.newWorkspaceId).toBeNull();

    // Single-workspace projects expose their workspace id for "+".
    expect(asc[0]!.newWorkspaceId).toBe("hc:ws:3");
    expect(asc[2]!.items).toEqual([]);
    expect(asc[2]!.newWorkspaceId).toBe("hc:ws:4");

    // Descending keeps named projects Z->A and fallback "default" last.
    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "project", dir: "desc" });
    expect(desc.map((s) => s.title)).toEqual(["zebra", "paseo-mux", "alpha", "default"]);

    // Search matches derived project name even for a pane inside a "default" workspace.
    const index = indexOverview(workspaces);
    const alphaPane = index.items.find((i) => i.agent.terminalId === "hc:alpha")!;
    expect(matchesQuery(alphaPane, "alpha")).toBe(true);
    expect(groupedSections(workspaces, "all", "alpha", "all", "all", DEFAULT_OVERVIEW_SORT).map((s) => s.title)).toEqual(["alpha"]);
  });

  it("groups by host (local first then remotes A->Z in asc; remotes Z->A then local in desc) and omits empty workspaces", () => {
    const workspaces: OverviewWorkspace[] = [
      ws("hc:ws:1", 1, "work", [
        tab(1, "t", [
          agent("hc:sgcc/t1", { title: "SGCC job" }),
          agent("hc:t2", { title: "Local job" }),
          agent("hc:homelab/t3", { title: "Homelab job" }),
        ]),
      ], { backend: "herdr-core" }),
      ws("hc:ws:empty", 2, "empty-local", [], { backend: "herdr-core" }),
    ];

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "host", dir: "asc" });
    expect(asc.map((s) => [s.title, s.key, s.newWorkspaceId, ids(s.items)])).toEqual([
      [LOCAL_HOST, "host:local", null, ["hc:t2"]],
      ["homelab", "host:homelab", null, ["hc:homelab/t3"]],
      ["sgcc", "host:sgcc", null, ["hc:sgcc/t1"]],
    ]);

    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "host", dir: "desc" });
    expect(desc.map((s) => s.title)).toEqual(["sgcc", "homelab", LOCAL_HOST]);
  });

  it("groups by agent harness (Antigravity, Claude Code, Codex, Pi, generics, Terminals last), listing plain terminals under all", () => {
    const workspaces: OverviewWorkspace[] = [
      ws("hc:ws:1", 1, "repo", [
        tab(1, "t", [
          agent("t-pi", { kind: "pi", harness: "Pi", provider: "mux-pi" }),
          agent("t-codex", { kind: "codex", harness: "Codex", provider: "mux-codex" }),
          agent("t-claude", { kind: "claude", harness: "Claude Code", provider: "mux-claude" }),
          agent("t-agy", { kind: "agy", harness: "Antigravity", provider: "mux-agy" }),
          agent("t-opencode", { kind: "opencode", harness: null, provider: "mux-generic" }),
          agent("t-gemini", { kind: "Gemini", harness: null, provider: "mux-generic" }),
          plain("t-zsh"),
          plain("t-vim", { isShell: false, program: "vim" }),
        ]),
      ], { backend: "herdr-core" }),
    ];

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "agent", dir: "asc" });
    expect(asc.map((s) => s.title)).toEqual(["Antigravity", "Claude Code", "Codex", "Pi", "Gemini", "opencode", "Terminals"]);
    expect(asc.at(-1)).toMatchObject({ title: "Terminals", agentBadge: null, newWorkspaceId: null });
    expect(ids(asc.at(-1)!.items)).toEqual(["t-vim", "t-zsh"]);

    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "agent", dir: "desc" });
    expect(desc.map((s) => s.title)).toEqual(["opencode", "Gemini", "Pi", "Codex", "Claude Code", "Antigravity", "Terminals"]);

    // The `terminals` filter leaves only that group.
    const termOnly = groupedSections(workspaces, "terminals", "", "all", "all", { by: "agent", dir: "asc" });
    expect(termOnly.map((s) => [s.title, ids(s.items)])).toEqual([["Terminals", ["t-vim", "t-zsh"]]]);

    // An overview with only plain terminals lists them too.
    const shellsOnly = [ws("hc:ws:1", 1, "shells", [tab(1, "t", [plain("t-zsh")])])];
    expect(groupedSections(shellsOnly, "all", "", "all", "all", { by: "agent", dir: "asc" }).map((s) => [s.title, ids(s.items)])).toEqual([
      ["Terminals", ["t-zsh"]],
    ]);
  });

  it("groups by backend in canonical order (herdr-core, Rex, tmux) and reverses in desc", () => {
    const workspaces: OverviewWorkspace[] = [
      ws("tmux:ws:1", 1, "a", [tab(1, "t", [agent("tmux:%1", { backend: "tmux" })])], { backend: "tmux" }),
      ws("rex:ws:2", 2, "b", [tab(1, "t", [agent("rex:b1", { backend: "rex" })])], { backend: "rex" }),
      ws("hc:ws:3", 3, "c", [tab(1, "t", [agent("hc:t1", { backend: "herdr-core" })])], { backend: "herdr-core" }),
    ];

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "backend", dir: "asc" });
    expect(asc.map((s) => [s.title, s.backendKind])).toEqual([
      ["herdr-core", "herdr-core"],
      ["Rex (Experimental)", "rex"],
      ["tmux", "tmux"],
    ]);

    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "backend", dir: "desc" });
    expect(desc.map((s) => s.title)).toEqual(["tmux", "Rex (Experimental)", "herdr-core"]);
  });

  it("groups by activity recency deterministically without Date.now() (newest first by default, no-activity last)", () => {
    expect(defaultSortDirection("activity")).toBe("desc");
    expect(defaultSortDirection("project")).toBe("asc");

    const workspaces: OverviewWorkspace[] = [
      ws("hc:ws:1", 1, "repo", [
        tab(1, "t", [
          agent("a-earlier", { status: "idle", lastActivityAt: ago(60 * 36) }),
          agent("a-today", { status: "idle", lastActivityAt: ago(60 * 5) }),
          agent("a-hour", { status: "idle", lastActivityAt: ago(40) }),
          agent("a-recent", { status: "idle", lastActivityAt: ago(3) }),
          agent("a-working-notime", { status: "working", lastActivityAt: null }),
          agent("a-notime", { status: "idle", lastActivityAt: null }),
          plain("p-shell", { lastActivityAt: null }),
        ]),
      ], { backend: "herdr-core" }),
    ];

    // System clock jumps 5 years into the future -> grouping with referenceNowMs is 100% unaffected!
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2031-06-01T00:00:00Z"));

    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "activity" }, { referenceNowMs: NOW });
    expect(desc.map((s) => [s.title, ids(s.items)])).toEqual([
      ["Active now", ["a-recent", "a-working-notime"]],
      ["Last hour", ["a-hour"]],
      ["Today", ["a-today"]],
      ["Earlier", ["a-earlier"]],
      ["No recent activity", ["a-notime", "p-shell"]],
    ]);

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "activity", dir: "asc" }, { referenceNowMs: NOW });
    expect(asc.map((s) => s.title)).toEqual(["Earlier", "Today", "Last hour", "Active now", "No recent activity"]);

    // Even when referenceNowMs is omitted, derives deterministically from max pane activity timestamp (never Date.now()).
    const inferred = paneSections(workspaces, "all", "", "all", "all", { by: "activity" });
    expect(inferred.map((s) => s.title)).toEqual(["Active now", "Last hour", "Today", "Earlier", "No recent activity"]);
  });

  it("orders rows inside a group by status urgency -> lastActivityAt desc -> title -> mux order", () => {
    const workspaces: OverviewWorkspace[] = [
      ws("hc:ws:1", 1, "paseo-mux", [
        tab(1, "t", [
          agent("idle-old", { status: "idle", title: "Zeta", lastActivityAt: ago(60) }),
          agent("idle-new", { status: "idle", title: "Alpha", lastActivityAt: ago(10) }),
          agent("working-1", { status: "working", title: "Build", lastActivityAt: ago(30) }),
          agent("finished-1", { status: "done", finishedUnseen: true, title: "Done unseen", lastActivityAt: ago(50) }),
          agent("blocked-1", { status: "blocked", title: "Needs input", lastActivityAt: ago(90) }),
          agent("unknown-1", { status: "unknown", title: "Mystery", lastActivityAt: ago(1) }),
        ]),
      ]),
    ];

    const sections = groupedSections(workspaces, "all", "", "all", "all", { by: "project", dir: "asc" });
    expect(ids(sections[0]!.items)).toEqual([
      "blocked-1",
      "finished-1",
      "working-1",
      "idle-new",
      "idle-old",
      "unknown-1",
    ]);
  });

  it("groups by status in priority order, keeps unknown separate from Idle, and sorts within each section by newest stateChangedAt/activity without Date.now()", () => {
    expect(defaultSortDirection("status")).toBe("asc");

    const workspaces: OverviewWorkspace[] = [
      ws("hc:ws:1", 1, "repo", [
        tab(1, "t", [
          plain("p-shell", { lastActivityAt: ago(1) }),
          agent("unknown-older", { status: "unknown", title: "Unknown Old", stateChangedAt: ago(30), lastActivityAt: ago(5) }),
          agent("unknown-newer", { status: "unknown", title: "Unknown New", stateChangedAt: ago(10), lastActivityAt: ago(10) }),
          agent("idle-fallback-activity", { status: "idle", title: "Idle Activity Only", stateChangedAt: null, lastActivityAt: ago(15) }),
          agent("idle-newest-change", { status: "done", title: "Done Newest", stateChangedAt: ago(5), lastActivityAt: ago(20) }),
          agent("idle-notime", { status: "idle", title: "Idle No Time", stateChangedAt: null, lastActivityAt: null }),
          agent("working-old", { status: "working", title: "Work Old", stateChangedAt: ago(40), lastActivityAt: ago(2) }),
          agent("working-new", { status: "working", title: "Work New", stateChangedAt: ago(4), lastActivityAt: ago(4) }),
          agent("finished-1", { status: "done", finishedUnseen: true, title: "Finished", stateChangedAt: ago(12) }),
          agent("blocked-old", { status: "blocked", title: "Blocked Old", stateChangedAt: ago(25), lastActivityAt: ago(1) }),
          agent("blocked-new", { status: "blocked", title: "Blocked New", stateChangedAt: ago(3), lastActivityAt: ago(3) }),
        ]),
      ], { backend: "herdr-core" }),
    ];

    // System clock jumps 5 years ahead: status grouping and intra-section ordering stay 100% deterministic.
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2031-06-01T00:00:00Z"));

    const asc = groupedSections(workspaces, "all", "", "all", "all", { by: "status", dir: "asc" });
    expect(asc.map((s) => [s.key, s.title, s.statusBucket, ids(s.items)])).toEqual([
      ["status:blocked", "Needs you", "blocked", ["blocked-new", "blocked-old"]],
      ["status:finished", "Finished", "finished", ["finished-1"]],
      ["status:working", "Working", "working", ["working-new", "working-old"]],
      ["status:idle", "Idle", "idle", ["idle-newest-change", "idle-fallback-activity", "idle-notime"]],
      ["status:unknown", "Status unknown", "unknown", ["unknown-newer", "unknown-older"]],
      ["status:terminals", "Terminals", "terminals", ["p-shell"]],
    ]);

    // Unknown agents must never be merged into Idle.
    const idleSection = asc.find((s) => s.statusBucket === "idle")!;
    expect(idleSection.items.some((item) => item.agent.status === "unknown")).toBe(false);

    // Reverse order flips section order cleanly while keeping newest-first inside each section.
    const desc = groupedSections(workspaces, "all", "", "all", "all", { by: "status", dir: "desc" });
    expect(desc.map((s) => s.title)).toEqual([
      "Terminals",
      "Status unknown",
      "Idle",
      "Working",
      "Finished",
      "Needs you",
    ]);
    expect(ids(desc.find((s) => s.statusBucket === "blocked")!.items)).toEqual(["blocked-new", "blocked-old"]);
  });
});

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function collectElements(node: unknown, predicate: (el: ElementNode) => boolean, out: ElementNode[] = []): ElementNode[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ElementNode;
  if ("type" in el) {
    if (predicate(el)) out.push(el);
    if (el.props && "children" in el.props) collectElements(el.props.children, predicate, out);
  }
  return out;
}

describe("SortSheet Paseo-native picker", () => {
  const theme = {
    colors: {
      surface0: "#181B1A",
      surface1: "#1E2120",
      surface2: "#272A29",
      border: "#252B2A",
      foreground: "#fafafa",
      foregroundMuted: "#A1A5A4",
      accent: "#20744A",
      accentForeground: "#ffffff",
      statusSuccess: "#6cb17b",
      statusWarning: "#c09664",
      statusDanger: "#d8847b",
    },
  };

  async function renderSortSheet(sort: OverviewSort, onChange = vi.fn(), onClose = vi.fn()) {
    const modPath = "../client/ui/sort-sheet.js";
    const stylesPath = "../client/ui/styles.js";
    const [{ SortSheet }, { useStyles }] = await Promise.all([
      import(modPath) as Promise<{ SortSheet: (props: Record<string, unknown>) => unknown }>,
      import(stylesPath) as Promise<{ useStyles: (t: typeof theme, compact: boolean) => Record<string, unknown> }>,
    ]);
    // biome-ignore lint/correctness/useHookAtTopLevel: invoked directly in unit test outside React.
    const styles = useStyles(theme, true);
    const tree = SortSheet({ open: true, sort, onChange, onClose, theme, styles });
    return { tree, onChange, onClose };
  }

  it("lists all 6 dimensions (including Status), updates grouping without auto-closing, and does not flip direction on re-tap", async () => {
    const { tree, onChange, onClose } = await renderSortSheet({ by: "project", dir: "asc" });
    const radios = collectElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio");
    expect(radios).toHaveLength(OVERVIEW_GROUP_OPTIONS.length);
    const radioByPrefix = (prefix: string) =>
      radios.find((r) => typeof r.props?.accessibilityLabel === "string" && r.props.accessibilityLabel.startsWith(prefix))!;
    const statusRadio = radioByPrefix("Status");
    const projectRadio = radioByPrefix("Project");
    const activityRadio = radioByPrefix("Activity");
    expect(statusRadio).toBeDefined();
    expect(projectRadio.props?.accessibilityState).toEqual({ checked: true });
    expect(projectRadio.props?.["aria-checked"]).toBe(true);
    expect(activityRadio.props?.accessibilityState).toEqual({ checked: false });
    expect(activityRadio.props?.["aria-checked"]).toBe(false);
    // Selected option renders a Lucide Check icon (not raw Unicode "✓"); unselected options omit it.
    const selectedChecks = collectElements(projectRadio, (el) => el.type === "Icon" && el.props?.name === "Check");
    expect(selectedChecks).toHaveLength(1);
    expect(selectedChecks[0]!.props?.size).toBe(15);
    expect(collectElements(activityRadio, (el) => el.type === "Icon" && el.props?.name === "Check")).toEqual([]);
    expect(collectElements(tree, (el) => el.type === "Text" && el.props?.children === "✓")).toEqual([]);

    // Radio Pressables apply hover and inset focus styles cleanly.
    type StyleFn = (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    const selectedStyle = (projectRadio.props!.style as StyleFn)({ pressed: false, hovered: true, focused: true });
    const unselectedStyle = (activityRadio.props!.style as StyleFn)({ pressed: false, hovered: true, focused: true });
    expect(selectedStyle).toEqual(expect.arrayContaining([expect.objectContaining({ opacity: 0.92 }), expect.objectContaining({ outlineWidth: 2, outlineOffset: -2 })]));
    expect(unselectedStyle).toEqual(expect.arrayContaining([expect.objectContaining({ backgroundColor: expect.any(String) }), expect.objectContaining({ outlineWidth: 2, outlineOffset: -2 })]));

    // Tapping Activity switches to activity with its default direction ("desc" = newest first) WITHOUT closing the sheet.
    (activityRadio.props!.onPress as () => void)();
    expect(onChange).toHaveBeenCalledWith({ by: "activity", dir: "desc" });
    expect(onClose).not.toHaveBeenCalled();

    // Tapping Status switches to status with its default direction ("asc" = Needs you first) WITHOUT closing.
    onChange.mockClear();
    (statusRadio.props!.onPress as () => void)();
    expect(onChange).toHaveBeenCalledWith({ by: "status", dir: "asc" });
    expect(onClose).not.toHaveBeenCalled();

    // Re-tapping the already-selected Project radio neither flips direction nor closes the sheet.
    onChange.mockClear();
    (projectRadio.props!.onPress as () => void)();
    expect(onChange).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("renders contextual Order chips with Lucide direction icons and lets users configure group and order in one session before closing", async () => {
    const checkDimension = async (by: OverviewGroupBy, expectedLabels: [string, string], expectedDirs: ["asc" | "desc", "asc" | "desc"], clickIndex: number) => {
      const { tree, onChange, onClose } = await renderSortSheet({ by, dir: defaultSortDirection(by) });
      const orderGroup = collectElements(tree, (el) => el.type === "View" && el.props?.accessibilityLabel === "Order")[0];
      expect(orderGroup).toBeDefined();
      expect(orderGroup!.props?.accessibilityRole).toBe("tablist");
      const chips = collectElements(orderGroup, (el) => typeof el.type === "function" && (el.type as { name?: string }).name === "Chip");
      expect(chips.map((c) => c.props?.label)).toEqual(expectedLabels);
      chips.forEach((chip, i) => {
        expect(chip.props?.accessibilityRole).toBe("tab");
        const icon = chip.props?.icon as ElementNode | undefined;
        expect(typeof icon?.type).toBe("function");
        expect((icon?.type as { name?: string } | undefined)?.name).toBe("SortDirectionIcon");
        expect(icon?.props?.dir).toBe(expectedDirs[i]);
        expect(icon?.props?.size).toBe(12);
      });

      // Re-tapping the already-selected order chip is a no-op and keeps the sheet open.
      const selectedIdx = chips.findIndex((c) => c.props?.selected === true);
      (chips[selectedIdx]!.props!.onPress as () => void)();
      expect(onChange).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      // Switching to the opposite order updates sort WITHOUT auto-closing.
      (chips[clickIndex]!.props!.onPress as () => void)();
      expect(onChange).toHaveBeenCalledWith({ by, dir: expectedDirs[clickIndex] });
      expect(onClose).not.toHaveBeenCalled();
    };

    await checkDimension("status", ["Needs you first", "Reverse order"], ["asc", "desc"], 1);
    await checkDimension("project", ["A → Z", "Z → A"], ["asc", "desc"], 1);
    await checkDimension("host", ["Local first (A → Z)", "Remote first (Z → A)"], ["asc", "desc"], 1);
    await checkDimension("activity", ["Newest first", "Oldest first"], ["desc", "asc"], 1);

    // Multi-step session: switch Group by -> switch Order -> close via Done button (and Modal onOpenChange).
    let currentSort: OverviewSort = { by: "project", dir: "asc" };
    const onChange = vi.fn((next: OverviewSort) => {
      currentSort = next;
    });
    const onClose = vi.fn();

    const step1 = await renderSortSheet(currentSort, onChange, onClose);
    const hostRadio = collectElements(
      step1.tree,
      (el) => el.type === "Pressable" && el.props?.accessibilityRole === "radio" && typeof el.props?.accessibilityLabel === "string" && el.props.accessibilityLabel.startsWith("Host"),
    )[0]!;
    (hostRadio.props!.onPress as () => void)();
    expect(currentSort).toEqual({ by: "host", dir: "asc" });
    expect(onClose).not.toHaveBeenCalled();

    const step2 = await renderSortSheet(currentSort, onChange, onClose);
    const orderChips = collectElements(
      collectElements(step2.tree, (el) => el.type === "View" && el.props?.accessibilityLabel === "Order")[0],
      (el) => typeof el.type === "function" && (el.type as { name?: string }).name === "Chip",
    );
    (orderChips[1]!.props!.onPress as () => void)();
    expect(currentSort).toEqual({ by: "host", dir: "desc" });
    expect(onClose).not.toHaveBeenCalled();

    const step3 = await renderSortSheet(currentSort, onChange, onClose);
    const doneBtn = collectElements(step3.tree, (el) => typeof el.type === "function" && (el.type as { name?: string }).name === "Button" && el.props?.label === "Done")[0];
    expect(doneBtn).toBeDefined();
    expect(doneBtn!.props?.kind).toBe("primary");
    (doneBtn!.props!.onPress as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Sheet's native close / backdrop dismissal also invokes onClose.
    const modal = step3.tree as ElementNode;
    (modal.props!.onOpenChange as (next: boolean) => void)(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
