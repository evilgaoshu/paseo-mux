import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FolderFieldStyles {
  input: object;
  inputFocused?: object;
  text: object;
  muted: object;
  list: object;
  option: object;
  optionHovered?: object;
  optionFocused?: object;
  optionLine: object;
}

const RN_PRESSABLE = Symbol("RN.Pressable");
const RN_TEXT = Symbol("RN.Text");
const RN_VIEW = Symbol("RN.View");
const RN_TEXT_INPUT = Symbol("RN.TextInput");
const RN_SCROLL_VIEW = Symbol("RN.ScrollView");
const SDK_TEXT_INPUT = Symbol("SDK.TextInput");
const SDK_SCROLL_VIEW = Symbol("SDK.ScrollView");

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  cleanups: Array<(() => void) | undefined>;
  effectDeps: Array<readonly unknown[] | undefined>;
  stateIndex: number;
  refIndex: number;
  effectIndex: number;
}

const hooks: HookHarness = {
  states: [],
  refs: [],
  cleanups: [],
  effectDeps: [],
  stateIndex: 0,
  refIndex: 0,
  effectIndex: 0,
};

function resetHooks() {
  for (const cleanup of hooks.cleanups) cleanup?.();
  hooks.states = [];
  hooks.refs = [];
  hooks.cleanups = [];
  hooks.effectDeps = [];
  hooks.stateIndex = 0;
  hooks.refIndex = 0;
  hooks.effectIndex = 0;
}

function beginRender() {
  hooks.stateIndex = 0;
  hooks.refIndex = 0;
  hooks.effectIndex = 0;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  return next.some((value, i) => !Object.is(value, prev[i]));
}

let mockQueryData: { folders: Array<{ path: string; source: "backend" | "paseo" | "filesystem" }> } | undefined;
let mockQueryState: { isPending?: boolean; isFetching?: boolean } = {};
let lastQueryOptions: { enabled?: boolean; queryKey?: readonly unknown[] } | undefined;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T,>(init: T | (() => T)) => {
      const idx = hooks.stateIndex++;
      if (!(idx in hooks.states)) {
        hooks.states[idx] = typeof init === "function" ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hooks.states[idx] = typeof next === "function" ? (next as (prev: T) => T)(hooks.states[idx] as T) : next;
      };
      return [hooks.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const idx = hooks.refIndex++;
      if (!(idx in hooks.refs)) {
        hooks.refs[idx] = { current: init };
      }
      return hooks.refs[idx] as { current: T };
    },
    useMemo: <T,>(fn: () => T) => fn(),
    useCallback: <T,>(fn: T) => fn,
    useEffect: (effect: () => undefined | (() => void), deps?: readonly unknown[]) => {
      const idx = hooks.effectIndex++;
      if (!(idx in hooks.effectDeps) || depsChanged(hooks.effectDeps[idx], deps)) {
        hooks.cleanups[idx]?.();
        hooks.effectDeps[idx] = deps;
        const cleanup = effect();
        hooks.cleanups[idx] = typeof cleanup === "function" ? cleanup : undefined;
      }
    },
  };
});

let mockPlatformOS: "android" | "ios" | "web" = "android";

vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: <T,>(spec: { android?: T; default?: T }) => spec.android ?? spec.default,
  },
  Pressable: RN_PRESSABLE,
  Text: RN_TEXT,
  View: RN_VIEW,
  TextInput: RN_TEXT_INPUT,
  ScrollView: RN_SCROLL_VIEW,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => vi.fn(async () => ({ folders: [] })),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: SDK_SCROLL_VIEW,
  TextInput: SDK_TEXT_INPUT,
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { enabled?: boolean; queryKey?: readonly unknown[] }) => {
    lastQueryOptions = options;
    return {
      data: mockQueryData,
      isPending: mockQueryState.isPending ?? false,
      isFetching: mockQueryState.isFetching ?? false,
    };
  },
}));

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

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((entry) => flattenStyle(entry)));
  }
  return typeof style === "object" ? { ...(style as Record<string, unknown>) } : {};
}

