import { Text, View } from "react-native";
import { EXPERIMENTAL_TAG } from "../shared/experimental.js";
import type { HealthCheckBackendRow, HealthCheckReport } from "./health-check.js";
import { errorMessage } from "./helpers.js";
import { BackendIcon, Badge, Banner, Button } from "./ui/primitives.js";
import { SPACE, toneColor, type Styles, type Theme } from "./ui/styles.js";
import { UsageGuardHealthAction, type UsageGuardFixController } from "./ui/usage-guard-banner.js";

function healthBackendIconColor(row: HealthCheckBackendRow, theme: Theme): string {
  if (row.tone === "danger" || row.isError) return toneColor(theme, "danger");
  if (row.tone === "warning") return toneColor(theme, "warning");
  if (row.tone === "muted") return theme.colors.foregroundMuted;
  return theme.colors.foreground;
}

export function HealthCheckResults({
  report,
  theme,
  compact,
  styles,
  dangerStyle,
  installPending,
  installError,
  confirmReplaceAgent,
  copiedHookAgent,
  hookCopyError,
  onInstallCompanion,
  onStartReplace,
  onConfirmReplace,
  onCancelReplace,
  onCopyHookCommand,
  usageFix,
}: {
  report: HealthCheckReport;
  theme: Theme;
  compact: boolean;
  styles: Styles;
  dangerStyle: { color: string };
  installPending: boolean;
  installError: unknown;
  confirmReplaceAgent: string | null;
  copiedHookAgent: string | null;
  hookCopyError: string | null;
  onInstallCompanion(): void;
  onStartReplace(agentId: string): void;
  onConfirmReplace(): void;
  onCancelReplace(): void;
  onCopyHookCommand(agentId: string, command: string): void;
  usageFix: UsageGuardFixController;
}) {
  const rowPadding = { paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm + 2, gap: SPACE.xs };
  const backendDetailIndent = compact ? 0 : 24 + SPACE.sm;

  return (
    <View style={{ gap: SPACE.md }}>
      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">ENVIRONMENT</Text>
        <View style={styles.card}>
          {report.environment.map((row, index) => (
            <View key={row.id} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
              <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                <Text style={[styles.strong, styles.grow]}>{row.label}</Text>
                <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
              </View>
              {row.warnings.map((warningText) => (
                <Text key={warningText} style={styles.warning} selectable>
                  {warningText}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </View>

      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">TERMINAL BACKENDS</Text>
        {report.backends.allUnreachable ? (
          <Banner tone="danger" title="No backend reachable" styles={styles} theme={theme}>
            {report.backends.unreachableError ?? "No backend reachable"}
          </Banner>
        ) : null}
        {report.backends.modeLabel ? (
          <Text style={styles.small} selectable>
            Backend mode: {report.backends.modeLabel}
          </Text>
        ) : null}
        {report.backends.rows.length > 0 ? (
          <View style={styles.card}>
            {report.backends.rows.map((row, index) => (
              <View key={row.backend} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
                <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                  <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
                    <View style={styles.harnessBadge} accessibilityElementsHidden importantForAccessibility="no">
                      <BackendIcon backend={row.backend} color={healthBackendIconColor(row, theme)} size={14} />
                    </View>
                    <Text style={styles.strong} numberOfLines={1}>{row.label}</Text>
                    {row.experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} /> : null}
                    {row.version ? <Text style={styles.muted} numberOfLines={1}>{row.version}</Text> : null}
                  </View>
                  <Badge label={row.statusLabel} tone={row.tone} dot size="xs" styles={styles} />
                </View>
                {row.detail ? (
                  <Text
                    style={[
                      row.tone === "danger" || row.isError
                        ? styles.danger
                        : row.tone === "warning"
                          ? styles.warning
                          : styles.muted,
                      { paddingLeft: backendDetailIndent },
                    ]}
                    selectable
                  >
                    {row.detail}
                  </Text>
                ) : null}
                {row.warnings.map((warningText) => (
                  <Text
                    key={warningText}
                    style={[styles.warning, { paddingLeft: backendDetailIndent }]}
                    selectable
                  >
                    {warningText}
                  </Text>
                ))}
                {row.hint ? (
                  <Text style={[styles.small, { paddingLeft: backendDetailIndent }]} selectable>
                    {row.hint}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {report.agents.length > 0 ? (
        <View style={styles.stackTight}>
          <Text style={styles.label} accessibilityRole="header">AGENTS</Text>
          <View style={styles.card}>
            {report.agents.map((agent, index) => {
              const companion = agent.companion;
              const hook = agent.sessionHook;
              const confirmingReplace = confirmReplaceAgent === agent.id && companion?.action === "replace";
              return (
                <View key={agent.id} style={[rowPadding, { gap: SPACE.sm }, index > 0 && styles.paneRowDivider]}>
                  <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                    <View style={[styles.row, styles.grow, { flexWrap: "wrap" }]}>
                      <Text style={styles.strong}>{agent.label}</Text>
                      {agent.experimental ? <Badge label={EXPERIMENTAL_TAG} size="xs" styles={styles} /> : null}
                    </View>
                    <Badge label={agent.statusLabel} tone={agent.tone} dot size="xs" styles={styles} />
                  </View>
                  {agent.enabled && agent.cliVersionText ? (
                    <Text style={styles.muted} selectable>
                      CLI: {agent.cliVersionText}
                    </Text>
                  ) : null}
                  {agent.compatWarnings.map((warningText) => (
                    <Text key={warningText} style={styles.warning} selectable>
                      {warningText}
                    </Text>
                  ))}
                  {companion ? (
                    <View style={styles.stackTight}>
                      <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                        <Text style={styles.small}>Input companion</Text>
                        <Badge label={companion.label} tone={companion.tone} dot size="xs" styles={styles} />
                      </View>
                      {companion.path ? (
                        <Text style={styles.small} selectable>
                          {companion.path}
                        </Text>
                      ) : null}
                      {companion.hint ? (
                        <Text style={styles.small} selectable>
                          {companion.hint}
                        </Text>
                      ) : null}
                      {companion.action === "install" ? (
                        <View style={styles.actions}>
                          <Button
                            kind="secondary"
                            label={installPending ? "Installing…" : (companion.actionLabel ?? "Install")}
                            disabled={installPending}
                            onPress={onInstallCompanion}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {companion.action === "replace" && !confirmingReplace ? (
                        <View style={styles.actions}>
                          <Button
                            kind="destructive"
                            label={installPending ? "Replacing…" : "Replace"}
                            disabled={installPending}
                            onPress={() => onStartReplace(agent.id)}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {confirmingReplace ? (
                        <Banner
                          tone="danger"
                          title="Replace existing file?"
                          styles={styles}
                          theme={theme}
                          action={(
                            <>
                              <Button
                                kind="destructive"
                                label={installPending ? "Replacing…" : "Replace"}
                                disabled={installPending}
                                onPress={onConfirmReplace}
                                styles={styles}
                              />
                              <Button
                                kind="outline"
                                label="Cancel"
                                disabled={installPending}
                                onPress={onCancelReplace}
                                styles={styles}
                              />
                            </>
                          )}
                        >
                          {`This overwrites the existing file${companion.path ? ` (${companion.path})` : ""} with this plugin's ${agent.label} input companion. Any custom contents in that file will be lost.`}
                        </Banner>
                      ) : null}
                    </View>
                  ) : null}
                  {hook ? (
                    <View style={styles.stackTight}>
                      <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                        <Text style={styles.small}>Session hook</Text>
                        <Badge label={hook.label} tone={hook.tone} dot size="xs" styles={styles} />
                      </View>
                      {hook.explanation ? (
                        <Text style={styles.small} selectable>
                          {hook.explanation}
                        </Text>
                      ) : null}
                      {hook.hint ? (
                        <Text style={styles.small} selectable>
                          {hook.hint}
                        </Text>
                      ) : null}
                      {hook.showCommand && hook.command ? (
                        <View
                          style={[
                            styles.codeBox,
                            compact
                              ? { flexDirection: "column", alignItems: "stretch" }
                              : { flexWrap: "wrap", justifyContent: "space-between" },
                          ]}
                        >
                          <Text style={[styles.mono, styles.grow]} selectable>
                            {hook.command}
                          </Text>
                          <Button
                            kind="secondary"
                            label={copiedHookAgent === agent.id ? "Copied" : "Copy command"}
                            accessibilityLabel={`Copy session hook command for ${agent.label}`}
                            onPress={() => onCopyHookCommand(agent.id, hook.command!)}
                            styles={styles}
                          />
                        </View>
                      ) : null}
                      {hook.restartNote ? (
                        <Text style={styles.small} selectable>
                          {hook.restartNote}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
          {hookCopyError ? (
            <Text accessibilityRole="alert" style={dangerStyle}>
              {hookCopyError}
            </Text>
          ) : null}
          {installError ? (
            <Text accessibilityRole="alert" style={dangerStyle}>
              {errorMessage(installError)}
            </Text>
          ) : null}
        </View>
      ) : null}

      <View style={styles.stackTight}>
        <Text style={styles.label} accessibilityRole="header">CONFIGURATION</Text>
        <View style={styles.card}>
          {report.configuration.map((item, index) => (
            <View key={item.id} style={[rowPadding, index > 0 && styles.paneRowDivider]}>
              <View style={[styles.wrap, { justifyContent: "space-between" }]}>
                <Text style={[styles.strong, styles.grow]}>{item.label}</Text>
                <Badge label={item.statusLabel} tone={item.tone} dot size="xs" styles={styles} />
              </View>
              {item.detail ? (
                <Text style={item.tone === "warning" ? styles.warning : styles.muted} selectable>
                  {item.detail}
                </Text>
              ) : null}
              {item.id === "paseo-usage-polling" ? (
                <UsageGuardHealthAction canDisable={item.action === "disable"} fixState={usageFix.state} onFix={() => void usageFix.fix()} styles={styles} dangerStyle={dangerStyle} />
              ) : null}
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}
