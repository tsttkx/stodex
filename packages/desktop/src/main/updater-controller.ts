import type { UpdaterState } from "@stodex-ai/app/updater"

export type { UpdaterState } from "@stodex-ai/app/updater"

export type UpdaterReadyRecord = { version: string }

export type UpdaterBackend = {
  checkForUpdates(): Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null | undefined>
  downloadUpdate(): Promise<unknown>
  verifyDownload(version: string): Promise<void>
  quitAndInstall(relaunch: boolean): void
}

type UpdaterPersistence = {
  get(): UpdaterReadyRecord | undefined | Promise<UpdaterReadyRecord | undefined>
  set(value: UpdaterReadyRecord): void | Promise<void>
  clear(): void | Promise<void>
}

export function createUpdaterController(input: {
  enabled: boolean
  currentVersion: string
  backend: UpdaterBackend
  persistence: UpdaterPersistence
  prepare: () => Promise<void>
  reviewUrl?: string
  log?: (message: string, data?: object) => void
}) {
  let state: UpdaterState = input.enabled ? { status: "idle" } : { status: "disabled" }
  let pending: Promise<UpdaterState> | undefined
  const listeners = new Set<(state: UpdaterState) => void>()

  const transition = (next: UpdaterState) => {
    input.log?.("updater state changed", { from: state.status, to: next.status })
    state = next
    for (const listener of listeners) {
      try {
        listener(state)
      } catch {
        // A window can disappear between the subscription and the IPC send.
        listeners.delete(listener)
      }
    }
    return state
  }

  const check = () => {
    if (!input.enabled) return Promise.resolve(state)
    if (state.status === "ready" || state.status === "installing") return Promise.resolve(state)
    if (pending) return pending

    pending = Promise.resolve().then(async () => {
      transition({ status: "checking" })
      const result = await input.backend.checkForUpdates()
      const version = result?.updateInfo?.version
      if (!result || !version || typeof result.isUpdateAvailable !== "boolean")
        throw new Error("未收到完整的更新信息，请稍后重试。")
      if (!result.isUpdateAvailable || !isNewerRelease(version, input.currentVersion)) {
        await input.persistence.clear()
        return transition({ status: "up-to-date" })
      }

      if (input.reviewUrl) {
        await input.persistence.clear()
        return transition({ status: "available", version, url: input.reviewUrl })
      }
      transition({ status: "downloading", version })
      await input.backend.downloadUpdate()
      await input.backend.verifyDownload(version)
      await input.persistence.set({ version })
      return transition({ status: "ready", version })
    }).catch((error) => transition({ status: "error", message: updateFailure(error) }))
      .finally(() => {
        pending = undefined
      })
    return pending
  }

  const controller = {
    getState: () => state,
    subscribe(listener: (state: UpdaterState) => void) {
      listeners.add(listener)
      listener(state)
      return () => listeners.delete(listener)
    },
    async start() {
      if (!input.enabled) return state
      try {
        const ready = await input.persistence.get()
        if (ready?.version === input.currentVersion) await input.persistence.clear()
      } catch {
        input.log?.("updater cache unavailable, checking the release again")
      }
      return check()
    },
    check,
    progress(value: number) {
      if (state.status !== "downloading" || !Number.isFinite(value)) return
      const percent = Math.min(100, Math.max(0, Math.floor(value)))
      if (percent <= (state.percent ?? -1)) return
      transition({ status: "downloading", version: state.version, percent })
    },
    async install(exit?: { relaunch: boolean }) {
      if (state.status === "installing") return
      if (state.status !== "ready") throw new Error("更新尚未准备就绪。")
      const version = state.version
      const attempt = { status: "installing", version } as const
      const active = () => state === attempt
      transition(attempt)
      try {
        // The normal quit path has already flushed all editors and stopped the sidecar.
        if (!exit) await input.prepare()
      } catch (error) {
        if (active()) transition({ status: "ready", version })
        throw error
      }
      if (!active()) return
      // Flushing every editor can take time. Verify the actual file after the
      // last save, with no asynchronous work between verification and launch.
      try {
        await input.backend.verifyDownload(version)
      } catch (error) {
        if (!active()) return
        await Promise.resolve().then(input.persistence.clear).catch(() => undefined)
        if (active()) transition({ status: "error", message: updateFailure(error) })
        throw error
      }
      if (!active()) return
      try {
        input.backend.quitAndInstall(exit?.relaunch ?? true)
        // electron-updater requests quit on a later tick. Never re-enable the
        // install button or start a second download in that interval.
      } catch (error) {
        if (active()) transition({ status: "ready", version })
        throw error
      }
    },
    installationFailed(error: unknown) {
      if (state.status === "installing") transition({ status: "error", message: updateFailure(error) })
    },
  }

  return {
    ...controller,
    install: () => controller.install(),
    async installOnExit(relaunch: boolean) {
      if (state.status !== "ready") return false
      await controller.install({ relaunch })
      return controller.getState().status === "installing"
    },
  }
}

function isNewerRelease(next: string, current: string) {
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
  if (!stable.test(next) || !stable.test(current)) throw new Error("无法识别更新版本号，已停止更新。")
  const target = next.split(".").map(Number)
  const installed = current.split(".").map(Number)
  if (![...target, ...installed].every(Number.isSafeInteger)) throw new Error("更新版本号无效。")
  const index = target.findIndex((item, i) => item !== installed[i])
  return index >= 0 && target[index]! > installed[index]!
}

function updateFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error)
  if (/\b40[134]\b|ERR_UPDATER_LATEST_VERSION_NOT_FOUND|No published versions|no published releases/i.test(detail))
    return "暂时无法访问 GitHub 更新。请确认仓库和正式版本可供下载，当前版本可继续使用。"
  if (/signature|checksum|sha512|ERR_UPDATER_INVALID/i.test(detail))
    return "安装包签名或文件校验失败，已停止更新。"
  if (/^([\u4e00-\u9fff])/.test(detail) && detail.length < 120 && !detail.includes("\n")) return detail
  return "检查或下载更新失败，请检查网络后重试。当前版本可继续使用。"
}

export type UpdaterController = ReturnType<typeof createUpdaterController>