const THEME = {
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

async function loadModules() {
  // Computed specifiers: tsconfig.json checks tests without JSX; Vitest resolves .tsx at runtime.
  const folderFieldPath = "../client/folder-field.js";
  const stylesPath = "../client/ui/styles.js";
  const [{ FolderField }, { useStyles }] = await Promise.all([
    import(folderFieldPath) as Promise<{
      FolderField: (props: {
        value: string;
        onChangeText(value: string): void;
        accessibilityLabel: string;
        placeholderTextColor: string;
        editable?: boolean;
        onSubmitEditing?(): void;
        styles: FolderFieldStyles;
      }) => unknown;
    }>,
    import(stylesPath) as Promise<{
      useStyles: (theme: typeof THEME, compact: boolean) => FolderFieldStyles & Record<string, Record<string, unknown>>;
    }>,
  ]);
  return { FolderField, useStyles };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetHooks();
  mockQueryData = undefined;
  mockQueryState = {};
  lastQueryOptions = undefined;
  mockPlatformOS = "android";
});

afterEach(() => {
  resetHooks();
  vi.useRealTimers();
});

describe("FolderField mobile UX fixes (Issue #19)", () => {
  it("uses the Paseo SDK TextInput and ScrollView, never RN TextInput or clipped View, and omits overflow: hidden from styles.list", async () => {
    const { FolderField, useStyles } = await loadModules();
    const compactStyles = useStyles(THEME, true);
    const wideStyles = useStyles(THEME, false);

    // styles.list keeps maxHeight bounds without overflow: "hidden" clipping ScrollView content
    expect(compactStyles.list).toMatchObject({ maxHeight: 220 });
    expect((compactStyles.list as Record<string, unknown>).overflow).toBeUndefined();
    expect(wideStyles.list).toMatchObject({ maxHeight: 280 });
    expect((wideStyles.list as Record<string, unknown>).overflow).toBeUndefined();

    const twentyFolders = Array.from({ length: 20 }, (_, i) => ({
      path: `/Users/dev/workspaces/organization/project-${i + 1}`,
      source: i === 0 ? ("backend" as const) : i === 1 ? ("paseo" as const) : ("filesystem" as const),
    }));
    mockQueryData = { folders: twentyFolders };

    const props = {
      value: "/Users/dev/",
      onChangeText: vi.fn(),
      accessibilityLabel: "Folder",
      placeholderTextColor: THEME.colors.foregroundMuted,
      styles: compactStyles,
    };

    // Unfocused initially: query disabled, no suggestion list rendered.
    beginRender();
    const initialTree = FolderField(props);
    expect(lastQueryOptions?.enabled).toBe(false);
    const initialInputs = collectElements(initialTree, (el) => el.type === SDK_TEXT_INPUT);
    expect(initialInputs).toHaveLength(1);
    expect(collectElements(initialTree, (el) => el.type === RN_TEXT_INPUT)).toEqual([]);
    expect(collectElements(initialTree, (el) => el.type === SDK_SCROLL_VIEW)).toEqual([]);

    // Focus input -> re-render with all 20 suggestions inside SDK ScrollView.
    (initialInputs[0]!.props!.onFocus as () => void)();
    beginRender();
    const focusedTree = FolderField(props);

    expect(lastQueryOptions?.enabled).toBe(true);
    const scrollViews = collectElements(focusedTree, (el) => el.type === SDK_SCROLL_VIEW);
    expect(scrollViews).toHaveLength(1);
    expect(collectElements(focusedTree, (el) => el.type === RN_SCROLL_VIEW)).toEqual([]);
    expect(scrollViews[0]!.props).toMatchObject({
      accessibilityRole: "list",
      keyboardShouldPersistTaps: "handled",
      keyboardDismissMode: "on-drag",
      nestedScrollEnabled: true,
      style: compactStyles.list,
    });

    const options = collectElements(scrollViews[0], (el) => el.type === RN_PRESSABLE);
    expect(options).toHaveLength(20);
  });

  it("uses onPress (not onPressIn) on suggestion rows and avoids forced setTimeout focus stealing", async () => {
    const { FolderField, useStyles } = await loadModules();
    const styles = useStyles(THEME, true);
    mockQueryData = {
      folders: [
        { path: "/Users/dev/repo/paseo-mux", source: "backend" },
        { path: "/Users/dev/repo/other/", source: "paseo" },
      ],
    };

    const onChangeText = vi.fn();
    const render = () => {
      beginRender();
      return FolderField({
        value: "",
        onChangeText,
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        styles,
      });
    };

    // Focus and attach mock input ref simulating native where keyboardShouldPersistTaps keeps input focused.
    let tree = render();
    const input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    const nativeInputRef = { focus: vi.fn(), isFocused: vi.fn(() => true) };
    (input.props!.ref as { current: unknown }).current = nativeInputRef;
    (input.props!.onFocus as () => void)();

    tree = render();
    const options = collectElements(tree, (el) => el.type === RN_PRESSABLE);
    expect(options).toHaveLength(2);
    for (const option of options) {
      expect(typeof option.props?.onPress).toBe("function");
      expect(typeof option.props?.onPressIn).toBe("function");
    }

    // Pressing on native (already focused): updates value with trailing "/", does not steal focus via setTimeout.
    (options[0]!.props!.onPress as () => void)();
    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/paseo-mux/");
    vi.advanceTimersByTime(100);
    expect(nativeInputRef.focus).not.toHaveBeenCalled();

    // Web case: mousedown triggers onBlur (isFocused becomes false) before onPress completes.
    nativeInputRef.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();
    (options[1]!.props!.onPress as () => void)();

    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/other/");
    // Focus is restored synchronously without waiting on a 50ms timer.
    expect(nativeInputRef.focus).toHaveBeenCalledTimes(1);

    // Pending blur timer was cancelled by pick(), so list stays open past 200ms.
    vi.advanceTimersByTime(300);
    tree = render();
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toHaveLength(1);

    // Subsequent blur without a pick closes the suggestion list after 200ms.
    (input.props!.onBlur as () => void)();
    vi.advanceTimersByTime(200);
    tree = render();
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toEqual([]);
  });

  it("keeps the list while a row is held down past the blur delay, and only picks on release (web slow click)", async () => {
    const { FolderField, useStyles } = await loadModules();
    const styles = useStyles(THEME, true);
    mockQueryData = { folders: [{ path: "/Users/dev/repo/paseo-mux", source: "backend" }] };
    const onChangeText = vi.fn();
    const render = () => {
      beginRender();
      return FolderField({ value: "", onChangeText, accessibilityLabel: "Folder", placeholderTextColor: THEME.colors.foregroundMuted, styles });
    };

    let tree = render();
    const input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    const webInput = { focus: vi.fn(), isFocused: vi.fn(() => true) };
    (input.props!.ref as { current: unknown }).current = webInput;
    (input.props!.onFocus as () => void)();
    tree = render();
    let row = collectElements(tree, (el) => el.type === RN_PRESSABLE)[0]!;

    // Web: mousedown blurs the input, then the press starts (react-native-web delays onPressIn ~50ms) and is held.
    webInput.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();
    vi.advanceTimersByTime(50);
    (row.props!.onPressIn as () => void)();
    expect(onChangeText).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    tree = render();
    row = collectElements(tree, (el) => el.type === RN_PRESSABLE)[0]!;
    expect(row).toBeDefined();

    // Release: onPressOut then onPress picks and refocuses; the list stays.
    (row.props!.onPressOut as () => void)();
    (row.props!.onPress as () => void)();
    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/paseo-mux/");
    expect(webInput.focus).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    tree = render();
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toHaveLength(1);

    // A press that is cancelled (drag) while the input is blurred hides the list after the delay, without picking.
    onChangeText.mockClear();
    row = collectElements(tree, (el) => el.type === RN_PRESSABLE)[0]!;
    (row.props!.onPressIn as () => void)();
    (row.props!.onPressOut as () => void)();
    vi.advanceTimersByTime(200);
    tree = render();
    expect(onChangeText).not.toHaveBeenCalled();
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toEqual([]);
  });

  it("truncates long paths from the head with flex: 1 / minWidth: 0 and keeps the source label unshrunk", async () => {
    const { FolderField, useStyles } = await loadModules();
    const styles = useStyles(THEME, true);
    mockQueryData = {
      folders: [
        { path: "/Users/someone/very/deeply/nested/workspace/final-folder-name", source: "backend" },
        { path: "/Users/someone/another/path/paseo-app", source: "paseo" },
        { path: "/Users/someone/plain/filesystem/dir", source: "filesystem" },
      ],
    };

    const render = () => {
      beginRender();
      return FolderField({
        value: "/Users/someone/",
        onChangeText: vi.fn(),
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        styles,
      });
    };

    let tree = render();
    const input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    (input.props!.onFocus as () => void)();
    tree = render();

    const options = collectElements(tree, (el) => el.type === RN_PRESSABLE);
    expect(options).toHaveLength(3);

    // Row 1: backend ("Terminal")
    const row1Texts = collectElements(options[0], (el) => el.type === RN_TEXT);
    expect(row1Texts).toHaveLength(2);
    expect(row1Texts[0]!.props?.children).toBe("/Users/someone/very/deeply/nested/workspace/final-folder-name");
    expect(row1Texts[0]!.props?.numberOfLines).toBe(1);
    expect(row1Texts[0]!.props?.ellipsizeMode).toBe("head");
    expect(flattenStyle(row1Texts[0]!.props?.style)).toMatchObject({ flex: 1, minWidth: 0 });
    expect(row1Texts[1]!.props?.children).toBe("Terminal");
    expect(row1Texts[1]!.props?.numberOfLines).toBe(1);
    expect(flattenStyle(row1Texts[1]!.props?.style)).toMatchObject({ flexShrink: 0 });

    // Row 2: paseo ("Paseo")
    const row2Texts = collectElements(options[1], (el) => el.type === RN_TEXT);
    expect(row2Texts).toHaveLength(2);
    expect(row2Texts[0]!.props?.ellipsizeMode).toBe("head");
    expect(flattenStyle(row2Texts[0]!.props?.style)).toMatchObject({ flex: 1, minWidth: 0 });
    expect(row2Texts[1]!.props?.children).toBe("Paseo");
    expect(flattenStyle(row2Texts[1]!.props?.style)).toMatchObject({ flexShrink: 0 });

    // Row 3: filesystem (no source label)
    const row3Texts = collectElements(options[2], (el) => el.type === RN_TEXT);
    expect(row3Texts).toHaveLength(1);
    expect(row3Texts[0]!.props?.ellipsizeMode).toBe("head");
    expect(flattenStyle(row3Texts[0]!.props?.style)).toMatchObject({ flex: 1, minWidth: 0 });
  });

  it("hides suggestions when editable is false even while focused", async () => {
    const { FolderField, useStyles } = await loadModules();
    const styles = useStyles(THEME, true);
    mockQueryData = {
      folders: [{ path: "/Users/dev/repo", source: "backend" }],
    };

    const render = (editable: boolean) => {
      beginRender();
      return FolderField({
        value: "/Users/dev/",
        onChangeText: vi.fn(),
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        editable,
        styles,
      });
    };

    let tree = render(true);
    const input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    (input.props!.onFocus as () => void)();
    tree = render(true);
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toHaveLength(1);

    tree = render(false);
    expect(lastQueryOptions?.enabled).toBe(false);
    expect(collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW)).toEqual([]);
  });
});

