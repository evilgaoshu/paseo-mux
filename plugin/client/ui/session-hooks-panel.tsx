import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { HookAgentStatus, HookInstallState, PlannedHookFile } from "../../shared/rpc.js";
import { errorMessage, type StatusTone } from "../helpers.js";
import { useSessionHooksAction, useSessionHooksStatus } from "./hooks.js";
import { Badge, Banner, Button } from "./primitives.js";
import { SPACE, type Styles, type Theme } from "./styles.js";

type ConfirmAction = "install" | "remove" | null;

export function hookStateBadge(state: HookInstallState): { label: string; tone: StatusTone } {
  switch (state) {
    case "installed":
      return { label: "Installed", tone: "success" };
    case "outdated":
      return { label: "Outdated", tone: "warning" };
    case "not_installed":
      return { label: "Not installed", tone: "muted" };
    case "unsupported":
      return { label: "Unsupported", tone: "danger" };
  }
}

function PlannedFilesList({
  intro,
  files,
  styles,
}: {
  intro: string;
  files: readonly PlannedHookFile[];
  styles: Styles;
}) {
  return (
    <View style={styles.stackTight}>
      <Text style={styles.bannerText} selectable>{intro}</Text>
      {files.map((file) => (
        <Text key={`${file.target}:${file.action}:${file.path}`} style={styles.mono} selectable>
          {`${file.action}: ${file.displayPath}`}
        </Text>
      ))}
    </View>
  );
}

