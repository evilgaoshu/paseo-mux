import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { muxFoldersSuggestRpc, muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../../shared/rpc.js";
import { createMuxTerminal, launchMuxAgent, openNewPane, type NewAgentResult } from "../actions.js";
import { FolderField } from "../folder-field.js";
import { errorMessage, shortPath, TERMINAL_LAUNCH_ID, validateFolder, workspaceText, type LaunchAgentOption } from "../helpers.js";
import type { FlatAgent } from "../view.js";
import { Button, Chip, ErrorText, SheetSection } from "./primitives.js";
import type { Navigation, Styles, Theme } from "./styles.js";

type Workspace = FlatAgent["workspace"];
/** Where the new pane goes: a new tab in an existing backend workspace, or a new workspace in a folder. */
type Where = { kind: "workspace"; id: string } | { kind: "folder" };

/**
 * One sheet for everything "new": pick what to run (an agent, or a plain terminal) and where (an existing workspace, or a
 * folder, which gets a new workspace). An agent starts in a new pane and its chat opens; a terminal opens as a Paseo
 * terminal. Opened from the header (no workspace picked) or a workspace's "+" (that workspace picked).
 */
export function NewSheet({ open, initialWorkspaceId, workspaces, launchAgents, onClose, theme, styles, navigation, onChanged }: {
  open: boolean;
  initialWorkspaceId: string | null;
  workspaces: readonly Workspace[];
  launchAgents: readonly LaunchAgentOption[];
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

function NewSheetBody({ initialWorkspaceId, workspaces, launchAgents, onClose, theme, styles, navigation, onChanged }: {
  initialWorkspaceId: string | null;
  workspaces: readonly Workspace[];
  launchAgents: readonly LaunchAgentOption[];
  onClose(): void;
  theme: Theme;
  styles: Styles;
  navigation: Navigation;
  onChanged(): void;
}) {
  const paseo = usePaseo();
  const toast = useToast();
  const suggest = useRpc(muxFoldersSuggestRpc);
  const createWorkspace = useRpc(muxWorkspaceCreateRpc);
  const createPane = useRpc(muxPaneCreateRpc);
  const [what, setWhat] = useState<string>(() => launchAgents[0]?.provider ?? TERMINAL_LAUNCH_ID);
  const [where, setWhere] = useState<Where>(() => {
    const initial = workspaces.find((workspace) => workspace.id === initialWorkspaceId) ?? null;
    return initial ? { kind: "workspace", id: initial.id } : { kind: "folder" };
  });
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const agent = launchAgents.find((option) => option.provider === what) ?? null;
  const workspace = where.kind === "workspace" ? workspaces.find((candidate) => candidate.id === where.id) ?? null : null;
  // An agent needs a folder to start in; a workspace the backend reports without one can only take a terminal.
  const agentBlocked = Boolean(agent && workspace && !workspace.cwd);
  const resolveHome = useCallback(async (path: string) => (await suggest({ query: path })).resolved, [suggest]);

  const mutation = useMutation({
    mutationFn: async (): Promise<NewAgentResult> => {
      const title = name.trim() || undefined;
      if (workspace) {
        if (agent) return launchMuxAgent(paseo, workspace.cwd!, agent.provider, { title: title ?? workspaceText(workspace) });
        return openNewPane(paseo, await createPane({ workspaceId: workspace.id }), workspace.cwd, title ?? workspaceText(workspace));
      }
      if (agent) return launchMuxAgent(paseo, folder, agent.provider, { resolve: resolveHome, ...(title ? { title } : {}) });
      return createMuxTerminal(paseo, folder, async (cwd) => {
        const created = await createWorkspace({ cwd, ...(title ? { label: title } : {}) });
        if (!created.paneId || !created.terminalId) throw new Error("This Paseo daemon runs an older Mux plugin; update it to open a terminal in a folder.");
        return { label: created.label, paneId: created.paneId, terminalId: created.terminalId, cwd: created.cwd, attach: created.attach ?? null };
      }, resolveHome);
    },
    onSuccess: (result) => {
      onChanged();
      onClose();
      if (result.agentId !== null) navigation?.openAgent({ agentId: result.agentId });
      else if (result.note === null) navigation?.openWorkspace({ workspaceId: result.workspaceId });
      else toast.show(result.note, { variant: "info" });
    },
    // A pane may exist even when opening it failed, so refresh the list either way.
    onError: () => onChanged(),
  });
  const { isPending, error, mutate } = mutation;

  const start = useCallback(() => {
    if (isPending || !navigation || agentBlocked) return;
    const invalid = where.kind === "folder" ? validateFolder(folder) : null;
    setLocalError(invalid);
    if (!invalid) mutate();
  }, [isPending, navigation, agentBlocked, where.kind, folder, mutate]);

  const pickFolder = useCallback((next: string) => {
    setFolder(next);
    if (localError) setLocalError(null);
  }, [localError]);

  const place = workspace ? workspaceText(workspace) : folder.trim() ? shortPath(folder.trim()) : null;
  const verb = agent ? `Start ${agent.label}` : "Open terminal";
  const startLabel = isPending ? (agent ? `Starting ${agent.label}…` : "Opening…") : place ? `${verb} in ${place}` : verb;
  const sortedWorkspaces = useMemo(() => [...workspaces].sort((a, b) => a.number - b.number), [workspaces]);

  return (
    <>
      <SheetSection label="Run" styles={styles}>
        <View style={styles.wrap}>
          {launchAgents.map((option) => (
            <Chip key={option.provider} label={option.label} selected={what === option.provider} disabled={isPending} onPress={() => setWhat(option.provider)} styles={styles} theme={theme} />
          ))}
          <Chip label="Terminal" selected={!agent} disabled={isPending} onPress={() => setWhat(TERMINAL_LAUNCH_ID)} styles={styles} theme={theme} />
        </View>
        {!agent ? <Text style={styles.small}>An empty pane, opened here as a terminal. Start anything you like in it.</Text> : null}
      </SheetSection>

      <SheetSection label="In" styles={styles}>
        <View style={styles.wrap}>
          {sortedWorkspaces.map((candidate) => (
            <Chip
              key={candidate.id}
              label={workspaceText(candidate)}
              selected={where.kind === "workspace" && where.id === candidate.id}
              disabled={isPending}
              onPress={() => setWhere({ kind: "workspace", id: candidate.id })}
              styles={styles}
              theme={theme}
            />
          ))}
          <Chip label="New folder…" selected={where.kind === "folder"} disabled={isPending} onPress={() => setWhere({ kind: "folder" })} styles={styles} theme={theme} />
        </View>
        {workspace?.cwd ? <Text style={styles.small} numberOfLines={1}>{workspace.cwd}</Text> : null}
        {agentBlocked ? <Text style={styles.warning}>This workspace has no folder, so an agent can't start in it. Pick a folder, or open a terminal.</Text> : null}
        {where.kind === "folder" ? (
          <View style={styles.stack}>
            <FolderField
              accessibilityLabel="Folder"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={folder}
              onChangeText={pickFolder}
              editable={!isPending}
              onSubmitEditing={start}
              styles={styles}
            />
            <Text style={styles.small}>A new workspace opens in this folder. `~` is expanded on the daemon host.</Text>
          </View>
        ) : null}
      </SheetSection>

      <SheetSection label="Name (optional)" styles={styles}>
        <TextInput
          accessibilityLabel="Name"
          placeholder={agent ? "Chat title" : "Workspace or tab name"}
          placeholderTextColor={theme.colors.foregroundMuted}
          value={name}
          onChangeText={setName}
          editable={!isPending}
          maxLength={80}
          style={styles.input}
        />
      </SheetSection>

      <View style={styles.actions}>
        <Button kind="primary" label={startLabel} disabled={isPending || !navigation || agentBlocked} onPress={start} styles={styles} />
      </View>
      <ErrorText error={localError ?? (error ? errorMessage(error) : null)} styles={styles} />
    </>
  );
}
