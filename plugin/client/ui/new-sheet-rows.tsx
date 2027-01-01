import { useRef, type ComponentRef, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { Icon, type ScrollView } from "@getpaseo/plugin/client/ui";
import { isFocusOutlineSuppressed } from "./focus-visible.js";
import { toneColor, type Styles, type Theme, type WebPressableState } from "./styles.js";

/** Style of a pressable row in one of the sheet's cards; `base` is the row's height style. */
export const sheetRowStyle = (styles: Styles, disabled: boolean, first: boolean, selected = false, base: object = styles.newSheetRow) =>
  ({ pressed, hovered, focused }: WebPressableState) => [
    styles.sortOption,
    base,
    first && { borderTopWidth: 0 },
    selected && styles.sortOptionSelected,
    hovered && !disabled && (selected ? styles.hovered : styles.surfaceHovered),
    focused && !disabled && !isFocusOutlineSuppressed() && styles.focusedInset,
    pressed && !disabled && styles.pressed,
    disabled && styles.disabled,
  ];

/** The trailing check of a radio row. The slot is kept when empty, so the columns left of it line up. */
export function RowCheck({ selected, theme, styles }: { selected: boolean; theme: Theme; styles: Styles }) {
  return (
    <View style={styles.newSheetCheck} accessibilityElementsHidden importantForAccessibility="no">
      {selected ? <Icon name="Check" size={15} color={toneColor(theme, "accent")} /> : null}
    </View>
  );
}

export function SheetChevron({ expanded, theme, styles }: { expanded: boolean; theme: Theme; styles: Styles }) {
  return (
    <View style={styles.sortOptionCheck} accessibilityElementsHidden importantForAccessibility="no">
      <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={15} color={theme.colors.foregroundMuted} />
    </View>
  );
}

/** Scrolls the sheet's body far enough to show a block of it that just grew, such as an option that opened. */
export function useReveal() {
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const contentRef = useRef<View>(null);
  const viewportHeight = useRef(0);
  const offset = useRef(0);
  return {
    contentRef,
    scrollProps: {
      ref: scrollRef,
      scrollEventThrottle: 32,
      onLayout: (event: LayoutChangeEvent) => { viewportHeight.current = event.nativeEvent.layout.height; },
      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => { offset.current = event.nativeEvent.contentOffset.y; },
    },
    reveal: (node: View | null) => {
      const content = contentRef.current;
      if (!node || !content) return;
      node.measureLayout(content, (_x, y, _width, height) => {
        // Show its end, without scrolling its start off the top; never scroll back up.
        const target = Math.min(y, y + height - viewportHeight.current);
        if (viewportHeight.current > 0 && target > offset.current) scrollRef.current?.scrollTo({ y: target, animated: true });
      });
    },
  };
}

export type RevealFn = ReturnType<typeof useReveal>["reveal"];

/** A block of the sheet's body that is scrolled into view when it grows after it was first laid out. */
export function Reveal({ reveal, children }: { reveal: RevealFn; children: ReactNode }) {
  const ref = useRef<View>(null);
  const height = useRef<number | null>(null);
  return (
    <View
      ref={ref}
      collapsable={false}
      onLayout={(event: LayoutChangeEvent) => {
        const next = event.nativeEvent.layout.height;
        const grew = height.current !== null && next > height.current;
        height.current = next;
        if (grew) reveal(ref.current);
      }}
    >
      {children}
    </View>
  );
}

/** One option of the sheet's options card: name, current value and chevron; `children` show below it while open. */
export function OptionRow({ name, value, changed, expanded, disabled, first, onToggle, reveal, notice, flush, children, theme, styles }: {
  name: string;
  value: string;
  /** The value differs from the default. */
  changed: boolean;
  expanded: boolean;
  disabled: boolean;
  first: boolean;
  onToggle(): void;
  reveal: RevealFn;
  /** Shown under the row whether it is open or not. */
  notice?: ReactNode;
  /** The open content brings its own padding (full-width lists). */
  flush?: boolean;
  children: ReactNode;
  theme: Theme;
  styles: Styles;
}) {
  return (
    <Reveal reveal={reveal}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${name}, ${value}`}
        accessibilityState={{ expanded, disabled }}
        aria-expanded={expanded}
        disabled={disabled}
        onPress={onToggle}
        style={(state: WebPressableState) => [
          ...sheetRowStyle(styles, disabled, first, false, styles.newSheetOptionRow)(state),
          first && styles.newSheetCardTop,
        ]}
      >
        <Text style={styles.text}>{name}</Text>
        <Text style={changed ? styles.newSheetValueSet : styles.newSheetValue} numberOfLines={1}>{value}</Text>
        <SheetChevron expanded={expanded} theme={theme} styles={styles} />
      </Pressable>
      {notice}
      {expanded ? <View style={flush ? undefined : styles.newSheetPanel}>{children}</View> : null}
    </Reveal>
  );
}
