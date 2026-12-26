import { describe, expect, it, vi } from "vitest";
import type { PluginTheme } from "@getpaseo/plugin";
import type { BackendsHealth } from "../shared/rpc.js";
import { derivePalette, type ThemeColors } from "../client/ui/theme-colors.js";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useState: <T,>(init: T | (() => T)) => [typeof init === "function" ? (init as () => T)() : init, vi.fn()] as const,
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web", select: (opts: { default?: string }) => opts.default ?? "monospace" },
  Text: "Text",
  View: "View",
}));

const ModalContent = ({ children }: { children?: unknown }) => children;
const Modal = Object.assign(({ children }: { children?: unknown }) => children, { Content: ModalContent });

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal,
}));

const ErrorText = ({ error }: { error?: string | null }) =>
  error ? { type: "ErrorText", props: { error, children: error } } : null;
const SheetSection = ({ children }: { children?: unknown }) => children;
const BackendIcon = "BackendIcon";
const Badge = "Badge";
const Button = "Button";

vi.mock("../client/ui/primitives.js", () => ({
  BackendIcon,
  Badge,
  Button,
  ErrorText,
  SheetSection,
}));

interface ElementNode {
  type: unknown;
  props?: Record<string, unknown>;
}

function expand(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  const el = node as ElementNode;
  if (!("type" in el)) return node;
  if (typeof el.type === "function") {
    return expand((el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {}));
  }
  if (el.props && "children" in el.props) {
    return { ...el, props: { ...el.props, children: expand(el.props.children) } };
  }
  return el;
}

