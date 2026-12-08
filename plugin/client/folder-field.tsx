import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { muxFoldersSuggestRpc } from "../shared/rpc.js";
import { FOLDER_SOURCE_LABELS, FOLDER_SUGGEST_DEBOUNCE_MS, folderFieldValue, folderSuggestKey } from "./helpers.js";

/** Subset of the overview's styles the field needs (kept structural so overview.tsx owns the theme). */
export interface FolderFieldStyles {
  input: object;
  text: object;
  muted: object;
  list: object;
  option: object;
  optionLine: object;
}

const PATH_TEXT_STYLE = { flex: 1, minWidth: 0 } as const;
const SOURCE_TEXT_STYLE = { flexShrink: 0 } as const;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/** A folder TextInput with daemon-side suggestions: filters as you type, fills the field when one is picked. */
export function FolderField({ value, onChangeText, accessibilityLabel, placeholderTextColor, editable, onSubmitEditing, styles }: {
  value: string;
  onChangeText(value: string): void;
  accessibilityLabel: string;
  placeholderTextColor: string;
  editable?: boolean;
  onSubmitEditing?(): void;
  styles: FolderFieldStyles;
}) {
  const suggest = useRpc(muxFoldersSuggestRpc);
  const [focused, setFocused] = useState(false);
  const query = useDebounced(value, FOLDER_SUGGEST_DEBOUNCE_MS);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (blurTimer.current) clearTimeout(blurTimer.current); }, []);
  const { data } = useQuery({
    queryKey: folderSuggestKey(query),
    queryFn: () => suggest({ query }),
    enabled: focused && editable !== false,
    staleTime: 5000,
    placeholderData: (previous) => previous,
  });
  // Set while a finger or mouse button is down on a suggestion row, so the input's blur doesn't hide the list under it.
  const pressingRow = useRef(false);
  const cancelHide = useCallback(() => {
    if (blurTimer.current) {
      clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
  }, []);
  const hideSoon = useCallback(() => {
    cancelHide();
    blurTimer.current = setTimeout(() => {
      blurTimer.current = null;
      setFocused(false);
    }, 200);
  }, [cancelHide]);
  const onFocus = useCallback(() => {
    cancelHide();
    pressingRow.current = false;
    setFocused(true);
  }, [cancelHide]);
  // On web, mousedown on a suggestion row blurs the input before the row's onPress (on release), so the hide is
  // delayed, and a row held down keeps the list until it is released (see onRowPressIn/onRowPressOut).
  const onBlur = useCallback(() => {
    if (pressingRow.current) return;
    hideSoon();
  }, [hideSoon]);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const onRowPressIn = useCallback(() => {
    pressingRow.current = true;
    cancelHide();
  }, [cancelHide]);
  // onPressOut runs before onPress: a completed tap's pick() cancels this hide; a drag or cancelled press lets it run.
  const onRowPressOut = useCallback(() => {
    pressingRow.current = false;
    if (inputRef.current?.isFocused?.() !== true) hideSoon();
  }, [hideSoon]);
  // Fill the field and cancel any blur scheduled by the tap so the list refreshes to the picked folder's children.
  // On native, ScrollView's keyboardShouldPersistTaps="handled" keeps focus; on web, restore focus synchronously.
  const pick = useCallback((path: string) => {
    cancelHide();
    onChangeText(folderFieldValue(path));
    if (inputRef.current && !inputRef.current.isFocused?.()) {
      inputRef.current.focus();
    }
  }, [cancelHide, onChangeText]);
  const folders = focused && editable !== false ? (data?.folders ?? []) : [];
  return (
    <View>
      <TextInput
        ref={inputRef}
        accessibilityLabel={accessibilityLabel}
        placeholder="Folder path"
        placeholderTextColor={placeholderTextColor}
        value={value}
        onChangeText={onChangeText}
        onFocus={onFocus}
        onBlur={onBlur}
        onSubmitEditing={onSubmitEditing}
        autoCapitalize="none"
        autoCorrect={false}
        editable={editable}
        style={styles.input}
      />
      {folders.length > 0 ? (
        <ScrollView
          style={styles.list}
          accessibilityRole="list"
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
        >
          {folders.map((folder) => {
            const source = FOLDER_SOURCE_LABELS[folder.source];
            return (
              <Pressable
                key={folder.path}
                accessibilityRole="button"
                accessibilityLabel={`Use folder ${folder.path}`}
                onPressIn={onRowPressIn}
                onPressOut={onRowPressOut}
                onPress={() => pick(folder.path)}
                style={({ pressed }) => [styles.option, pressed && { opacity: 0.75 }]}
              >
                <View style={styles.optionLine}>
                  <Text style={[styles.text, PATH_TEXT_STYLE]} numberOfLines={1} ellipsizeMode="head">
                    {folder.path}
                  </Text>
                  {source ? (
                    <Text style={[styles.muted, SOURCE_TEXT_STYLE]} numberOfLines={1}>
                      {source}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}
