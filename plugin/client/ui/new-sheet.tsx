import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { availableLaunchBackends, muxPaneCreateRpc, muxWorkspaceCreateRpc, type BackendsHealth, type LaunchBackendWire } from "../../shared/rpc.js";
import { createMuxTerminal, launchMuxAgent, openNewPane, type NewAgentResult } from "../actions.js";
import { cancelPendingTerminalFocus, openWorkspaceTerminal } from "../terminal-focus.js";
import { FolderField } from "../folder-field.js";
import { agentBlockedReason, backendLabel, backendOf, errorMessage, shortPath, TERMINAL_LAUNCH_ID, validateFolder, workspaceText, type LaunchAgentOption } from "../helpers.js";
import type { FlatAgent } from "../view.js";
import { useResolveHome } from "./hooks.js";
import { Button, Chip, ErrorText, SheetSection } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

/** A workspace the sheet can open something in; `remoteMachines` is non-empty when its panes run on another machine. */
type Workspace = FlatAgent["workspace"] & { remoteMachines: readonly string[] };
/** Where the new pane goes: a new tab in an existing backend workspace, or a new workspace in a folder. */
type Where = { kind: "workspace"; id: string } | { kind: "folder" };

/** Stable TanStack Query mutation key so closing and reopening the sheet still reflects an in-flight create. */
export const NEW_SHEET_CREATE_MUTATION_KEY = ["mux", "new-sheet", "create"] as const;

/**
 * One sheet for everything "new": pick what to run (an agent, or a plain terminal) and where (an existing workspace, or a
 * folder, which gets a new workspace). An agent starts in a new pane and its chat opens; a terminal opens as a Paseo
 * terminal. Opened from the header (no workspace picked) or a workspace's "+" (that workspace picked).
 */
