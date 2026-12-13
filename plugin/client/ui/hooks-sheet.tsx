import { useCallback } from "react";
import { Modal } from "@getpaseo/plugin/client/ui";
import { SheetSection } from "./primitives.js";
import { SessionHooksPanel } from "./session-hooks-panel.js";
import type { Styles, Theme } from "./styles.js";

/** Modal sheet for inspecting, installing, and removing optional session hooks from the Mux screen. */
export function HooksSheet({
  open,
  onClose,
  theme,
  styles,
}: {
  open: boolean;
  onClose(): void;
  theme: Theme;
  styles: Styles;
}) {
  const onOpenChange = useCallback(
    (next: boolean) => {
      if (!next) onClose();
    },
    [onClose],
  );

  return (
    <Modal title="Session hooks" open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        <SheetSection styles={styles}>
          <SessionHooksPanel theme={theme} styles={styles} enabled={open} />
        </SheetSection>
      </Modal.Content>
    </Modal>
  );
}
