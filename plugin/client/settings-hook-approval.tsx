import { useCallback, useEffect, useState } from "react";
import { Text } from "react-native";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection } from "@getpaseo/plugin/client/ui";
import {
  DEFAULT_HOOK_APPROVAL_WAIT_SECONDS,
  isValidHookApprovalWaitSeconds,
} from "../shared/settings.js";

const HOOK_APPROVAL_WAIT_ERROR =
  "Enter 0 to disable, or a whole number between 5 and 120 seconds.";

export type ParsedHookApprovalWaitInput =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string };

/** Strictly parses user input for `hookApprovalWaitSeconds` (0 or integer 5..120). */
export function parseHookApprovalWaitInput(raw: string): ParsedHookApprovalWaitInput {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: HOOK_APPROVAL_WAIT_ERROR };
  }
  const value = Number(trimmed);
  if (!isValidHookApprovalWaitSeconds(value)) {
    return { ok: false, error: HOOK_APPROVAL_WAIT_ERROR };
  }
  return { ok: true, value };
}

interface HookApprovalDraft {
  readonly baseValue: number;
  readonly text: string;
  readonly syncKey: number;
}

function reconcileHookApprovalDraft(draft: HookApprovalDraft, savedValue: number): HookApprovalDraft {
  if (draft.baseValue === savedValue) return draft;
  const isEdited = draft.text !== String(draft.baseValue);
  if (isEdited) return draft;
  return {
    baseValue: savedValue,
    text: String(savedValue),
    syncKey: draft.syncKey + 1,
  };
}

export function HookApprovalSection({
  hookApprovalWaitSeconds,
  saving,
  dangerStyle,
  onSave,
}: {
  hookApprovalWaitSeconds: number;
  saving: boolean;
  dangerStyle: { color: string };
  onSave(hookApprovalWaitSeconds: number): Promise<boolean>;
}) {
  const savedValue = isValidHookApprovalWaitSeconds(hookApprovalWaitSeconds)
    ? hookApprovalWaitSeconds
    : DEFAULT_HOOK_APPROVAL_WAIT_SECONDS;
  const [draft, setDraft] = useState<HookApprovalDraft>(() => ({
    baseValue: savedValue,
    text: String(savedValue),
    syncKey: 0,
  }));
  const activeDraft = reconcileHookApprovalDraft(draft, savedValue);
  useEffect(() => {
    if (activeDraft !== draft) setDraft(activeDraft);
  }, [activeDraft, draft]);

  const parsed = parseHookApprovalWaitInput(activeDraft.text);
  const hasChanges = !parsed.ok || parsed.value !== savedValue;
  const showValidationError = activeDraft.text.trim().length > 0 && !parsed.ok;

  const handleChangeText = useCallback(
    (text: string) => {
      setDraft((d) => {
        const current = reconcileHookApprovalDraft(d, savedValue);
        return {
          ...current,
          baseValue: text === String(savedValue) ? savedValue : current.baseValue,
          text,
        };
      });
    },
    [savedValue],
  );

  const handleSave = useCallback(async () => {
    const next = parseHookApprovalWaitInput(activeDraft.text);
    if (!next.ok || next.value === savedValue) return;
    if (await onSave(next.value)) {
      const normalized = String(next.value);
      setDraft((d) => ({
        baseValue: next.value,
        text: normalized,
        syncKey: d.syncKey + (d.text !== normalized ? 1 : 0),
      }));
    }
  }, [activeDraft.text, savedValue, onSave]);

  const actionHint = !parsed.ok
    ? parsed.error
    : parsed.value === 0
      ? "Disable synchronous hook approvals (use terminal screen fallback only)."
      : `Wait up to ${parsed.value}s before falling back to the terminal dialog.`;

  return (
    <SettingsSection title="Approvals">
      <SettingsCard>
        <SettingsInput
          key={`hook-approval-wait:${activeDraft.syncKey}`}
          label="Hook approval wait (seconds)"
          hint="How long Claude Code's synchronous PermissionRequest hook waits for a Paseo decision before falling back to the terminal dialog (0 disables hook decisions; otherwise 5–120 seconds, default 30; subagent prompts cap at 10 s)."
          initialValue={activeDraft.text}
          placeholder="30"
          disabled={saving}
          onChangeText={handleChangeText}
        />
        {hasChanges ? (
          <SettingsAction
            label="Save hook wait"
            hint={actionHint}
            actionLabel={saving ? "Saving…" : "Save"}
            disabled={saving || !parsed.ok}
            onPress={() => void handleSave()}
          />
        ) : null}
      </SettingsCard>
      {showValidationError ? (
        <Text accessibilityRole="alert" style={dangerStyle}>
          {parsed.error}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
