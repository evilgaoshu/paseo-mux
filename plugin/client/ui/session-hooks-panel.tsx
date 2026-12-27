import { useEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { HookAgentStatus, HookInstallState, PlannedHookFile } from "../../shared/rpc.js";
import { errorMessage, type StatusTone } from "../helpers.js";
import { useSessionHooksAction, useSessionHooksStatus } from "./hooks.js";
import { Badge, Banner, Button, RowButton } from "./primitives.js";
import { SPACE, type Styles, type Theme } from "./styles.js";

type HookAction = "install" | "remove";
/** The one open confirmation. A `null` targetId means every agent (the panel-wide buttons). */
type Confirmation = { action: HookAction; targetId: string | null } | null;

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

function HookConfirmBanner({
  action,
  agentLabel,
  files,
  pending,
  onConfirm,
  onCancel,
  styles,
  theme,
}: {
  action: HookAction;
  agentLabel: string | null;
  files: readonly PlannedHookFile[];
  pending: boolean;
  onConfirm(): void;
  onCancel(): void;
  styles: Styles;
  theme: Theme;
}) {
  const install = action === "install";
  const title = install ? "Confirm hook installation" : "Confirm hook removal";
  return (
    <Banner
      tone={install ? "warning" : "danger"}
      title={agentLabel === null ? title : `${title} for ${agentLabel}`}
      styles={styles}
      theme={theme}
      action={(
        <>
          <Button
            kind={install ? "primary" : "destructive"}
            label={
              install
                ? pending ? "Installing…" : "Confirm install"
                : pending ? "Removing…" : "Confirm remove"
            }
            disabled={pending}
            onPress={onConfirm}
            styles={styles}
          />
          <Button kind="outline" label="Cancel" disabled={pending} onPress={onCancel} styles={styles} />
        </>
      )}
    >
      <PlannedFilesList
        intro={
          install
            ? "These files will be created, updated, or modified (existing custom hooks and foreign files are preserved):"
            : "These managed hook files and config entries will be modified or removed (custom hooks and foreign files are preserved):"
        }
        files={files}
        styles={styles}
      />
    </Banner>
  );
}

function AgentHookRow({
  agent,
  divider,
  pending,
  onRequest,
  confirmation,
  styles,
}: {
  agent: HookAgentStatus;
  divider: boolean;
  pending: boolean;
  onRequest(action: HookAction): void;
  confirmation: ReactNode;
  styles: Styles;
}) {
  const badge = hookStateBadge(agent.state);
  const showDetail = Boolean(agent.detail && agent.detail !== agent.unsupportedReason);
  const skippedSummary =
    agent.skippedEvents.length > 0
      ? `Skipped events: ${agent.skippedEvents.map((ev) => `${ev.eventKey} (>=${ev.minVersion})`).join(", ")}`
      : null;
  const canInstall = agent.installFiles.length > 0;
  const canRemove = agent.removeFiles.length > 0;
  const installVerb = agent.state === "not_installed" ? "Install" : "Update";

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
      {canInstall || canRemove ? (
        <View style={[styles.wrap, { justifyContent: "flex-end" }]}>
          {canInstall ? (
            <RowButton
              label={installVerb}
              accessibilityLabel={`${installVerb} hooks for ${agent.label}`}
              disabled={pending}
              onPress={() => onRequest("install")}
              styles={styles}
            />
          ) : null}
          {canRemove ? (
            <RowButton
              label="Remove"
              accessibilityLabel={`Remove hooks for ${agent.label}`}
              disabled={pending}
              onPress={() => onRequest("remove")}
              styles={styles}
            />
          ) : null}
        </View>
      ) : null}
      {confirmation}
    </View>
  );
}

/**
 * Shared read-only inspection and explicit two-step install/remove UI for optional session hooks.
 * Acts on every agent or on one, and never writes or deletes files until the user reviews the exact file list and
 * presses Confirm.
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
  const [confirmation, setConfirmation] = useState<Confirmation>(null);

  const data = status.data;
  const agents = data?.agents ?? [];
  const installFiles = data?.installFiles ?? [];
  const removeFiles = data?.removeFiles ?? [];
  const notices = data?.notices ?? [];
  const failedResults = (data?.results ?? []).filter((entry) => entry.outcome === "error");

  const canInstall = installFiles.length > 0;
  const canRemove = removeFiles.length > 0;

  // The listed files and the sent `targets` both come from `confirmation`, so they cannot disagree.
  const confirmAgent = confirmation ? agents.find((agent) => agent.targetId === confirmation.targetId) : undefined;
  const confirmScope = confirmation?.targetId === null ? data : confirmAgent;
  const confirmFiles =
    (confirmation?.action === "install" ? confirmScope?.installFiles : confirmScope?.removeFiles) ?? [];
  const hasConfirmFiles = confirmFiles.length > 0;

  useEffect(() => {
    if (confirmation && !hasConfirmFiles) setConfirmation(null);
  }, [confirmation, hasConfirmFiles]);

  const handleConfirm = () => {
    if (action.isPending || !confirmation) return;
    const { targetId } = confirmation;
    action.mutate(
      { action: confirmation.action, ...(targetId === null ? {} : { targets: [targetId] }) },
      { onSuccess: () => setConfirmation(null) },
    );
  };

  const confirmBanner = confirmation && hasConfirmFiles ? (
    <HookConfirmBanner
      action={confirmation.action}
      agentLabel={confirmAgent?.label ?? null}
      files={confirmFiles}
      pending={action.isPending}
      onConfirm={handleConfirm}
      onCancel={() => setConfirmation(null)}
      styles={styles}
      theme={theme}
    />
  ) : null;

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
            <AgentHookRow
              key={agent.targetId}
              agent={agent}
              divider={index > 0}
              pending={action.isPending}
              onRequest={(requested) => setConfirmation({ action: requested, targetId: agent.targetId })}
              confirmation={confirmation?.targetId === agent.targetId ? confirmBanner : null}
              styles={styles}
            />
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
              onPress={() => setConfirmation({ action: "install", targetId: null })}
              styles={styles}
            />
          ) : null}
          {canRemove ? (
            <Button
              kind="destructive"
              label="Remove hooks"
              disabled={action.isPending}
              onPress={() => setConfirmation({ action: "remove", targetId: null })}
              styles={styles}
            />
          ) : null}
        </View>
      ) : null}
      {confirmation?.targetId === null ? confirmBanner : null}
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
