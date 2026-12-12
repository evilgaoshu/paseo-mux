import { useEffect } from "react";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import type { ToastApi } from "@getpaseo/plugin/client/ui";
import { registerToastApi } from "../toast-bridge.js";

function optionalExport<M extends object, K extends keyof M>(mod: M, key: K): M[K] | undefined {
  return key in mod ? mod[key] : undefined;
}

/** Calls Paseo's `useToast()` hook when present, returning `null` on older hosts or minimal mocks. */
export function useOptionalToast(): ToastApi | null {
  const hook = optionalExport(PaseoUi, "useToast");
  return typeof hook === "function" ? hook() : null;
}

/** Registers the surface's `ToastApi` in the toast bridge for the component's lifetime and returns it. */
export function useRegisterToast(): ToastApi | null {
  const toast = useOptionalToast();
  useEffect(() => registerToastApi(toast), [toast]);
  return toast;
}
