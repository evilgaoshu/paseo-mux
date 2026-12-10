import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { muxPaneCreateRpc, muxWorkspaceCreateRpc } from "../../shared/rpc.js";
import { createMuxTerminal, launchMuxAgent, openNewPane, type NewAgentResult } from "../actions.js";
import { FolderField } from "../folder-field.js";
import { agentBlockedReason, errorMessage, shortPath, TERMINAL_LAUNCH_ID, validateFolder, workspaceText, type LaunchAgentOption } from "../helpers.js";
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
  const createWorkspace = useRpc(muxWorkspaceCreateRpc);
  const createPane = useRpc(muxPaneCreateRpc);
  const initial = workspaces.find((workspace) => workspace.id === initialWorkspaceId) ?? null;
  // "+" on a remote workspace can only open a terminal there, so start on Terminal rather than on a blocked agent.
  const [what, setWhat] = useState<string>(() => (initial?.remoteMachines.length ? TERMINAL_LAUNCH_ID : launchAgents[0]?.provider ?? TERMINAL_LAUNCH_ID));
  const [where, setWhere] = useState<Where>(() => (initial ? { kind: "workspace", id: initial.id } : { kind: "folder" }));
  const [folder, setFolder] = useState("");
  const [name, setName] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const agent = launchAgents.find((option) => option.provider === what) ?? null;
  const workspace = where.kind === "workspace" ? workspaces.find((candidate) => candidate.id === where.id) ?? null : null;
  // An agent needs a local folder to start in: a remote workspace, or one reported without a folder, only takes a terminal.
  const blockedReason = agent ? agentBlockedReason(workspace) : null;
  const agentBlocked = blockedReason !== null;
  const resolveHome = useResolveHome();

  const mutation = useMutation({
    mutationKey: NEW_SHEET_CREATE_MUTATION_KEY,
    mutationFn: async (): Promise<NewAgentResult> => {
      const title = name.trim() || undefined;
      if (workspace) {
        if (agent) return launchMuxAgent(paseo, workspace.cwd!, agent.provider, { title: title ?? workspaceText(workspace) });
        return openNewPane(paseo, await createPane({ workspaceId: workspace.id }), workspace.cwd, title ?? workspaceText(workspace), resolveHome);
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
    if (!invalid) mutate();
  }, [starting, navigation, agentBlocked, where.kind, folder, mutate]);

  const pickFolder = useCallback((next: string) => {
    setFolder(next);
    if (localError) setLocalError(null);
  }, [localError]);

  const place = workspace ? workspaceText(workspace) : folder.trim() ? shortPath(folder.trim()) : null;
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
          {sortedWorkspaces.map((candidate) => (
            <Chip
              key={candidate.id}
              label={candidate.remoteMachines.length ? `${workspaceText(candidate)} · on ${candidate.remoteMachines.join(", ")}` : workspaceText(candidate)}
              selected={where.kind === "workspace" && where.id === candidate.id}
              disabled={starting}
              onPress={() => setWhere({ kind: "workspace", id: candidate.id })}
              styles={styles}
              theme={theme}
            />
          ))}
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

      <SheetSection label="Name (optional)" styles={styles}>
        <TextInput
          accessibilityLabel="Name"
          placeholder={agent ? "Chat title" : "Workspace or tab name"}
          placeholderTextColor={theme.colors.foregroundMuted}
          value={name}
          onChangeText={setName}
          editable={!starting}
          maxLength={80}
          style={styles.input}
        />
      </SheetSection>

      <View style={styles.actions}>
        <Button kind="primary" label={startLabel} disabled={starting || !navigation || agentBlocked} onPress={start} styles={styles} />
      </View>
      <ErrorText error={localError ?? (error ? errorMessage(error) : null)} styles={styles} />
    </>
  );
}
