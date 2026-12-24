import { createMemo, createSignal } from "solid-js"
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
      if (state.percent === undefined) return { label: "settings.updates.preparing" as const }
      return { label: "settings.updates.action.downloading" as const }
    case "verifying":
      return { label: "settings.updates.verifying" as const }
    case "cancelled":
      return { label: "settings.updates.action.retry" as const, run: "check" as const }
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
  const [saving, setSaving] = createSignal(false)
  const automatic = () => platform.updater?.state().automatic !== false
  const retry = (state: UpdaterState) =>
    language.t(state.automatic === false ? "settings.updates.manualRetry" : "settings.updates.onRetry")

  return {
    action,
    automatic,
    supportsAutomatic: () => !!platform.updater && platform.updater.state().status !== "disabled",
    locked: () => saving() || platform.updater?.state().status === "installing",
    automaticDescription() {
      if (!automatic()) return language.t("settings.updates.automatic.off")
      return language.t(platform.os === "windows" ? "settings.updates.automatic.windows" : "settings.updates.automatic.on")
    },
    async setAutomatic(enabled: boolean) {
      if (!platform.updater || saving() || enabled === automatic()) return
      setSaving(true)
      try {
        await platform.updater.setAutomatic(enabled)
      } catch {
        showToast({ title: language.t("common.requestFailed"), description: language.t("settings.updates.automatic.failed") })
      } finally {
        setSaving(false)
      }
    },
    canCancel() {
      const status = platform.updater?.state().status
      return status === "checking" || status === "downloading" || status === "verifying" || status === "ready"
    },
    cancelLabel() {
      const status = platform.updater?.state().status
      return language.t(status === "ready" || status === "verifying" ? "settings.updates.action.cancelInstall" : "settings.updates.action.stop")
    },
    async cancel() {
      try {
        const result = await platform.updater?.cancel()
        if (result?.status === "cancelled")
          showToast({ title: language.t("settings.updates.stopped"), description: retry(result) })
      } catch {
        showToast({ title: language.t("common.requestFailed"), description: language.t("settings.updates.stopFailed") })
      }
    },
    label() {
      const state = platform.updater?.state()
      const label = language.t(action().label)
      return (state?.status === "downloading" || state?.status === "verifying") && state.percent !== undefined
        ? `${label} ${state.percent}%`
        : label
    },
    description() {
      const state = platform.updater?.state()
      if (state?.status === "cancelled") return retry(state)
      if (state?.status === "verifying") return language.t("settings.updates.verifying")
      if (state?.status === "downloading" && state.percent === undefined) return language.t("settings.updates.preparing")
      if (state?.status === "downloading")
        return language.t("settings.updates.downloading", { version: state.version })
      if (state?.status === "available") return language.t("settings.updates.review", { version: state.version })
      if (state?.status === "ready")
        return language.t(platform.os === "windows" && automatic() ? "toast.update.onExit" : "toast.update.description", { version: state.version })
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