describe("FolderField nested scroll and keyboard inside Modal.Content (Issue #109)", () => {
  type InputRef = { focus: ReturnType<typeof vi.fn>; isFocused: ReturnType<typeof vi.fn> };

  async function setup() {
    // useStyles only uses useMemo, which this file mocks as a plain call; renamed so rules-of-hooks allows it in a helper.
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, true);
    mockQueryData = {
      folders: [
        { path: "/Users/dev/repo/paseo-mux", source: "backend" },
        { path: "/Users/dev/repo/other", source: "paseo" },
      ],
    };
    const onChangeText = vi.fn();
    const render = () => {
      beginRender();
      return FolderField({ value: "/Users/dev/", onChangeText, accessibilityLabel: "Folder", placeholderTextColor: THEME.colors.foregroundMuted, styles });
    };
    const input = collectElements(render(), (el) => el.type === SDK_TEXT_INPUT)[0]!;
    const inputRef: InputRef = { focus: vi.fn(), isFocused: vi.fn(() => true) };
    (input.props!.ref as { current: unknown }).current = inputRef;
    (input.props!.onFocus as () => void)();
    return { render, onChangeText, input, inputRef };
  }

  const listOf = (tree: unknown) => collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW);
  const rowsOf = (tree: unknown) => collectElements(tree, (el) => el.type === RN_PRESSABLE);

  it.each(["android", "ios"] as const)("on %s, dragging the bounded nested list dismisses the keyboard", async (os) => {
    mockPlatformOS = os;
    const { render } = await setup();
    const list = listOf(render())[0]!;
    expect(list.props).toMatchObject({
      keyboardShouldPersistTaps: "handled",
      keyboardDismissMode: "on-drag",
      nestedScrollEnabled: true,
    });
    expect(typeof list.props!.onScrollBeginDrag).toBe("function");
    expect((list.props!.style as Record<string, unknown>).maxHeight).toBe(220);
  });

  it("on web, keeps keyboardDismissMode off so a wheel scroll doesn't blur the input, and keeps the synchronous refocus", async () => {
    mockPlatformOS = "web";
    const { render, onChangeText, input, inputRef } = await setup();
    let tree = render();
    const list = listOf(tree)[0]!;
    expect(list.props).toMatchObject({ keyboardShouldPersistTaps: "handled", keyboardDismissMode: "none", nestedScrollEnabled: true });
    expect(list.props!.onScrollBeginDrag).toBeUndefined();

    // mousedown on a row blurs the input; the pick restores focus synchronously, and the list stays.
    inputRef.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();
    (rowsOf(tree)[0]!.props!.onPress as () => void)();
    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/paseo-mux/");
    expect(inputRef.focus).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
  });

  it("keeps the list open after a drag dismissed the keyboard (Android order: drag, then the cancelled press and blur)", async () => {
    const { render, input, inputRef } = await setup();
    let tree = render();
    const row = rowsOf(tree)[0]!;
    const list = listOf(tree)[0]!;

    // A finger lands on a row, then drags: the ScrollView dismisses the keyboard, cancels the press and blurs the input.
    (row.props!.onPressIn as () => void)();
    (list.props!.onScrollBeginDrag as () => void)();
    inputRef.isFocused.mockReturnValue(false);
    (row.props!.onPressOut as () => void)();
    (input.props!.onBlur as () => void)();
    vi.advanceTimersByTime(500);
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
  });

  it("keeps the list open when the blur lands before the drag event (iOS order), within the hide delay", async () => {
    const { render, input, inputRef } = await setup();
    let tree = render();
    inputRef.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();
    vi.advanceTimersByTime(50);
    (listOf(tree)[0]!.props!.onScrollBeginDrag as () => void)();
    vi.advanceTimersByTime(500);
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
  });

  it("a pick while browsing with the keyboard down fills the field without bringing the keyboard back", async () => {
    const { render, onChangeText, input, inputRef } = await setup();
    let tree = render();
    (listOf(tree)[0]!.props!.onScrollBeginDrag as () => void)();
    inputRef.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();

    const row = rowsOf(tree)[1]!;
    (row.props!.onPressIn as () => void)();
    (row.props!.onPressOut as () => void)();
    (row.props!.onPress as () => void)();
    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/other/");
    expect(inputRef.focus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    tree = render();
    expect(listOf(tree)).toHaveLength(1);

    // Tapping the input again ends browsing: typing resumes, and a later blur hides the list as before.
    inputRef.isFocused.mockReturnValue(true);
    (input.props!.onFocus as () => void)();
    inputRef.isFocused.mockReturnValue(false);
    (input.props!.onBlur as () => void)();
    vi.advanceTimersByTime(200);
    tree = render();
    expect(listOf(tree)).toEqual([]);
  });

  it("a pick while typing keeps the keyboard up so a subpath can be typed next", async () => {
    const { render, onChangeText, inputRef } = await setup();
    const row = rowsOf(render())[0]!;
    (row.props!.onPressIn as () => void)();
    (row.props!.onPressOut as () => void)();
    (row.props!.onPress as () => void)();
    expect(onChangeText).toHaveBeenCalledWith("/Users/dev/repo/paseo-mux/");
    // Still focused (keyboardShouldPersistTaps="handled"): nothing blurs or refocuses it, and the list stays.
    expect(inputRef.focus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(listOf(render())).toHaveLength(1);
  });

  it("toggles inputFocused ring on TextInput focus/blur immediately and applies optionHovered/optionFocused on suggestion Pressables", async () => {
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, false);
    expect(styles.inputFocused).toBeDefined();
    expect(styles.optionHovered).toBeDefined();
    expect(styles.optionFocused).toBeDefined();
    mockQueryData = { folders: [{ path: "/Users/dev/repo/paseo-mux", source: "backend" }] };

    const render = (editable = true) => {
      beginRender();
      return FolderField({
        value: "/Users/dev/",
        onChangeText: vi.fn(),
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        editable,
        styles,
      });
    };

    // Initially unfocused: TextInput uses base styles.input only.
    let tree = render();
    let input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    expect(input.props?.style).toBe(styles.input);

    // Focus TextInput: applies inputFocused ring alongside styles.input.
    (input.props!.onFocus as () => void)();
    tree = render();
    input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    expect(input.props?.style).toEqual([styles.input, styles.inputFocused]);

    // Editable=false suppresses focus ring even while focused state is set.
    const disabledTree = render(false);
    const disabledInput = collectElements(disabledTree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    expect(disabledInput.props?.style).toBe(styles.input);

    // Suggestion row Pressable applies hover and focus styles cleanly while preserving pressed opacity.
    const row = rowsOf(tree)[0]!;
    const rowStyleFn = row.props!.style as (state: { pressed: boolean; hovered?: boolean; focused?: boolean }) => unknown[];
    expect(flattenStyle(rowStyleFn({ pressed: false, hovered: false, focused: false }))).toEqual(flattenStyle(styles.option));
    expect(flattenStyle(rowStyleFn({ pressed: false, hovered: true, focused: false }))).toMatchObject(styles.optionHovered!);
    expect(flattenStyle(rowStyleFn({ pressed: false, hovered: false, focused: true }))).toMatchObject(styles.optionFocused!);
    expect(flattenStyle(rowStyleFn({ pressed: true, hovered: true, focused: false }))).toMatchObject({ opacity: 0.75 });

    // Blur TextInput: inputFocused ring clears immediately even before the 200ms suggestion-list hide timer fires.
    (input.props!.onBlur as () => void)();
    tree = render();
    input = collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;
    expect(input.props?.style).toBe(styles.input);
    expect(listOf(tree)).toHaveLength(1);
  });
});

