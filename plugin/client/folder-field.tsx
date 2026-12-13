import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { type NativeSyntheticEvent, Platform, Pressable, Text, type TextInputKeyPressEventData, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { muxFoldersSuggestRpc } from "../shared/rpc.js";
import { FOLDER_SOURCE_LABELS, FOLDER_SUGGEST_DEBOUNCE_MS, folderFieldValue, folderSuggestKey } from "./helpers-place.js";
import type { WebPressableState } from "./ui/styles.js";

/** Subset of the overview's styles the field needs (kept structural so overview.tsx owns the theme). */
export interface FolderFieldStyles {
  input: object;
  inputFocused?: object;
  text: object;
  muted: object;
  list: object;
  option: object;
  optionHovered?: object;
  optionFocused?: object;
  optionLine: object;
}

const PATH_TEXT_STYLE = { flex: 1, minWidth: 0 } as const;
const SOURCE_TEXT_STYLE = { flexShrink: 0 } as const;
const STATUS_ROW_STYLE = { borderTopWidth: 0 } as const;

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
  // Tracks immediate visual focus for the input ring independently of `focused` (which stays true during the 200ms blur
  // grace window and while scrolling suggestions on native).
  const [inputFocused, setInputFocused] = useState(false);
  // Set when the user presses Escape to dismiss suggestions without clearing the field; cleared on focus, typing, or arrow keys.
  const [dismissed, setDismissed] = useState(false);
  // Keyboard-highlighted row index scoped to the current suggestion list signature so list changes immediately clear it.
  const [selection, setSelection] = useState<{ index: number; signature: string }>({ index: -1, signature: "" });
  // Guards against React Native Web firing `onSubmitEditing` right after `onKeyPress` picks a highlighted suggestion via Enter.
  const suppressSubmitRef = useRef(false);
  const query = useDebounced(value, FOLDER_SUGGEST_DEBOUNCE_MS);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (blurTimer.current) clearTimeout(blurTimer.current); }, []);
  const { data, isPending, isFetching } = useQuery({
    queryKey: folderSuggestKey(query),
    queryFn: () => suggest({ query }),
    enabled: focused && editable !== false,
    staleTime: 5000,
    placeholderData: (previous) => previous,
  });
  // Set while a finger or mouse button is down on a suggestion row, so the input's blur doesn't hide the list under it.
  const pressingRow = useRef(false);
  // Native only: set when a drag on the list dismissed the keyboard (keyboardDismissMode="on-drag"). The input is then
  // blurred on purpose, so the list stays open for browsing until the input is focused again, and picks don't bring the
  // keyboard back. Never set on web, where blur and refocus work as before.
  const browsing = useRef(false);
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
      setDismissed(false);
      setSelection({ index: -1, signature: "" });
    }, 200);
  }, [cancelHide]);
  const onFocus = useCallback(() => {
    cancelHide();
    pressingRow.current = false;
    browsing.current = false;
    setFocused(true);
    setInputFocused(true);
    setDismissed(false);
    setSelection({ index: -1, signature: "" });
  }, [cancelHide]);
  // On web, mousedown on a suggestion row blurs the input before the row's onPress (on release), so the hide is
  // delayed, and a row held down keeps the list until it is released (see onRowPressIn/onRowPressOut).
  const onBlur = useCallback(() => {
    setInputFocused(false);
    if (pressingRow.current || browsing.current) return;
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
    if (browsing.current) return;
    if (inputRef.current?.isFocused?.() !== true) hideSoon();
  }, [hideSoon]);
  // The drag that starts scrolling the list also dismisses the native keyboard: keep the list open, and cancel a hide
  // that the cancelled row press or the blur may already have scheduled, so the user can read and pick from it.
  const onScrollBeginDrag = useCallback(() => {
    browsing.current = true;
    cancelHide();
  }, [cancelHide]);
  // Fill the field and cancel any blur scheduled by the tap so the list refreshes to the picked folder's children.
  // A pick leaves the keyboard as it was: the picked path ends in "/" and the list drills into its children, so someone
  // typing usually goes on typing a subpath, and someone browsing with the keyboard down goes on tapping.
  // On native, ScrollView's keyboardShouldPersistTaps="handled" keeps focus; on web, restore focus synchronously.
  const pick = useCallback((path: string) => {
    cancelHide();
    setDismissed(false);
    setSelection({ index: -1, signature: "" });
    onChangeText(folderFieldValue(path));
    if (browsing.current) return;
    if (inputRef.current && !inputRef.current.isFocused?.()) {
      inputRef.current.focus();
    }
  }, [cancelHide, onChangeText]);
  const handleChangeText = useCallback((next: string) => {
    setDismissed(false);
    setSelection({ index: -1, signature: "" });
    onChangeText(next);
  }, [onChangeText]);
  const suggestionsActive = focused && editable !== false;
  const availableFolders = suggestionsActive ? (data?.folders ?? []) : [];
  const availableSignature = availableFolders.map((f) => f.path).join("\0");
  const listOpen = suggestionsActive && !dismissed;
  const folders = listOpen ? availableFolders : [];
  const activeIndex =
    listOpen &&
    selection.signature === availableSignature &&
    selection.index >= 0 &&
    selection.index < folders.length
      ? selection.index
      : -1;
  const showLoading = listOpen && folders.length === 0 && Boolean(isPending || isFetching);
  const showEmpty = listOpen && folders.length === 0 && !isPending && !isFetching && data !== undefined;
  const showDropdown = folders.length > 0 || showLoading || showEmpty;
  const handleKeyPress = useCallback((e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    if (!suggestionsActive) return;
    const key = e.nativeEvent?.key;
    if (key === "ArrowDown") {
      if (availableFolders.length === 0) return;
      e.preventDefault?.();
      setDismissed(false);
      setSelection((prev) => {
        const cur = prev.signature === availableSignature ? prev.index : -1;
        const next = cur < 0 ? 0 : (cur + 1) % availableFolders.length;
        return { index: next, signature: availableSignature };
      });
      return;
    }
    if (key === "ArrowUp") {
      if (availableFolders.length === 0) return;
      e.preventDefault?.();
      setDismissed(false);
      setSelection((prev) => {
        const cur = prev.signature === availableSignature ? prev.index : -1;
        const next = cur <= 0 ? availableFolders.length - 1 : cur - 1;
        return { index: next, signature: availableSignature };
      });
      return;
    }
    if (key === "Escape") {
      if (!showDropdown) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      setDismissed(true);
      setSelection({ index: -1, signature: "" });
      return;
    }
    if (key === "Enter") {
      if (listOpen && activeIndex >= 0 && activeIndex < folders.length) {
        e.preventDefault?.();
        suppressSubmitRef.current = true;
        void Promise.resolve().then(() => { suppressSubmitRef.current = false; });
        pick(folders[activeIndex]!.path);
      } else {
        suppressSubmitRef.current = false;
      }
    }
  }, [suggestionsActive, availableFolders.length, availableSignature, showDropdown, listOpen, activeIndex, folders, pick]);
  const handleSubmitEditing = useCallback(() => {
    if (suppressSubmitRef.current) {
      suppressSubmitRef.current = false;
      return;
    }
    onSubmitEditing?.();
  }, [onSubmitEditing]);
  // Inside Modal.Content's own scroll view: nestedScrollEnabled lets the list scroll on Android, styles.list bounds its
  // height (maxHeight) so there is something to scroll, and the SDK ScrollView coordinates with the sheet's gestures.
  // Dragging the list dismisses the keyboard on native only: react-native-web's "on-drag" blurs the input on any
  // scroll, the mouse wheel included, which would close the list under the pointer.
  const native = Platform?.OS !== "web";
  const emptyLabel = value.trim().length > 0 ? "No matching folders" : "No recent folders";
  return (
    <View>
      <TextInput
        ref={inputRef}
        accessibilityLabel={accessibilityLabel}
        placeholder="Folder path"
        placeholderTextColor={placeholderTextColor}
        value={value}
        onChangeText={handleChangeText}
        onFocus={onFocus}
        onBlur={onBlur}
        onKeyPress={handleKeyPress}
        onSubmitEditing={onSubmitEditing ? handleSubmitEditing : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        editable={editable}
        style={inputFocused && editable !== false && styles.inputFocused ? [styles.input, styles.inputFocused] : styles.input}
      />
      {folders.length > 0 ? (
        <ScrollView
          style={styles.list}
          accessibilityRole="list"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={native ? "on-drag" : "none"}
          onScrollBeginDrag={native ? onScrollBeginDrag : undefined}
          nestedScrollEnabled
        >
          {folders.map((folder, index) => {
            const source = FOLDER_SOURCE_LABELS[folder.source];
            const isActive = index === activeIndex;
            const activeStyle = styles.optionFocused ?? styles.optionHovered;
            return (
              <Pressable
                key={folder.path}
                accessibilityRole="button"
                accessibilityLabel={`Use folder ${folder.path}`}
                accessibilityState={{ selected: isActive }}
                aria-selected={isActive}
                onPressIn={onRowPressIn}
                onPressOut={onRowPressOut}
                onPress={() => pick(folder.path)}
                style={({ pressed, hovered, focused: rowFocused }: WebPressableState) => [
                  styles.option,
                  hovered && !pressed && styles.optionHovered,
                  rowFocused && styles.optionFocused,
                  isActive && activeStyle,
                  pressed && { opacity: 0.75 },
                ]}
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
      ) : showLoading || showEmpty ? (
        <View style={styles.list} accessibilityLiveRegion="polite">
          <View style={[styles.option, STATUS_ROW_STYLE]}>
            <Text style={styles.muted}>{showLoading ? "Loading folders…" : emptyLabel}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
