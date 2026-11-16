import { useDialog } from "@stodex-ai/ui/context/dialog"
import { ServerConnection } from "@/context/server"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"
import { lazy, onCleanup } from "solid-js"
import { DialogSelectDirectory } from "./dialog-select-directory"
import { directoryPickerKind } from "./directory-picker-policy"
import { localWebDirectoryPicker, pickNativeWebDirectory } from "./directory-picker-native"

const DialogSelectDirectoryV2 = lazy(() =>
  import("./dialog-select-directory-v2").then((module) => ({ default: module.DialogSelectDirectoryV2 })),
)

type DirectoryPickerInput = {
  server: ServerConnection.Any
  title?: string
  multiple?: boolean
  start?: string
  onSelect: (result: string | string[] | null) => void
}

export function useDirectoryPicker() {
  const platform = usePlatform()
  const settings = useSettings()
  const dialog = useDialog()
  const global = useGlobal()
  const language = useLanguage()
  let pending = false
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  return async (input: DirectoryPickerInput) => {
    if (pending) return
    if (directoryPickerKind(platform.platform, input.server) === "native" && platform.platform === "desktop") {
      void platform.openDirectoryPickerDialog({ title: input.title, multiple: input.multiple }).then(input.onSelect)
      return
    }

    if (isWebInterface(platform) && localWebDirectoryPicker(input.server, window.location.href)) {
      pending = true
      const result = await pickNativeWebDirectory(global.ensureServerCtx(input.server).sdk.client, {
        title: input.title,
        start: input.start,
        multiple: input.multiple,
      }).then(
        (paths) => ({ ok: true as const, paths }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      pending = false
      if (disposed) return
      if (!result.ok) {
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: result.error instanceof Error ? result.error.message : String(result.error),
        })
        input.onSelect(null)
        return
      }
      if (result.paths !== undefined) {
        input.onSelect(result.paths === null ? null : input.multiple ? result.paths : (result.paths[0] ?? null))
        return
      }
    }

    let selected = false
    const onSelect = (result: string | string[] | null) => {
      selected = result !== null
      input.onSelect(result)
    }
    const cancel = () => {
      if (!selected) input.onSelect(null)
    }
    if (settings.general.newLayoutDesigns()) {
      dialog.show(() => <DialogSelectDirectoryV2 {...input} onSelect={onSelect} />, cancel)
      return
    }
    dialog.show(
      () => (
        <DialogSelectDirectory
          {...input}
          start={isWebInterface(platform) ? input.start : undefined}
          browseCurrent={isWebInterface(platform)}
          onSelect={onSelect}
        />
      ),
      cancel,
    )
  }
}