function collectElements(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
  out: ElementNode[] = [],
): ElementNode[] {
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

function textContent(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  if (node && typeof node === "object" && "props" in node) {
    return textContent((node as ElementNode).props?.children);
  }
  return "";
}

const DARK_COLORS: ThemeColors = {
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
};

const darkTheme = { colors: DARK_COLORS } as unknown as PluginTheme;

const styles = new Proxy(
  {
    text: { color: "#fafafa" },
    muted: { color: "#A1A5A4" },
    danger: { color: "#d8847b" },
    iconText: { color: "#A1A5A4" },
  },
  {
    get: (target, prop: string) => (prop in target ? target[prop as keyof typeof target] : {}),
  },
);

async function loadBackendsSheet() {
  // Computed specifier: tsconfig.json checks tests without JSX; Vitest resolves backends-sheet.tsx at runtime.
  const modPath = "../client/ui/backends-sheet.js";
  return (await import(modPath)) as {
    BackendsSheet: (props: Record<string, unknown>) => ElementNode;
    backendModeLabel: (mode: BackendsHealth["mode"]) => string;
    backendStatusRows: (
      backends: BackendsHealth | undefined,
      workspaces?: readonly unknown[],
    ) => Array<{
      backend: string;
      label: string;
      version: string | null;
      statusLabel: string;
      tone: string;
      detail: string | null;
      isError: boolean;
    }>;
  };
}

describe("BackendsSheet", () => {
  it("builds structured backend status rows for connected, available, unavailable, and disabled backends", async () => {
    const { backendModeLabel, backendStatusRows } = await loadBackendsSheet();

    expect(backendModeLabel("auto")).toBe("Auto (herdr-core + Rex (Experimental) + tmux)");
    expect(backendModeLabel("herdr-core")).toBe("herdr-core only");
    expect(backendModeLabel("rex")).toBe("Rex (Experimental) only");
    expect(backendModeLabel("tmux")).toBe("tmux only");
    expect(backendStatusRows(undefined)).toEqual([]);

    const rows = backendStatusRows({
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
      rex: { enabled: true, available: false, version: null, sessions: 0, error: "socket not found" },
      tmux: { enabled: false, available: false, version: null, sessions: 0, error: null },
    });

    expect(rows).toEqual([
      {
        backend: "herdr-core",
        label: "herdr-core",
        experimental: false,
        version: "0.2.0",
        statusLabel: "Connected",
        tone: "success",
        detail: "1 terminal",
        isError: false,
      },
      {
        backend: "rex",
        label: "Rex",
        experimental: true,
        version: null,
        statusLabel: "Unavailable",
        tone: "danger",
        detail: "socket not found",
        isError: true,
      },
      {
        backend: "tmux",
        label: "tmux",
        experimental: false,
        version: null,
        statusLabel: "Disabled",
        tone: "muted",
        detail: null,
        isError: false,
      },
    ]);
  });

  it("renders structured per-backend rows with unified local + remote Overview counts, zero duplicate header versions, and Open Mux settings button", async () => {
    const { BackendsSheet } = await loadBackendsSheet();
    const mkPane = (terminalId: string, backend: "herdr-core" | "rex" | "tmux") => ({
      backend,
      terminalId,
      paneId: terminalId,
      name: null,
      title: "Agent",
      kind: "claude",
      harness: "Claude Code",
      provider: "mux-claude",
      status: "idle",
      cwd: "/repo",
      paseoAgentId: null,
      duplicateChatIds: [],
      attachCommand: "",
      attach: null,
      inputReady: true,
      inputMode: null,
      canRestart: false,
      paneNumber: 1,
      paneLabel: null,
      plain: false,
      program: null,
      isShell: false,
      lastActivityAt: null,
      lastActivitySource: null,
      stateChangedAt: null,
      stateChangedExact: false,
      stateChangeSeq: 0,
      sessionStartedAt: null,
      lastAssistantAt: null,
      model: null,
      cache: null,
      finishedUnseen: false,
      sessionRef: null,
      blockingSubprocess: null,
      pendingDecision: null,
      lastReply: null,
    });
    const workspaces = [
      {
        backend: "herdr-core",
        workspaceId: "hc:w1",
        number: 1,
        label: "local-ws",
        focused: true,
        cwd: "/repo",
        status: "idle",
        tabs: [
          { tabId: "hc:t1", number: 1, label: "t1", focused: true, status: "idle", agents: [mkPane("hc:a1", "herdr-core"), mkPane("hc:homelab/a2", "herdr-core"), mkPane("hc:homelab/a3", "herdr-core")] },
        ],
      },
      {
        backend: "tmux",
        workspaceId: "tmux:ws:$0",
        number: 2,
        label: "mux",
        focused: false,
        cwd: "/repo",
        status: "idle",
        tabs: [
          { tabId: "tmux:w0", number: 1, label: "sh", focused: false, status: "idle", agents: [mkPane("tmux:%1", "tmux")] },
        ],
      },
    ];
    const openSettings = vi.fn();
    const onClose = vi.fn();

    const tree = expand(
      BackendsSheet({
        open: true,
        onClose,
        connection: { status: "connected", version: "herdr-core 0.2.0 · tmux 3.4" },
        backends: {
          mode: "auto",
          herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, error: null },
          rex: { enabled: false, available: false, version: null, sessions: 0, error: null },
          tmux: { enabled: true, available: true, version: "3.4", sessions: 1, error: null },
        },
        workspaces,
        navigation: { openAgent: vi.fn(), openWorkspace: vi.fn(), openSettings },
        styles,
      }),
    );

    const text = textContent(tree);
    expect(text).toContain("Backends · 4 panes");
    expect(text).not.toContain("Connected · herdr-core 0.2.0 · tmux 3.4");
    expect(text).toContain("Backend mode: Auto (herdr-core + Rex (Experimental) + tmux)");
    expect(text).toContain("herdr-core0.2.0");
    expect(text).toContain("3 panes · 1 local · 2 remote");
    expect(text).toContain("Rex");
    expect(text).toContain("tmux3.4");
    expect(text).toContain("1 pane · local");
    expect(text).toContain("Settings → Plugins → Mux");
    expect(text).not.toContain("Settings → Plugins → paseo-mux");

    const icons = collectElements(tree, (el) => el.type === "BackendIcon");
    expect(icons.map((el) => el.props?.backend)).toEqual(["herdr-core", "rex", "tmux"]);

    const badges = collectElements(tree, (el) => el.type === "Badge");
    expect(badges.map((el) => ({ label: el.props?.label, tone: el.props?.tone, dot: el.props?.dot }))).toEqual([
      { label: "Online", tone: "success", dot: true },
      { label: "Connected", tone: "success", dot: true },
      { label: "Experimental", tone: undefined, dot: undefined },
      { label: "Disabled", tone: "muted", dot: true },
      { label: "Available", tone: "success", dot: true },
    ]);

    const selectableTexts = collectElements(
      tree,
      (el) => el.type === "Text" && el.props?.selectable === true,
    ).map(textContent);
    expect(selectableTexts).toContain("3 panes · 1 local · 2 remote");
    expect(selectableTexts).toContain("1 pane · local");

    const openSettingsBtn = collectElements(
      tree,
      (el) => el.type === "Button" && el.props?.label === "Open Mux settings",
    )[0];
    expect(openSettingsBtn).toBeDefined();
    (openSettingsBtn!.props!.onPress as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
    expect(openSettings).toHaveBeenCalledExactlyOnceWith("mux");
  });

  it("renders unavailable connection errors, per-backend error details, and uses theme colors when theme is provided", async () => {
    const { BackendsSheet } = await loadBackendsSheet();
    const palette = derivePalette(DARK_COLORS);

    const tree = expand(
      BackendsSheet({
        open: true,
        onClose: vi.fn(),
        connection: { status: "unavailable", error: "daemon offline" },
        backends: {
          mode: "herdr-core",
          herdrCore: { enabled: true, available: false, version: null, terminals: 0, error: "ENOENT /tmp/herdr.sock" },
          tmux: { enabled: false, available: false, version: null, sessions: 0, error: null },
        },
        styles,
        theme: darkTheme,
      }),
    );

    const errors = collectElements(tree, (el) => el.type === "ErrorText");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.props?.error).toContain("daemon offline");

    const icons = collectElements(tree, (el) => el.type === "BackendIcon");
    expect(icons).toHaveLength(2);
    expect(icons[0]!.props).toMatchObject({ backend: "herdr-core", color: palette.statusDanger });
    expect(icons[1]!.props).toMatchObject({ backend: "tmux", color: DARK_COLORS.foregroundMuted });

    const errorDetail = collectElements(
      tree,
      (el) => el.type === "Text" && textContent(el) === "ENOENT /tmp/herdr.sock",
    );
    expect(errorDetail).toHaveLength(1);
    expect(errorDetail[0]!.props?.selectable).toBe(true);
  });

  it("formats local counts as primary with separate (+M remote) suffix and omits 0 or unknown remote counts (QA-19)", async () => {
    const { backendStatusRows } = await loadBackendsSheet();

    const withRemote = backendStatusRows({
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 7, remoteTerminals: 17, error: null },
      rex: { enabled: true, available: true, version: "1.0.1", sessions: 2, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 3, error: null },
    });
    expect(withRemote.map((row) => ({ backend: row.backend, version: row.version, detail: row.detail }))).toEqual([
      { backend: "herdr-core", version: "0.2.0", detail: "7 terminals (+17 remote)" },
      { backend: "rex", version: "1.0.1", detail: "2 sessions" },
      { backend: "tmux", version: "3.4", detail: "3 sessions" },
    ]);

    const zeroOrUnknownRemote = backendStatusRows({
      mode: "auto",
      herdrCore: { enabled: true, available: true, version: "0.2.0", terminals: 1, remoteTerminals: 0, error: null },
      rex: { enabled: true, available: true, version: "1.0.1", sessions: 1, error: null },
      tmux: { enabled: true, available: true, version: "3.4", sessions: 0, error: null },
    });
    expect(zeroOrUnknownRemote.map((row) => ({ backend: row.backend, version: row.version, detail: row.detail }))).toEqual([
      { backend: "herdr-core", version: "0.2.0", detail: "1 terminal" },
      { backend: "rex", version: "1.0.1", detail: "1 session" },
      { backend: "tmux", version: "3.4", detail: "0 sessions" },
    ]);
  });

  it("distinguishes structured not_installed, not_running, and failed states with muted vs warning tones and wasAvailable detail", async () => {
    const { BackendsSheet, backendStatusRows } = await loadBackendsSheet();
    const palette = derivePalette(DARK_COLORS);

    const backends: BackendsHealth = {
      mode: "auto",
      herdrCore: {
        enabled: true,
        available: false,
        reason: "not_running",
        configured: false,
        wasAvailable: true,
        version: null,
        terminals: 0,
        error: "socket closed",
      },
      rex: {
        enabled: true,
        available: false,
        reason: "not_installed",
        configured: false,
        wasAvailable: false,
        version: null,
        sessions: 0,
        error: "rex not found",
      },
      tmux: {
        enabled: true,
        available: false,
        reason: "failed",
        configured: false,
        wasAvailable: false,
        version: null,
        sessions: 0,
        error: "tmux exited 1",
      },
    };

    const rows = backendStatusRows(backends);
    expect(rows).toEqual([
      {
        backend: "herdr-core",
        label: "herdr-core",
        experimental: false,
        version: null,
        statusLabel: "Not running",
        tone: "muted",
        detail: "Was connected earlier · socket closed",
        isError: false,
      },
      {
        backend: "rex",
        label: "Rex",
        experimental: true,
        version: null,
        statusLabel: "Not installed",
        tone: "muted",
        detail: "rex not found",
        isError: false,
      },
      {
        backend: "tmux",
        label: "tmux",
        experimental: false,
        version: null,
        statusLabel: "Failed",
        tone: "warning",
        detail: "tmux exited 1",
        isError: false,
      },
    ]);

    const tree = expand(
      BackendsSheet({
        open: true,
        onClose: vi.fn(),
        connection: { status: "connected", version: "herdr-core" },
        backends,
        styles: { ...styles, warning: { color: "#c09664" } },
        theme: darkTheme,
      }),
    );

    const icons = collectElements(tree, (el) => el.type === "BackendIcon");
    expect(icons.map((el) => ({ backend: el.props?.backend, color: el.props?.color }))).toEqual([
      { backend: "herdr-core", color: DARK_COLORS.foregroundMuted },
      { backend: "rex", color: DARK_COLORS.foregroundMuted },
      { backend: "tmux", color: palette.statusWarning },
    ]);

    const badges = collectElements(tree, (el) => el.type === "Badge");
    expect(badges.map((el) => ({ label: el.props?.label, tone: el.props?.tone }))).toEqual([
      { label: "Online", tone: "success" },
      { label: "Not running", tone: "muted" },
      { label: "Experimental", tone: undefined },
      { label: "Not installed", tone: "muted" },
      { label: "Failed", tone: "warning" },
    ]);

    const mutedWasAvailableDetail = collectElements(
      tree,
      (el) => el.type === "Text" && textContent(el) === "Was connected earlier · socket closed",
    )[0];
    expect(mutedWasAvailableDetail?.props?.style).toEqual([styles.muted, { paddingLeft: 32 }]);
    const failedDetail = collectElements(
      tree,
      (el) => el.type === "Text" && textContent(el) === "tmux exited 1",
    )[0];
    expect(failedDetail?.props?.style).toEqual([{ color: "#c09664" }, { paddingLeft: 32 }]);
  });
});