describe("FolderField keyboard navigation, loading, and empty states (Issue #214)", () => {
  type KeyEvent = {
    nativeEvent: { key: string };
    preventDefault: ReturnType<typeof vi.fn>;
    stopPropagation: ReturnType<typeof vi.fn>;
  };

  function keyEvent(key: string): KeyEvent {
    return {
      nativeEvent: { key },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
  }

  function textContent(node: unknown): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textContent).join("");
    if (node && typeof node === "object" && "props" in node) {
      return textContent((node as ElementNode).props?.children);
    }
    return "";
  }

  const listOf = (tree: unknown) => collectElements(tree, (el) => el.type === SDK_SCROLL_VIEW);
  const rowsOf = (tree: unknown) => collectElements(tree, (el) => el.type === RN_PRESSABLE);
  const inputOf = (tree: unknown) => collectElements(tree, (el) => el.type === SDK_TEXT_INPUT)[0]!;

  it("navigates suggestions with ArrowDown/ArrowUp (wrapping cleanly), highlights active row, and exposes accessibilityState.selected", async () => {
    mockPlatformOS = "web";
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, false);
    mockQueryData = {
      folders: [
        { path: "/repo/alpha", source: "backend" },
        { path: "/repo/beta", source: "paseo" },
        { path: "/repo/gamma", source: "filesystem" },
      ],
    };

    const render = (overrideStyles: FolderFieldStyles = styles) => {
      beginRender();
      return FolderField({
        value: "/repo/",
        onChangeText: vi.fn(),
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        styles: overrideStyles,
      });
    };

    let tree = render();
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();

    // Initially no row is selected.
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
      { selected: false },
    ]);

    // ArrowDown: -1 -> 0 -> 1 -> 2 -> 0 (wrap).
    for (const expectedIdx of [0, 1, 2, 0]) {
      const ev = keyEvent("ArrowDown");
      (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(ev);
      expect(ev.preventDefault).toHaveBeenCalledOnce();
      tree = render();
      const rows = rowsOf(tree);
      expect(rows.map((row) => row.props?.accessibilityState)).toEqual(
        [0, 1, 2].map((i) => ({ selected: i === expectedIdx })),
      );
      const activeRowStyle = rows[expectedIdx]!.props!.style as (s: { pressed: boolean }) => unknown[];
      expect(flattenStyle(activeRowStyle({ pressed: false }))).toMatchObject(styles.optionFocused!);
    }

    // Fallback to optionHovered when styles.optionFocused is omitted.
    const fallbackStyles: FolderFieldStyles = { ...styles, optionFocused: undefined };
    const fallbackTree = render(fallbackStyles);
    const activeFallbackRowStyle = rowsOf(fallbackTree)[0]!.props!.style as (s: { pressed: boolean }) => unknown[];
    expect(flattenStyle(activeFallbackRowStyle({ pressed: false }))).toMatchObject(styles.optionHovered!);

    // ArrowUp: 0 -> 2 (wrap) -> 1 -> 0.
    for (const expectedIdx of [2, 1, 0]) {
      const ev = keyEvent("ArrowUp");
      (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(ev);
      expect(ev.preventDefault).toHaveBeenCalledOnce();
      tree = render();
      expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual(
        [0, 1, 2].map((i) => ({ selected: i === expectedIdx })),
      );
    }

    // Starting fresh at -1, ArrowUp selects the last item (index 2).
    resetHooks();
    tree = render();
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();
    const upEv = keyEvent("ArrowUp");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(upEv);
    expect(upEv.preventDefault).toHaveBeenCalledOnce();
    tree = render();
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
      { selected: true },
    ]);
  });

  it("picks highlighted suggestion on Enter without double-firing onSubmitEditing, and lets Enter submit when nothing is highlighted", async () => {
    mockPlatformOS = "web";
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, false);
    mockQueryData = {
      folders: [
        { path: "/repo/alpha", source: "backend" },
        { path: "/repo/beta", source: "paseo" },
      ],
    };
    const onChangeText = vi.fn();
    const onSubmitEditing = vi.fn();
    let value = "/repo/";
    const render = () => {
      beginRender();
      return FolderField({
        value,
        onChangeText: (next) => {
          value = next;
          onChangeText(next);
        },
        onSubmitEditing,
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        styles,
      });
    };

    let tree = render();
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();

    // Enter with activeIndex === -1 lets onSubmitEditing submit the parent form.
    const submitEnter = keyEvent("Enter");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(submitEnter);
    (inputOf(tree).props!.onSubmitEditing as () => void)();
    expect(submitEnter.preventDefault).not.toHaveBeenCalled();
    expect(onChangeText).not.toHaveBeenCalled();
    expect(onSubmitEditing).toHaveBeenCalledTimes(1);

    // Highlight second item via ArrowDown twice, then press Enter -> picks it and blocks synchronous RNW onSubmitEditing.
    onSubmitEditing.mockClear();
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("ArrowDown"));
    tree = render();
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("ArrowDown"));
    tree = render();

    const pickEnter = keyEvent("Enter");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(pickEnter);
    // Simulate React Native Web firing onSubmitEditing synchronously right after onKeyPress for the same Enter key.
    (inputOf(tree).props!.onSubmitEditing as () => void)();
    expect(pickEnter.preventDefault).toHaveBeenCalledOnce();
    expect(onChangeText).toHaveBeenCalledWith("/repo/beta/");
    expect(onSubmitEditing).not.toHaveBeenCalled();

    // Active index resets to -1 after pick, and a later Enter submits normally.
    tree = render();
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
    ]);
    await Promise.resolve();
    (inputOf(tree).props!.onSubmitEditing as () => void)();
    expect(onSubmitEditing).toHaveBeenCalledTimes(1);
  });

  it("dismisses suggestions on Escape without clearing value, reopens on ArrowDown/typing/focus, and resets activeIndex when folders change or focus closes", async () => {
    mockPlatformOS = "web";
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, false);
    mockQueryData = {
      folders: [
        { path: "/repo/one", source: "backend" },
        { path: "/repo/two", source: "paseo" },
      ],
    };
    const onChangeText = vi.fn();
    let value = "/repo/";
    const render = () => {
      beginRender();
      return FolderField({
        value,
        onChangeText: (next) => {
          value = next;
          onChangeText(next);
        },
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        styles,
      });
    };

    let tree = render();
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("ArrowDown"));
    tree = render();
    expect(rowsOf(tree)[0]!.props?.accessibilityState).toEqual({ selected: true });

    // Escape hides the list, prevents propagation (so parent Modal stays open), and leaves input value untouched.
    const esc1 = keyEvent("Escape");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(esc1);
    expect(esc1.preventDefault).toHaveBeenCalledOnce();
    expect(esc1.stopPropagation).toHaveBeenCalledOnce();
    expect(onChangeText).not.toHaveBeenCalled();
    tree = render();
    expect(listOf(tree)).toEqual([]);

    // Pressing Escape again while already dismissed does NOT stop propagation (lets parent Modal close).
    const esc2 = keyEvent("Escape");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(esc2);
    expect(esc2.preventDefault).not.toHaveBeenCalled();
    expect(esc2.stopPropagation).not.toHaveBeenCalled();

    // ArrowDown while dismissed reopens the list and selects row 0.
    const reopenDown = keyEvent("ArrowDown");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(reopenDown);
    expect(reopenDown.preventDefault).toHaveBeenCalledOnce();
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
    expect(rowsOf(tree)[0]!.props?.accessibilityState).toEqual({ selected: true });

    // Escape again, then typing reopens the list with activeIndex reset to -1.
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("Escape"));
    tree = render();
    expect(listOf(tree)).toEqual([]);
    (inputOf(tree).props!.onChangeText as (v: string) => void)("/repo/t");
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
    ]);

    // Changing folders resets activeIndex to -1 immediately.
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("ArrowDown"));
    tree = render();
    expect(rowsOf(tree)[0]!.props?.accessibilityState).toEqual({ selected: true });
    mockQueryData = {
      folders: [
        { path: "/repo/three", source: "backend" },
        { path: "/repo/four", source: "paseo" },
      ],
    };
    tree = render();
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
    ]);

    // Closing focus resets activeIndex to -1 so refocusing starts fresh.
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(keyEvent("ArrowDown"));
    tree = render();
    expect(rowsOf(tree)[0]!.props?.accessibilityState).toEqual({ selected: true });
    (inputOf(tree).props!.onBlur as () => void)();
    vi.advanceTimersByTime(200);
    tree = render();
    expect(listOf(tree)).toEqual([]);
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();
    expect(rowsOf(tree).map((row) => row.props?.accessibilityState)).toEqual([
      { selected: false },
      { selected: false },
    ]);
  });

  it("shows Loading folders… while loading with no suggestions, and No matching folders / No recent folders when settled empty", async () => {
    mockPlatformOS = "web";
    const { FolderField, useStyles: makeStyles } = await loadModules();
    const styles = makeStyles(THEME, false);

    let value = "";
    let editable = true;
    const render = () => {
      beginRender();
      return FolderField({
        value,
        onChangeText: (next) => { value = next; },
        accessibilityLabel: "Folder",
        placeholderTextColor: THEME.colors.foregroundMuted,
        editable,
        styles,
      });
    };

    // Unfocused: neither loading nor empty state shows.
    mockQueryData = undefined;
    mockQueryState = { isPending: true, isFetching: true };
    let tree = render();
    expect(textContent(tree)).not.toContain("Loading folders…");

    // Focused + pending with no suggestions -> shows "Loading folders…".
    (inputOf(tree).props!.onFocus as () => void)();
    tree = render();
    expect(textContent(tree)).toContain("Loading folders…");
    expect(listOf(tree)).toEqual([]);

    // Non-editable suppresses the loading status row.
    editable = false;
    tree = render();
    expect(textContent(tree)).not.toContain("Loading folders…");
    editable = true;

    // While refetching with existing suggestions (placeholderData), keep showing the list instead of flashing loading.
    mockQueryData = { folders: [{ path: "/repo/a", source: "backend" }] };
    mockQueryState = { isPending: false, isFetching: true };
    tree = render();
    expect(listOf(tree)).toHaveLength(1);
    expect(textContent(tree)).not.toContain("Loading folders…");

    // Settled empty with empty value -> "No recent folders".
    mockQueryData = { folders: [] };
    mockQueryState = { isPending: false, isFetching: false };
    value = "   ";
    tree = render();
    expect(textContent(tree)).toContain("No recent folders");
    expect(textContent(tree)).not.toContain("No matching folders");

    // Settled empty with non-empty filter -> "No matching folders".
    value = "/does-not-exist";
    tree = render();
    expect(textContent(tree)).toContain("No matching folders");
    expect(textContent(tree)).not.toContain("No recent folders");

    // Escape dismisses the empty-state dropdown too; typing restores it.
    const esc = keyEvent("Escape");
    (inputOf(tree).props!.onKeyPress as (e: KeyEvent) => void)(esc);
    expect(esc.preventDefault).toHaveBeenCalledOnce();
    tree = render();
    expect(textContent(tree)).not.toContain("No matching folders");
    (inputOf(tree).props!.onChangeText as (v: string) => void)("/does-not-exist/2");
    tree = render();
    expect(textContent(tree)).toContain("No matching folders");

    // Settled error (data === undefined, not pending/fetching) does NOT falsely show an empty message.
    mockQueryData = undefined;
    mockQueryState = { isPending: false, isFetching: false };
    tree = render();
    expect(textContent(tree)).not.toContain("No matching folders");
    expect(textContent(tree)).not.toContain("No recent folders");
    expect(textContent(tree)).not.toContain("Loading folders…");
  });
});
