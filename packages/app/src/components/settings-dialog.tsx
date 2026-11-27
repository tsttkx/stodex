import { useParams, useSearchParams } from "@solidjs/router"
import { onCleanup } from "solid-js"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import type { ServerSDK } from "@/context/server-sdk"
import type { ServerSync } from "@/context/server-sync"

export type SettingsDialogTarget = {
  sessionID?: string
  directory: string
  sdk: ServerSDK
  sync: ServerSync
  current: () => boolean
}

export function useSettingsDialog(defaultValue?: string, target?: () => SettingsDialogTarget) {
  const dialog = useDialog()
  const params = useParams<{ id?: string }>()
  const platform = usePlatform()
  const [query, setQuery] = useSearchParams<{ activity?: string; settingsTab?: string }>()
  let run = 0
  let dead = false

  onCleanup(() => {
    dead = true
  })

  return () => {
    const current = ++run
    const captured = target?.()
    const sessionID = captured?.sessionID ?? params.id
    if (captured && !captured.current()) return
    if (isWebInterface(platform) && document.getElementById("stodex-web-application-surface")) {
      dialog.close()
      setQuery({ activity: "settings", settingsTab: defaultValue }, { scroll: false, replace: !!query.activity })
      return
    }
    const capabilityScope = captured && {
      directory: captured.directory,
      client: captured.sdk.createClient({ directory: captured.directory, throwOnError: true }),
      sync: captured.sync,
    }
    void import("@/components/settings-v2").then((module) => {
      if (dead || run !== current || (captured && !captured.current())) return
      void dialog.show(() => (
        <module.DialogSettings sessionID={sessionID} defaultValue={defaultValue} capabilityScope={capabilityScope} />
      ))
    })
  }
}

export function useSettingsCommand(options?: { key: string; target: () => SettingsDialogTarget }) {
  const command = useCommand()
  const language = useLanguage()
  const platform = usePlatform()
  const show = useSettingsDialog(undefined, options?.target)

  command.register(options?.key ?? "settings", () => [
    {
      id: "settings.open",
      title: language.t("command.settings.open"),
      category: language.t("command.category.settings"),
      keybind: "mod+comma",
      onSelect: show,
    },
    ...(isWebInterface(platform)
      ? ["config", "settings"].map((slash) => ({
          id: `settings.slash.${slash}`,
          title: language.t("command.settings.open"),
          category: language.t("command.category.settings"),
          slash,
          onSelect: show,
        }))
      : []),
  ])

  return show
}
