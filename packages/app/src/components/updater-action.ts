import { createMemo } from "solid-js"
import type { UpdaterState } from "@/updater"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { showToast } from "@/utils/toast"

export function updaterAction(state: UpdaterState | undefined) {
  if (!state) return { label: "settings.updates.action.checkNow" as const }
  switch (state.status) {
    case "checking":
      return { label: "settings.updates.action.checking" as const }
    case "downloading":
      return { label: "settings.updates.action.downloading" as const }
    case "available":
      return { label: "settings.updates.action.viewRelease" as const, run: "view" as const }
    case "ready":
      return { label: "toast.update.action.installRestart" as const, run: "install" as const }
    case "installing":
      return { label: "settings.updates.action.installing" as const }
    case "disabled":
      return { label: "settings.updates.action.checkNow" as const }
    default:
      return { label: "settings.updates.action.checkNow" as const, run: "check" as const }
  }
}

export function useUpdaterAction() {
  const platform = usePlatform()
  const language = useLanguage()
  const action = createMemo(() => updaterAction(platform.updater?.state()))

  return {
    action,
    label() {
      const state = platform.updater?.state()
      const label = language.t(action().label)
      return state?.status === "downloading" && state.percent !== undefined ? `${label} ${state.percent}%` : label
    },
    description() {
      const state = platform.updater?.state()
      if (state?.status === "available") return language.t("settings.updates.review", { version: state.version })
      if (state?.status === "ready")
        return language.t(platform.os === "windows" ? "toast.update.onExit" : "toast.update.description", { version: state.version })
      if (state?.status === "error") return state.message
      return language.t("settings.updates.row.check.description")
    },
    async run() {
      const run = action().run
      if (run === "view") {
        const current = platform.updater?.state()
        if (current?.status === "available") platform.openLink(current.url)
        return
      }
      if (run === "install") return platform.updater?.install()
      if (run !== "check") return

      const state = await platform.updater?.check()
      if (state?.status === "up-to-date") {
        showToast({
          variant: "success",
          icon: "circle-check",
          title: language.t("settings.updates.toast.latest.title"),
          description: language.t("settings.updates.toast.latest.description", { version: platform.version ?? "" }),
        })
      }
      if (state?.status === "error") {
        showToast({ title: language.t("common.requestFailed"), description: state.message })
      }
    },
  }
}