function AgentHookRow({
  agent,
  divider,
  styles,
}: {
  agent: HookAgentStatus;
  divider: boolean;
  styles: Styles;
}) {
  const badge = hookStateBadge(agent.state);
  const showDetail = Boolean(agent.detail && agent.detail !== agent.unsupportedReason);
  const skippedSummary =
    agent.skippedEvents.length > 0
      ? `Skipped events: ${agent.skippedEvents.map((ev) => `${ev.eventKey} (>=${ev.minVersion})`).join(", ")}`
      : null;

  return (
    <View
      style={[
        { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm + 2, gap: SPACE.xs },
        divider && styles.paneRowDivider,
      ]}
    >
      <View style={[styles.wrap, { justifyContent: "space-between" }]}>
        <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
          <Text style={styles.strong} numberOfLines={1}>{agent.label}</Text>
          {agent.cliVersion ? <Text style={styles.muted} numberOfLines={1}>{agent.cliVersion}</Text> : null}
        </View>
        <Badge label={badge.label} tone={badge.tone} dot size="xs" styles={styles} />
      </View>
      {agent.unsupportedReason ? (
        <Text style={styles.danger} selectable>{agent.unsupportedReason}</Text>
      ) : null}
      {showDetail ? (
        <Text style={styles.muted} selectable>{agent.detail}</Text>
      ) : null}
      {skippedSummary ? (
        <Text style={styles.small} selectable>{skippedSummary}</Text>
      ) : null}
      {agent.foreignConflict && agent.foreignFiles.length > 0 ? (
        <Text style={styles.warning} selectable>
          {`Foreign files preserved (will not be overwritten): ${agent.foreignFiles.join(", ")}`}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Shared read-only inspection and explicit two-step install/remove UI for optional session hooks.
 * Never writes or deletes files until the user reviews the exact file list and presses Confirm.
 */
export function SessionHooksPanel({
  theme,
  styles,
  enabled = true,
}: {
  theme: Theme;
  styles: Styles;
  enabled?: boolean;
}) {
  const status = useSessionHooksStatus(enabled);
  const action = useSessionHooksAction();
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);

  const data = status.data;
  const agents = data?.agents ?? [];
  const installFiles = data?.installFiles ?? [];
  const removeFiles = data?.removeFiles ?? [];
  const notices = data?.notices ?? [];
  const failedResults = (data?.results ?? []).filter((entry) => entry.outcome === "error");

  const canInstall = installFiles.length > 0;
  const canRemove = removeFiles.length > 0;

  useEffect(() => {
    if (confirmAction === "install" && !canInstall) setConfirmAction(null);
    if (confirmAction === "remove" && !canRemove) setConfirmAction(null);
  }, [confirmAction, canInstall, canRemove]);

  const handleConfirmInstall = () => {
    if (action.isPending) return;
    action.mutate({ action: "install" }, { onSuccess: () => setConfirmAction(null) });
  };

  const handleConfirmRemove = () => {
    if (action.isPending) return;
    action.mutate({ action: "remove" }, { onSuccess: () => setConfirmAction(null) });
  };

  return (
    <View style={styles.stack}>
      {!data && !status.error ? (
        <Text style={styles.muted}>Checking session hooks…</Text>
      ) : null}
      {!data && status.error ? (
        <Text accessibilityRole="alert" style={styles.danger} selectable>
          {errorMessage(status.error)}
        </Text>
      ) : null}
      {agents.length > 0 ? (
        <View style={styles.card}>
          {agents.map((agent, index) => (
            <AgentHookRow key={agent.targetId} agent={agent} divider={index > 0} styles={styles} />
          ))}
        </View>
      ) : null}
      {canInstall || canRemove ? (
        <View style={styles.actions}>
          {canInstall ? (
            <Button
              kind="primary"
              label="Install hooks"
              disabled={action.isPending}
              onPress={() => setConfirmAction("install")}
              styles={styles}
            />
          ) : null}
          {canRemove ? (
            <Button
              kind="destructive"
              label="Remove hooks"
              disabled={action.isPending}
              onPress={() => setConfirmAction("remove")}
              styles={styles}
            />
          ) : null}
        </View>
      ) : null}
      {confirmAction === "install" && canInstall ? (
        <Banner
          tone="warning"
          title="Confirm hook installation"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="primary"
                label={action.isPending ? "Installing…" : "Confirm install"}
                disabled={action.isPending}
                onPress={handleConfirmInstall}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={action.isPending}
                onPress={() => setConfirmAction(null)}
                styles={styles}
              />
            </>
          )}
        >
          <PlannedFilesList
            intro="These files will be created, updated, or modified (existing custom hooks and foreign files are preserved):"
            files={installFiles}
            styles={styles}
          />
        </Banner>
      ) : null}
      {confirmAction === "remove" && canRemove ? (
        <Banner
          tone="danger"
          title="Confirm hook removal"
          styles={styles}
          theme={theme}
          action={(
            <>
              <Button
                kind="destructive"
                label={action.isPending ? "Removing…" : "Confirm remove"}
                disabled={action.isPending}
                onPress={handleConfirmRemove}
                styles={styles}
              />
              <Button
                kind="outline"
                label="Cancel"
                disabled={action.isPending}
                onPress={() => setConfirmAction(null)}
                styles={styles}
              />
            </>
          )}
        >
          <PlannedFilesList
            intro="These managed hook files and config entries will be modified or removed (custom hooks and foreign files are preserved):"
            files={removeFiles}
            styles={styles}
          />
        </Banner>
      ) : null}
      <Text style={styles.small} selectable>
        Hooks are optional and never modified automatically. Restart running agents after installing or removing hooks (in Codex, approve the /hooks trust prompt if shown).
      </Text>
      {notices.map((notice) => (
        <Text key={notice} style={styles.small} selectable>{notice}</Text>
      ))}
      {failedResults.map((entry) => (
        <Text key={`${entry.targetId}:${entry.message}`} accessibilityRole="alert" style={styles.danger} selectable>
          {`${entry.id}: ${entry.message}`}
        </Text>
      ))}
      {action.error ? (
        <Text accessibilityRole="alert" style={styles.danger} selectable>
          {errorMessage(action.error)}
        </Text>
      ) : null}
    </View>
  );
}
