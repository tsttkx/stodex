import type { UpdaterState } from "@stodex-ai/app/updater"

export type { UpdaterState } from "@stodex-ai/app/updater"

export type UpdaterReadyRecord = { version: string }

export type UpdaterBackend = {
  checkForUpdates(signal: AbortSignal): Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null | undefined>
  downloadUpdate(signal: AbortSignal, progress: (value: number, total?: number) => void): Promise<unknown>
  verifyDownload(version: string, options?: { signal: AbortSignal; progress: (percent: number) => void }): Promise<void>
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
  automatic?: { get(): boolean; set(enabled: boolean): void }
  persistence: UpdaterPersistence
  prepare: () => Promise<void>
  reviewUrl?: string
  log?: (message: string, data?: object) => void
}) {
  let automatic = input.enabled
  if (input.enabled && input.automatic) {
    try {
      automatic = input.automatic.get()
    } catch {
      automatic = false
      input.log?.("could not read automatic update preference, skipping background updates")
    }
  }
  const snapshot = (status: UpdaterState): UpdaterState => automatic ? status : { ...status, automatic: false }
  let state: UpdaterState = input.enabled ? snapshot({ status: "idle" }) : { status: "disabled" }
  let pending: { abort: AbortController; result: Promise<UpdaterState>; work: Promise<UpdaterState> } | undefined
  let cleanup: Promise<void> | undefined
  let launched = false
  const listeners = new Set<(state: UpdaterState) => void>()

  const transition = (next: UpdaterState) => {
    if (state.status !== next.status) input.log?.("updater state changed", { from: state.status, to: next.status })
    const current = snapshot(next)
    state = current
    for (const listener of listeners) {
      try {
        listener(state)
      } catch {
        // A window can disappear between the subscription and the IPC send.
        listeners.delete(listener)
      }
    }
    return current
  }

  const check = (mode: "manual" | "automatic" = "manual"): Promise<UpdaterState> => {
    if (!input.enabled) return Promise.resolve(state)
    if (state.status === "ready" || state.status === "installing") return Promise.resolve(state)
    if (mode === "automatic" && (!automatic || state.status === "cancelled")) return Promise.resolve(state)
    if (pending) return pending.result

    const abort = new AbortController()
    const signal = abort.signal
    const previous = cleanup
    const work = Promise.resolve().then(async () => {
      if (!signal.aborted) transition({ status: "checking" })
      // electron-updater shares in-flight requests. A retry must not inherit a
      // cancelled operation's response, paths, or pending cache writes.
      if (previous) await previous
      signal.throwIfAborted()
      const result = await input.backend.checkForUpdates(signal)
      signal.throwIfAborted()
      const version = result?.updateInfo?.version
      if (!result || !version || typeof result.isUpdateAvailable !== "boolean")
        throw new Error("未收到完整的更新信息，请稍后重试。")
      if (!result.isUpdateAvailable || !isNewerRelease(version, input.currentVersion)) {
        await input.persistence.clear()
        signal.throwIfAborted()
        return transition({ status: "up-to-date" })
      }

      if (input.reviewUrl) {
        await input.persistence.clear()
        signal.throwIfAborted()
        return transition({ status: "available", version, url: input.reviewUrl })
      }
      transition({ status: "downloading", version })
      signal.throwIfAborted()
      let size: number | undefined
      await input.backend.downloadUpdate(signal, (value, total) => {
        if (signal.aborted || state.status !== "downloading" || !Number.isFinite(value)) return
        // A differential download may fall back to the full installer, with a new denominator.
        const changed = total !== undefined && size !== undefined && total !== size
        size = total ?? size
        controller.progress(value, changed)
      })
      signal.throwIfAborted()
      transition({ status: "verifying", version })
      signal.throwIfAborted()
      await input.backend.verifyDownload(version, {
        signal,
        progress(percent) {
          if (!signal.aborted && state.status === "verifying")
            transition({ status: "verifying", version, percent })
        },
      })
      signal.throwIfAborted()
      await input.persistence.set({ version })
      signal.throwIfAborted()
      return transition({ status: "ready", version })
    }).catch((error) => signal.aborted ? state : transition({ status: "error", message: updateFailure(error) }))
      .finally(() => {
        if (pending?.abort === abort) pending = undefined
      })
    const stopped = new Promise<UpdaterState>(resolve => {
      signal.addEventListener("abort", () => {
        resolve(snapshot({ status: signal.reason === "idle" ? "idle" : "cancelled" }))
      }, { once: true })
    })
    pending = { abort, work, result: Promise.race([stopped, work]) }
    return pending.result
  }

  const stop = (status: "idle" | "cancelled") => {
    const request = pending
    pending = undefined
    cleanup = (request?.work ?? cleanup ?? Promise.resolve())
      .then(() => input.persistence.clear())
      .catch(() => input.log?.("failed to clear cancelled update record"))
    request?.abort.abort(status)
    return transition({ status })
  }

  const controller = {
    getState: () => state,
    subscribe(listener: (state: UpdaterState) => void) {
      listeners.add(listener)
      listener(state)
      return () => listeners.delete(listener)
    },
    async start() {
      if (!automatic) return state
      try {
        const ready = await input.persistence.get()
        if (ready?.version === input.currentVersion) await input.persistence.clear()
      } catch {
        input.log?.("updater cache unavailable, checking the release again")
      }
      return check("automatic")
    },
    check,
    setAutomatic(enabled: boolean) {
      if (!input.enabled || automatic === enabled) return
      if (launched || (enabled && state.status === "installing")) throw new Error("更新正在安装。")
      input.automatic?.set(enabled)
      automatic = enabled
      if (!enabled) {
        stop("idle")
        return
      }
      // Keep an existing manual check or verified download when the user opts back in.
      if (pending || state.status === "ready") {
        transition({ ...state, automatic: true })
        return
      }
      transition({ status: "idle" })
      void check("automatic")
    },
    cancel(): UpdaterState {
      if (launched || (!pending && state.status !== "ready" && state.status !== "installing")) return state
      return stop("cancelled")
    },
    progress(value: number, restarted = false) {
      if (state.status !== "downloading" || !Number.isFinite(value)) return
      const percent = Math.min(100, Math.max(0, Math.floor(value * 10) / 10))
      if (!restarted && percent <= (state.percent ?? -1)) return
      transition({ status: "downloading", version: state.version, percent })
    },
    async install(exit?: { relaunch: boolean }) {
      if (state.status === "installing") return
      if (state.status !== "ready") throw new Error("更新尚未准备就绪。")
      const version = state.version
      const attempt = transition({ status: "installing", version })
      const active = () => state === attempt
      if (!active()) return
      try {
        // The normal quit path has already flushed all editors and stopped the sidecar.
        if (!exit) await input.prepare()
      } catch (error) {
        if (!active()) return
        transition({ status: "ready", version })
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
        launched = true
        input.backend.quitAndInstall(exit?.relaunch ?? true)
        // electron-updater requests quit on a later tick. Never re-enable the
        // install button or start a second download in that interval.
      } catch (error) {
        launched = false
        if (active()) transition({ status: "ready", version })
        throw error
      }
    },
    installationFailed(error: unknown) {
      if (state.status !== "installing") return
      launched = false
      transition({ status: "error", message: updateFailure(error) })
    },
  }

  return {
    ...controller,
    install: () => controller.install(),
    async installOnExit(relaunch: boolean) {
      if (!automatic || state.status !== "ready") return false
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