export function NewSheet({ open, initialWorkspaceId, workspaces, launchAgents, backends, defaultLaunchBackend, onClose, theme, styles, navigation, onChanged }: {
  open: boolean;
  initialWorkspaceId: string | null;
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
      <Modal.Content>
        {open ? (
          <NewSheetBody
            initialWorkspaceId={initialWorkspaceId}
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

function NewSheetBody({ initialWorkspaceId, workspaces, launchAgents, backends, defaultLaunchBackend, onClose, theme, styles, navigation, onChanged }: {
  initialWorkspaceId: string | null;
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
  const initial = workspaces.find((workspace) => workspace.id === initialWorkspaceId) ?? null;
  // "+" on a remote workspace can only open a terminal there, so start on Terminal rather than on a blocked agent.
  const [what, setWhat] = useState<string>(() => (initial?.remoteMachines.length ? TERMINAL_LAUNCH_ID : launchAgents[0]?.provider ?? TERMINAL_LAUNCH_ID));
  const [where, setWhere] = useState<Where>(() => (initial ? { kind: "workspace", id: initial.id } : { kind: "folder" }));
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [nameFocused, setNameFocused] = useState(false);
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
      ...launchBackends.map((backend) => ({ value: backend, label: backendLabel(backend) })),
    ];
    if (unavailableDefault) {
      choices.push({ value: unavailableDefault, label: `${backendLabel(unavailableDefault)} (unavailable)` });
    }
    if (unavailableWorkspace) {
      choices.push({ value: unavailableWorkspace, label: `${backendLabel(unavailableWorkspace)} (unavailable)` });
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
  // An agent needs a local folder to start in: a remote workspace, or one reported without a folder, only takes a terminal.
  const blockedReason = agent ? agentBlockedReason(workspace) : null;
  const agentBlocked = blockedReason !== null;
  const resolveHome = useResolveHome();
  const place = workspace
    ? (usesSelectedWorkspace ? workspaceText(workspace) : shortPath(workspace.cwd!.trim()))
    : folder.trim()
      ? shortPath(folder.trim())
      : null;
  const completionMessage = agent
    ? (place ? `Started ${agent.label} in ${place}` : `Started ${agent.label}`)
    : (place ? `Opened terminal in ${place}` : "Opened terminal");

  const mutation = useMutation({
    mutationKey: NEW_SHEET_CREATE_MUTATION_KEY,
    mutationFn: async (): Promise<NewAgentResult> => {
      const title = name.trim() || undefined;
      if (workspace && usesSelectedWorkspace) {
        if (agent) {
          return launchMuxAgent(paseo, workspace.cwd!, agent.provider, {
            title: title ?? workspaceText(workspace),
            workspaceId: workspace.id,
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

  const start = useCallback(() => {
    if (starting || !navigation || agentBlocked) return;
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
  }, [starting, navigation, agentBlocked, where.kind, folder, completionMessage, mutate]);

  const pickFolder = useCallback((next: string) => {
    setFolder(next);
    if (localError) setLocalError(null);
  }, [localError]);

  const verb = agent ? `Start ${agent.label}` : "Open terminal";
  const startLabel = starting ? (agent ? `Starting ${agent.label}…` : "Opening…") : place ? `${verb} in ${place}` : verb;
  const sortedWorkspaces = useMemo(() => [...workspaces].sort((a, b) => a.number - b.number), [workspaces]);

  return (
    <>
      <SheetSection label="Run" styles={styles}>
        <View style={styles.wrap}>
          {launchAgents.map((option) => (
            <Chip key={option.provider} label={option.label} selected={what === option.provider} disabled={starting} onPress={() => setWhat(option.provider)} styles={styles} theme={theme} />
          ))}
          <Chip label="Terminal" selected={!agent} disabled={starting} onPress={() => setWhat(TERMINAL_LAUNCH_ID)} styles={styles} theme={theme} />
        </View>
        {!agent ? <Text style={styles.small}>An empty pane, opened here as a terminal. Start anything you like in it.</Text> : null}
      </SheetSection>

      <SheetSection label="In" styles={styles}>
        <View style={styles.wrap}>
          {sortedWorkspaces.map((candidate) => {
            const candidateBackend = multiBackend ? backendOf({ backend: candidate.backend, workspaceId: candidate.id }) : null;
            const parts = [workspaceText(candidate)];
            if (candidateBackend) parts.push(backendLabel(candidateBackend));
            if (candidate.remoteMachines.length) parts.push(`on ${candidate.remoteMachines.join(", ")}`);
            return (
              <Chip
                key={candidate.id}
                label={parts.join(" · ")}
                selected={where.kind === "workspace" && where.id === candidate.id}
                disabled={starting}
                onPress={() => setWhere({ kind: "workspace", id: candidate.id })}
                styles={styles}
                theme={theme}
              />
            );
          })}
          <Chip label="New folder…" selected={where.kind === "folder"} disabled={starting} onPress={() => setWhere({ kind: "folder" })} styles={styles} theme={theme} />
        </View>
        {workspace?.cwd ? (
          <Text style={styles.small} numberOfLines={1}>{workspace.remoteMachines.length ? `${workspace.remoteMachines.join(", ")}: ${workspace.cwd}` : workspace.cwd}</Text>
        ) : null}
        {blockedReason ? <Text style={styles.warning}>{blockedReason}</Text> : null}
        {where.kind === "folder" ? (
          <View style={styles.stack}>
            <FolderField
              accessibilityLabel="Folder"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={folder}
              onChangeText={pickFolder}
              editable={!starting}
              onSubmitEditing={start}
              styles={styles}
            />
            <Text style={styles.small}>A new workspace opens in this folder. `~` is expanded on the daemon host.</Text>
          </View>
        ) : null}
      </SheetSection>

      {showBackendSelector ? (
        <SheetSection label="Backend" styles={styles}>
          <View style={styles.wrap}>
            {backendChoices.map((choice) => (
              <Chip
                key={choice.value}
                label={choice.label}
                selected={activeBackend === choice.value}
                disabled={starting}
                onPress={() => setChosenBackend(choice.value)}
                styles={styles}
                theme={theme}
              />
            ))}
          </View>
          {switchesBackend && workspace?.cwd ? (
            <Text style={styles.small}>
              {activeBackend === "auto"
                ? `Starts in ${shortPath(workspace.cwd)} with Auto backend priority instead of adding a tab to ${workspaceText(workspace)}.`
                : `Starts in ${shortPath(workspace.cwd)} on ${backendLabel(activeBackend)} instead of adding a tab to ${workspaceText(workspace)}.`}
            </Text>
          ) : null}
        </SheetSection>
      ) : null}

      <SheetSection label="Name (optional)" styles={styles}>
        <TextInput
          accessibilityLabel="Name"
          placeholder={agent ? "Chat title" : "Workspace or tab name"}
          placeholderTextColor={theme.colors.foregroundMuted}
          value={name}
          onChangeText={setName}
          onFocus={() => setNameFocused(true)}
          onBlur={() => setNameFocused(false)}
          editable={!starting}
          maxLength={80}
          style={[styles.input, nameFocused && styles.inputFocused]}
        />
      </SheetSection>

      <View style={styles.actions}>
        <Button kind="primary" label={startLabel} disabled={starting || !navigation || agentBlocked} onPress={start} styles={styles} />
      </View>
      <ErrorText error={localError ?? (error ? errorMessage(error) : null)} styles={styles} />
    </>
  );
}
