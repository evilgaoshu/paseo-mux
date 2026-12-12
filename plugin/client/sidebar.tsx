import { useCallback, useEffect } from "react";
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { setLocalHostId } from "./cross-host-viewer";
import { OVERVIEW_SCREEN_ID } from "./helpers";

export function MuxSidebarItem({ host, currentScreen, openScreen }: PluginSidebarItemProps) {
  useEffect(() => {
    setLocalHostId(host?.id);
  }, [host?.id]);
  const open = useCallback(() => openScreen({ screenId: OVERVIEW_SCREEN_ID }), [openScreen]);
  return (
    <SidebarRow
      icon="SquareTerminal"
      label="Mux"
      active={currentScreen?.screenId === OVERVIEW_SCREEN_ID}
      onPress={open}
    />
  );
}
