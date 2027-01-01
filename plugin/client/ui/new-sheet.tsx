import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView as SheetScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { formatBackendChoiceLabel } from "../../shared/experimental.js";
import { availableLaunchBackends, backendSupportsTerminalAttach, muxChatReadyRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc, type BackendKind, type BackendsHealth, type LaunchBackendWire } from "../../shared/rpc.js";
import { createMuxTerminal, launchMuxAgent, openNewPane, type NewAgentResult } from "../actions.js";
import { cancelPendingTerminalFocus, openWorkspaceTerminal } from "../terminal-focus.js";
import { FolderField } from "../folder-field.js";
import { errorMessage, TERMINAL_LAUNCH_ID, type LaunchAgentOption } from "../helpers.js";
import { backendLabel, backendOf } from "../helpers-backend.js";
import { compactHomePath, shortPath, validateFolder, workspaceText } from "../helpers-place.js";
import { agentBlockedReason } from "../helpers-row-actions.js";
import type { FlatAgent } from "../view.js";
import type { SectionNewTarget } from "../view-sections.js";
import { useResolveHome } from "./hooks.js";
import { NewSheetFooter, newSheetSummary } from "./new-sheet-footer.js";
import { ModelModeOption, useLaunchConfig } from "./new-sheet-launch-config.js";
import { BackendOption, NameRow } from "./new-sheet-options.js";
import { SessionOption, useResumeSession } from "./new-sheet-resume.js";
import { Reveal, RowCheck, sheetRowStyle, useReveal } from "./new-sheet-rows.js";
import { Button, Chip, SheetSection } from "./primitives.js";
import { SPACE, type Navigation, type Styles, type Theme, type WebPressableState } from "./styles.js";

/** A workspace the sheet can open something in; `remoteMachines` is non-empty when its panes run on another machine. */
type Workspace = FlatAgent["workspace"] & { remoteMachines: readonly string[] };
/** Where the new pane goes: a new tab in an existing backend workspace, a new workspace in a folder, or awaiting a group choice. */
type Where = { kind: "workspace"; id: string } | { kind: "folder" } | { kind: "choose" };

/** Show the workspace search input once the workspace list exceeds this count. */
export const NEW_SHEET_COLLAPSE_THRESHOLD = 4;

function matchesWorkspaceFilter(candidate: Workspace, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const backend = backendOf({ backend: candidate.backend, workspaceId: candidate.id });
  return [
    workspaceText(candidate),
    candidate.cwd ?? "",
    backend ? backendLabel(backend) : "",
    ...candidate.remoteMachines,
  ].some((field) => field.toLowerCase().includes(needle));
}

const BARE_CONTENT = { padding: 0, gap: 0 } as const;

/** Stable TanStack Query mutation key so closing and reopening the sheet still reflects an in-flight create. */
export const NEW_SHEET_CREATE_MUTATION_KEY = ["mux", "new-sheet", "create"] as const;

/**
 * One sheet for everything "new": pick what to run (an agent, or a plain terminal) and where (an existing workspace, or a
 * folder). An agent starts in a new pane and its chat opens; a terminal opens as a Paseo
 * terminal. Opened from the header (no workspace picked) or a workspace's "+" (that workspace picked).
 */
