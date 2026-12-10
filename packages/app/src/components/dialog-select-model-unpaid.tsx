import { onMount, type Component } from "solid-js"
import type { useLocal } from "@/context/local"
import { useSettingsDialog } from "./settings-dialog"

type ModelState = ReturnType<typeof useLocal>["model"]

// Older callers share the current settings route; the Web composer uses the
// same model popover for free and connected models.
export const DialogSelectModelUnpaid: Component<{ model?: ModelState }> = () => {
  const openModels = useSettingsDialog("models")
  onMount(openModels)
  return null
}
