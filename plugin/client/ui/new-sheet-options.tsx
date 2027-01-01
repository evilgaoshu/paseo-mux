import { useState } from "react";
import { Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/ui";
import type { LaunchBackendWire } from "../../shared/rpc.js";
import { OptionRow, type RevealFn } from "./new-sheet-rows.js";
import { Chip } from "./primitives.js";
import type { Styles, Theme } from "./styles.js";

export function BackendOption({ choices, active, changed, note, expanded, starting, first, onToggle, onChoose, reveal, theme, styles }: {
  choices: readonly { value: LaunchBackendWire; label: string }[];
  active: LaunchBackendWire;
  changed: boolean;
  /** Set when the choice leaves the picked workspace. */
  note: string | null;
  expanded: boolean;
  starting: boolean;
  first: boolean;
  onToggle(): void;
  onChoose(backend: LaunchBackendWire): void;
  reveal: RevealFn;
  theme: Theme;
  styles: Styles;
}) {
  const value = choices.find((choice) => choice.value === active)?.label ?? active;
  return (
    <OptionRow name="Backend" value={value} changed={changed} expanded={expanded} disabled={starting} first={first} onToggle={onToggle} reveal={reveal} theme={theme} styles={styles}>
      <View style={styles.wrap}>
        {choices.map((choice) => (
          <Chip key={choice.value} label={choice.label} selected={active === choice.value} disabled={starting} onPress={() => onChoose(choice.value)} styles={styles} theme={theme} />
        ))}
      </View>
      {note ? <Text style={styles.small}>{note}</Text> : null}
    </OptionRow>
  );
}

/** The optional name, typed straight into its row. Always the last row of the options card. */
export function NameRow({ value, onChangeText, placeholder, starting, first, theme, styles }: {
  value: string;
  onChangeText(value: string): void;
  placeholder: string;
  starting: boolean;
  first: boolean;
  theme: Theme;
  styles: Styles;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={[styles.sortOption, styles.newSheetOptionRow, first && { borderTopWidth: 0 }, first && styles.newSheetCardTop, styles.newSheetCardBottom, focused && styles.focusedInset]}>
      <Text style={styles.text}>Name</Text>
      <TextInput
        accessibilityLabel="Name"
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        value={value}
        onChangeText={onChangeText}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        editable={!starting}
        maxLength={80}
        style={styles.newSheetInlineInput}
      />
    </View>
  );
}