export function NewSheet({ open, initialWorkspaceId, initialTarget, workspaces, launchAgents, backends, defaultLaunchBackend, onClose, theme, styles, navigation, onChanged }: {
  open: boolean;
  initialWorkspaceId: string | null;
  initialTarget?: SectionNewTarget | null;
  workspaces: readonly Workspace[];
  launchAgents: readonly LaunchAgentOption[];
  backends?: BackendsHealth;
  defaultLaunchBackend?: LaunchBackendWire;
  onClose(): void;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
}) {
  const onOpenChange = useCallback((next: boolean) => { if (!next) onClose(); }, [onClose]);
  return (
    <Modal title="New" open={open} onOpenChange={onOpenChange}>
      {/* The body scrolls itself, so the footer under it stays on screen. */}
      <Modal.Content scrollable={false} contentContainerStyle={BARE_CONTENT}>
        {open ? (
          <NewSheetBody
            initialWorkspaceId={initialWorkspaceId}
            initialTarget={initialTarget}
            workspaces={workspaces}
            launchAgents={launchAgents}
            backends={backends}
            defaultLaunchBackend={defaultLaunchBackend}
            onClose={onClose}
            theme={theme}
            styles={styles}
            navigation={navigation}
            onChanged={onChanged}
          />
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function NewSheetBody({ initialWorkspaceId, initialTarget, workspaces, launchAgents, backends, defaultLaunchBackend, onClose, theme, styles, navigation, onChanged }: {
  initialWorkspaceId: string | null;
  initialTarget?: SectionNewTarget | null;
  workspaces: readonly Workspace[];
  launchAgents: readonly LaunchAgentOption[];
  backends?: BackendsHealth;
  defaultLaunchBackend?: LaunchBackendWire;
  onClose(): void;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
}) {
  const paseo = usePaseo();
  const toast = useToast();
  const createWorkspace = useRpc(muxWorkspaceCreateRpc);
  const createPane = useRpc(muxPaneCreateRpc);
  const chatReady = useRpc(muxChatReadyRpc);
  const resolvedInitialWorkspaceId =
    initialTarget?.kind === "workspace" ? initialTarget.workspaceId : initialWorkspaceId;
  const initial = workspaces.find((workspace) => workspace.id === resolvedInitialWorkspaceId) ?? null;
  const targetWorkspaceIds = useMemo(() => {
    if (!initialTarget || initialTarget.kind === "workspace") return [];
    const available = new Set(workspaces.map((ws) => ws.id));
    return initialTarget.workspaceIds.filter((id) => available.has(id));
  }, [initialTarget, workspaces]);
  const initialChooseMode = initialTarget?.kind === "choose" && targetWorkspaceIds.length > 0;
  const initialAllRemote = useMemo(() => {
    if (initial) return initial.remoteMachines.length > 0;
    if (!initialChooseMode) return false;
    const byId = new Map(workspaces.map((ws) => [ws.id, ws]));
    return targetWorkspaceIds.every((id) => (byId.get(id)?.remoteMachines.length ?? 0) > 0);
  }, [initial, initialChooseMode, targetWorkspaceIds, workspaces]);
  // "+" on a remote workspace (or remote-only merged group) can only open a terminal there, so start on Terminal rather than on a blocked agent.
  const [what, setWhat] = useState<string>(() => (initialAllRemote ? TERMINAL_LAUNCH_ID : launchAgents[0]?.provider ?? TERMINAL_LAUNCH_ID));
  const [where, setWhere] = useState<Where>(() => {
    if (initial) return { kind: "workspace", id: initial.id };
    if (initialChooseMode) return { kind: "choose" };
    return { kind: "folder" };
  });
  const [folder, setFolder] = useState(() => {
    if (initialTarget?.kind === "folder") return initialTarget.folder;
    if (initialTarget?.kind === "choose" && initialTarget.sharedFolder) return initialTarget.sharedFolder;
    return "";
  });
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const [workspaceFilterFocused, setWorkspaceFilterFocused] = useState(false);
  const [name, setName] = useState("");
  const [backendOpen, setBackendOpen] = useState(false);
  const [chosenBackend, setChosenBackend] = useState<LaunchBackendWire | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittedCompletionRef = useRef<string | null>(null);
  // The call-level success callback below closes over the props of the render that submitted; read the latest ones instead.
  const latestRef = useRef({ onClose, navigation, toast });
  latestRef.current = { onClose, navigation, toast };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const agent = launchAgents.find((option) => option.provider === what) ?? null;
  const workspace = where.kind === "workspace" ? workspaces.find((candidate) => candidate.id === where.id) ?? null : null;
  const workspaceBackend = workspace ? backendOf({ backend: workspace.backend, workspaceId: workspace.id }) : null;
  const launchBackends = useMemo(
    () => (backends?.mode === "auto" ? availableLaunchBackends(backends) : []),
    [backends],
  );
  const defaultBackend: LaunchBackendWire = defaultLaunchBackend ?? "auto";
  const unavailableDefault = defaultBackend !== "auto" && !launchBackends.includes(defaultBackend) ? defaultBackend : null;
  const unavailableWorkspace =
    workspaceBackend !== null && !launchBackends.includes(workspaceBackend) && workspaceBackend !== unavailableDefault
      ? workspaceBackend
      : null;
  const backendChoices = useMemo<readonly { value: LaunchBackendWire; label: string }[]>(() => {
    const choices: Array<{ value: LaunchBackendWire; label: string }> = [
      { value: "auto", label: "Auto" },
      ...launchBackends.map((backend) => ({ value: backend, label: formatBackendChoiceLabel(backend) })),
    ];
    if (unavailableDefault) {
      choices.push({ value: unavailableDefault, label: formatBackendChoiceLabel(unavailableDefault, { unavailable: true }) });
    }
    if (unavailableWorkspace) {
      choices.push({ value: unavailableWorkspace, label: formatBackendChoiceLabel(unavailableWorkspace, { unavailable: true }) });
    }
    return choices;
  }, [launchBackends, unavailableDefault, unavailableWorkspace]);
  // Show Backend selector for new folders and local workspaces with a folder (remote or folderless workspaces can only open a tab in place).
  const showBackendSelector =
    launchBackends.length >= 2 &&
    (where.kind === "folder" || Boolean(workspace && workspace.remoteMachines.length === 0 && workspace.cwd?.trim()));
  const implicitBackend: LaunchBackendWire = workspace ? (workspaceBackend ?? "auto") : defaultBackend;
  const activeBackend: LaunchBackendWire =
    chosenBackend !== null && backendChoices.some((choice) => choice.value === chosenBackend)
      ? chosenBackend
      : implicitBackend;
  const usesSelectedWorkspace = Boolean(
    workspace &&
      (!showBackendSelector ||
        (workspaceBackend !== null ? activeBackend === workspaceBackend : chosenBackend === null)),
  );
  const switchesBackend = Boolean(workspace && showBackendSelector && !usesSelectedWorkspace);
  const multiBackend = useMemo(() => {
    if (launchBackends.length >= 2) return true;
    const seen = new Set<string>();
    for (const candidate of workspaces) {
      const kind = backendOf({ backend: candidate.backend, workspaceId: candidate.id });
      if (kind) seen.add(kind);
    }
    return seen.size >= 2;
  }, [launchBackends.length, workspaces]);
  const multiHost = useMemo(() => workspaces.some((candidate) => candidate.remoteMachines.length > 0), [workspaces]);
  // An agent needs a local folder to start in: a remote workspace, or one reported without a folder, only takes a terminal.
  const blockedReason = agent ? agentBlockedReason(workspace) : null;
  const agentBlocked = blockedReason !== null;
  const catalogCwd = workspace && workspace.remoteMachines.length === 0 && workspace.cwd?.trim() ? workspace.cwd.trim() : undefined;
  const launchConfig = useLaunchConfig(paseo, agent && !agentBlocked ? agent.provider : null, catalogCwd);
  const resumeFolder = catalogCwd ?? (where.kind === "folder" && !validateFolder(folder) ? folder.trim() : null);
  const resume = useResumeSession(agent && !agentBlocked ? agent.provider : null, resumeFolder);
  const resumed = resume.pick ? { resume: { id: resume.pick.id, ready: chatReady } } : {};
  const { contentRef, scrollProps, reveal } = useReveal();
  // One option is open at a time.
  const toggleOption = (option: "session" | "config" | "backend") => {
    if (option === "session") resume.toggleOpen(); else resume.close();
    if (option === "config") launchConfig.toggleOpen(); else launchConfig.close();
    setBackendOpen(option === "backend" && !backendOpen);
  };
  const effectiveTargetBackend: BackendKind | null = (() => {
    if (workspace && usesSelectedWorkspace) return workspaceBackend;
    if (showBackendSelector && activeBackend !== "auto") return activeBackend;
    if (backends?.mode === "herdr-core" || backends?.mode === "rex" || backends?.mode === "tmux") {
      return backends.mode;
    }
    if (!showBackendSelector && defaultBackend !== "auto") return defaultBackend;
    // Auto priority prefers attachable backends (herdr-core -> tmux) before Rex; only resolves to Rex when it is the sole launch backend.
    if (launchBackends.length === 1) return launchBackends[0]!;
    return null;
  })();
  const canAttachTerminal = effectiveTargetBackend === null || backendSupportsTerminalAttach(effectiveTargetBackend);
  const terminalBlockedReason =
    !agent && !canAttachTerminal && effectiveTargetBackend !== null
      ? `${backendLabel(effectiveTargetBackend)} panes cannot attach interactively in Paseo. Choose an agent, or pick a herdr-core or tmux workspace.`
      : null;
  const terminalBlocked = terminalBlockedReason !== null;
  const submitBlockedReason = blockedReason ?? terminalBlockedReason;
  const resolveHome = useResolveHome();
  const place = workspace
    ? (usesSelectedWorkspace ? workspaceText(workspace) : shortPath(workspace.cwd!.trim()))
    : where.kind === "folder" && folder.trim()
      ? shortPath(folder.trim())
      : null;
  const completionMessage = agent
    ? `${resume.pick ? "Resumed" : "Started"} ${agent.label}${place ? ` in ${place}` : ""}`
    : canAttachTerminal
      ? (place ? `Opened terminal in ${place}` : "Opened terminal")
      : (place ? `Created pane in ${place}` : "Created Rex pane");

  const mutation = useMutation({
    mutationKey: NEW_SHEET_CREATE_MUTATION_KEY,
    mutationFn: async (): Promise<NewAgentResult> => {
      const title = name.trim() || undefined;
      if (workspace && usesSelectedWorkspace) {
        if (agent) {
          return launchMuxAgent(paseo, workspace.cwd!, agent.provider, {
            title: title ?? workspaceText(workspace),
            workspaceId: workspace.id,
            ...launchConfig.picks,
            ...resumed,
          });
        }
        return openNewPane(paseo, await createPane({ workspaceId: workspace.id }), workspace.cwd, title ?? workspaceText(workspace), resolveHome);
      }
      const targetCwd = workspace ? workspace.cwd! : folder;
      const targetBackend = showBackendSelector ? activeBackend : undefined;
      if (agent) {
        return launchMuxAgent(paseo, targetCwd, agent.provider, {
          resolve: resolveHome,
          ...(title ? { title } : {}),
          ...(targetBackend ? { backend: targetBackend } : {}),
          ...launchConfig.picks,
          ...resumed,
        });
      }
      return createMuxTerminal(paseo, targetCwd, async (cwd) => {
        const created = await createWorkspace({
          cwd,
          ...(title ? { label: title } : {}),
          ...(targetBackend ? { backend: targetBackend } : {}),
        });
        if (!created.paneId || !created.terminalId) throw new Error("This Paseo daemon runs an older Mux plugin; update it to open a terminal in a folder.");
        return { label: created.label, paneId: created.paneId, terminalId: created.terminalId, cwd: created.cwd, attach: created.attach ?? null };
      }, resolveHome);
    },
    // Instance-independent side effects only: refresh the list, and if this sheet instance already unmounted while
    // creating, surface a completion toast instead of closing or navigating whatever the user opened afterwards.
    onSuccess: (result) => {
      onChanged();
      if (!mountedRef.current) {
        if (result.note !== null) toast.show(result.note, { variant: "info" });
        else toast.show(submittedCompletionRef.current ?? (result.agentId !== null ? "Started agent" : "Opened terminal"), { variant: "success" });
      }
    },
    // A pane may exist even when opening it failed, so refresh the list either way.
    // Toast the error too so it still surfaces if the sheet was closed while creating.
    onError: (error) => {
      onChanged();
      toast.error(errorMessage(error));
    },
  });
  const { isPending, error, mutate } = mutation;
  const createInFlight = useIsMutating({ mutationKey: NEW_SHEET_CREATE_MUTATION_KEY }) > 0;
  const starting = isPending || createInFlight;

  // A picked workspace that has since gone leaves no row checked: starting would fall back to a folder typed earlier and no longer shown.
  const needsChoice = where.kind === "choose" || (where.kind === "workspace" && !workspace);

  const start = useCallback(() => {
    if (starting || !navigation || agentBlocked || terminalBlocked || needsChoice) return;
    const invalid = where.kind === "folder" ? validateFolder(folder) : null;
    setLocalError(invalid);
    if (invalid) return;
    submittedCompletionRef.current = completionMessage;
    mutate(undefined, {
      // UI-instance-bound actions stay in the call-level callback: TanStack Query skips it once the initiating
      // observer unmounts, and mountedRef guards against any custom harness invoking it after unmount.
      onSuccess: (result) => {
        if (!mountedRef.current) return;
        const { onClose: close, navigation: nav, toast: notify } = latestRef.current;
        close();
        if (result.agentId !== null) {
          cancelPendingTerminalFocus();
          nav?.openAgent({ agentId: result.agentId });
        } else if (result.note === null) {
          openWorkspaceTerminal(nav, result.workspaceId, result.terminalId);
        } else {
          notify.show(result.note, { variant: "info" });
        }
      },
    });
  }, [starting, navigation, agentBlocked, terminalBlocked, needsChoice, where.kind, folder, completionMessage, mutate]);

  const pickFolder = useCallback((next: string) => {
    setFolder(next);
    if (localError) setLocalError(null);
  }, [localError]);

  const verb = agent ? `${resume.pick ? "Resume" : "Start"} ${agent.label}` : canAttachTerminal ? "Open terminal" : "Create pane";
  const startLabel = starting
    ? (agent ? `Starting ${agent.label}…` : canAttachTerminal ? "Opening…" : "Creating…")
    : needsChoice
      ? "Choose a workspace"
      : verb;
  // The backend the summary may name: only what the daemon's settings and health make certain.
  const summaryBackend: LaunchBackendWire | null = (() => {
    if (!backends) return null;
    if (backends.mode !== "auto") return backends.mode;
    if (showBackendSelector) return activeBackend;
    if (defaultBackend !== "auto") return defaultBackend;
    return launchBackends.length === 1 ? launchBackends[0]! : null;
  })();
  const summary = newSheetSummary({
    needsChoice,
    tabIn: workspace && usesSelectedWorkspace ? workspace : null,
    folder: workspace ? compactHomePath(workspace.cwd?.trim() ?? "") ?? "" : folder,
    backend: workspace && usesSelectedWorkspace ? workspaceBackend : summaryBackend,
    terminal: !agent,
  });
  const backendNote = switchesBackend && workspace?.cwd
    ? activeBackend === "auto"
      ? `Starts in ${shortPath(workspace.cwd)} with Auto backend priority, not necessarily in ${workspaceText(workspace)}.`
      : `Starts in ${shortPath(workspace.cwd)} on ${backendLabel(activeBackend)} instead of adding a tab to ${workspaceText(workspace)}.`
    : null;
  const sessionOption = Boolean(agent && !agentBlocked && resume.target);
  const configOption = Boolean(agent && !agentBlocked && launchConfig.available);
  const targetIdSet = useMemo(() => new Set(targetWorkspaceIds), [targetWorkspaceIds]);
  const sortedWorkspaces = useMemo(() => {
    const ordered = [...workspaces].sort((a, b) => a.number - b.number);
    if (targetIdSet.size === 0) return ordered;
    return [
      ...ordered.filter((ws) => targetIdSet.has(ws.id)),
      ...ordered.filter((ws) => !targetIdSet.has(ws.id)),
    ];
  }, [workspaces, targetIdSet]);
  const showWorkspaceControls = sortedWorkspaces.length > NEW_SHEET_COLLAPSE_THRESHOLD;
  const isFilteringWorkspaces = showWorkspaceControls && workspaceFilter.trim().length > 0;
  const filteredWorkspaces = useMemo(
    () => (isFilteringWorkspaces ? sortedWorkspaces.filter((ws) => matchesWorkspaceFilter(ws, workspaceFilter)) : sortedWorkspaces),
    [isFilteringWorkspaces, sortedWorkspaces, workspaceFilter],
  );
  const visibleWorkspaces = filteredWorkspaces;
  const chooserGroupTitle = initialTarget?.kind === "choose" ? initialTarget.title : null;

  const folderSelected = where.kind === "folder";

  return (
    <>
      <SheetScrollView {...scrollProps} style={styles.newSheetBody} keyboardShouldPersistTaps="handled">
        <View ref={contentRef} collapsable={false} style={styles.newSheetBodyContent}>
          <SheetSection label="Run" styles={styles}>
            <View style={styles.wrap}>
              {launchAgents.map((option) => (
                <Chip key={option.provider} label={option.label} selected={what === option.provider} disabled={starting} onPress={() => setWhat(option.provider)} styles={styles} theme={theme} />
              ))}
              <Chip label="Terminal" selected={!agent} disabled={starting} onPress={() => setWhat(TERMINAL_LAUNCH_ID)} styles={styles} theme={theme} />
            </View>
            {!agent ? (
              <Text style={styles.small}>
                {canAttachTerminal
                  ? "An empty pane, opened here as a terminal. Start anything you like in it."
                  : workspace && usesSelectedWorkspace && workspace.remoteMachines.length > 0
                    ? `Creates a new terminal pane in Rex (Experimental) on ${workspace.remoteMachines.join(", ")}. Rex panes can't be attached as interactive terminals in Paseo — open it in the Rex app.`
                    : "Creates a new terminal pane in Rex (Experimental). Rex panes can't be attached as interactive terminals in Paseo — open it in the Rex app."}
              </Text>
            ) : null}
          </SheetSection>

          <SheetSection label="In" styles={styles}>
            {needsChoice && chooserGroupTitle ? (
              <Text style={styles.muted}>
                {`Choose a workspace in ${chooserGroupTitle}, or pick New folder…`}
              </Text>
            ) : null}
            <View style={styles.card}>
              {showWorkspaceControls ? (
                <View style={styles.newSheetCardPad}>
                  <TextInput
                    accessibilityLabel="Filter workspaces"
                    placeholder={`Filter ${sortedWorkspaces.length} workspaces…`}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    value={workspaceFilter}
                    onChangeText={setWorkspaceFilter}
                    onFocus={() => setWorkspaceFilterFocused(true)}
                    onBlur={() => setWorkspaceFilterFocused(false)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!starting}
                    style={[styles.input, workspaceFilterFocused && styles.inputFocused]}
                  />
                </View>
              ) : null}
              <View accessibilityRole="radiogroup" accessibilityLabel="In">
                {/* "New folder…" stays below the list, outside its scroll view: in sight however long the list is. */}
                <ScrollView style={styles.newSheetListCard} nestedScrollEnabled keyboardShouldPersistTaps="handled">
                  {visibleWorkspaces.map((candidate, index) => {
                    const selected = where.kind === "workspace" && where.id === candidate.id;
                    const candidateBackend = backendOf({ backend: candidate.backend, workspaceId: candidate.id });
                    const hostPart =
                      candidate.remoteMachines.length > 0
                        ? candidate.remoteMachines.join(", ")
                        : multiHost
                          ? "local"
                          : null;
                    const backendPart =
                      candidateBackend && (multiBackend || candidate.remoteMachines.length > 0 || multiHost)
                        ? backendLabel(candidateBackend)
                        : null;
                    const metaSuffix = [hostPart, backendPart].filter(Boolean).join(" · ");
                    const cwdText = candidate.cwd?.trim() ? (compactHomePath(candidate.cwd.trim()) ?? candidate.cwd.trim()) : null;
                    const displayTitle = workspaceText(candidate);
                    const spokenLabel = [displayTitle, metaSuffix, cwdText].filter(Boolean).join(", ");
                    return (
                      <Pressable
                        key={candidate.id}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: starting }}
                        aria-checked={selected}
                        accessibilityLabel={spokenLabel}
                        disabled={starting}
                        onPress={() => setWhere({ kind: "workspace", id: candidate.id })}
                        style={(state: WebPressableState) => [
                          ...sheetRowStyle(styles, starting, index === 0 && !showWorkspaceControls, selected)(state),
                          index === 0 && !showWorkspaceControls && styles.newSheetCardTop,
                        ]}
                      >
                        <View style={styles.grow}>
                          <Text style={styles.strong} numberOfLines={1}>{displayTitle}</Text>
                          {cwdText ? <Text style={styles.newSheetPath} numberOfLines={1}>{cwdText}</Text> : null}
                        </View>
                        {metaSuffix ? <Text style={styles.newSheetMeta} numberOfLines={1}>{metaSuffix}</Text> : null}
                        <RowCheck selected={selected} theme={theme} styles={styles} />
                      </Pressable>
                    );
                  })}
                  {isFilteringWorkspaces && filteredWorkspaces.length === 0 ? (
                    <Text style={[styles.newSheetNote, { paddingTop: SPACE.sm }]}>{`No workspaces match “${workspaceFilter.trim()}”.`}</Text>
                  ) : null}
                </ScrollView>
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ checked: folderSelected, disabled: starting }}
                  aria-checked={folderSelected}
                  accessibilityLabel="New folder…"
                  disabled={starting}
                  onPress={() => setWhere({ kind: "folder" })}
                  style={(state: WebPressableState) => {
                    const alone = !showWorkspaceControls && visibleWorkspaces.length === 0;
                    return [
                      ...sheetRowStyle(styles, starting, alone, folderSelected, styles.newSheetOptionRow)(state),
                      alone && styles.newSheetCardTop,
                      !folderSelected && styles.newSheetCardBottom,
                    ];
                  }}
                >
                  <Icon name="FolderPlus" size={15} color={theme.colors.foregroundMuted} />
                  <View style={styles.grow}>
                    <Text style={styles.strong} numberOfLines={1}>New folder…</Text>
                  </View>
                  <RowCheck selected={folderSelected} theme={theme} styles={styles} />
                </Pressable>
              </View>
              <Reveal reveal={reveal}>
                {folderSelected ? (
                  <View style={styles.newSheetCardPad}>
                    <FolderField
                      accessibilityLabel="Folder"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      value={folder}
                      onChangeText={pickFolder}
                      editable={!starting}
                      onSubmitEditing={start}
                      styles={styles}
                    />
                    <Text style={styles.small}>
                      {agent ? "The agent starts in a new pane in this folder. " : "A new workspace opens in this folder. "}
                      <Text style={styles.codeInline}>~</Text>
                      {" expands on the daemon host."}
                    </Text>
                  </View>
                ) : null}
              </Reveal>
            </View>
          </SheetSection>

          <SheetSection label="Options" styles={styles}>
            <View style={styles.card}>
              {sessionOption && agent ? (
                <SessionOption resume={resume} agentLabel={agent.label} starting={starting} first onToggle={() => toggleOption("session")} onClose={onClose} reveal={reveal} navigation={navigation} theme={theme} styles={styles} />
              ) : null}
              {configOption ? (
                <ModelModeOption config={launchConfig} starting={starting} first={!sessionOption} onToggle={() => toggleOption("config")} reveal={reveal} theme={theme} styles={styles} />
              ) : null}
              {showBackendSelector ? (
                <BackendOption
                  choices={backendChoices}
                  active={activeBackend}
                  changed={activeBackend !== implicitBackend}
                  note={backendNote}
                  expanded={backendOpen}
                  starting={starting}
                  first={!sessionOption && !configOption}
                  onToggle={() => toggleOption("backend")}
                  onChoose={setChosenBackend}
                  reveal={reveal}
                  theme={theme}
                  styles={styles}
                />
              ) : null}
              <NameRow value={name} onChangeText={setName} placeholder={agent ? "Optional chat title" : "Optional"} starting={starting} first={!sessionOption && !configOption && !showBackendSelector} theme={theme} styles={styles} />
            </View>
          </SheetSection>
        </View>
      </SheetScrollView>

      <NewSheetFooter summary={summary} warn={switchesBackend} blockedReason={submitBlockedReason} error={localError ?? (error ? errorMessage(error) : null)} styles={styles}>
        <Button kind="primary" label={startLabel} disabled={starting || !navigation || agentBlocked || terminalBlocked || needsChoice} onPress={start} styles={styles} />
      </NewSheetFooter>
    </>
  );
}
