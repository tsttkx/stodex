import { app, dialog, Notification, shell } from "electron"
import pkg from "electron-updater"
import { releaseSource } from "../../release-source"
import { verifyReleaseSignature } from "../../update-signature"
import { CHANNEL, SIGNED_UPDATES, UPDATER_ENABLED, UPDATER_NOTIFY_ONLY, WINDOWS_PUBLISHER } from "./constants"
import { createUpdaterController, type UpdaterReadyRecord } from "./updater-controller"
import { getLogger } from "./logging"
import { getStore } from "./store"
import { flushLibraryWindows, setAppQuitting } from "./windows"
import { verifyUpdateBytes, verifyWindowsInstaller, windowsReleaseFile } from "./windows-update"

const key = "ready"

export function setupAutoUpdater() {
  const logger = getLogger()
  const { autoUpdater } = pkg
  const source = releaseSource(CHANNEL)
  const url = `https://github.com/${source.owner}/${source.repo}/releases/latest`
  autoUpdater.logger = logger
  autoUpdater.channel = source.channel
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  // The controller starts the download after authenticating its metadata and
  // launches it only after the shutdown save gate and final file check.
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.disableWebInstaller = true
  if (UPDATER_ENABLED) autoUpdater.setFeedURL(source)
  logger.log("auto updater configured", {
    enabled: UPDATER_ENABLED,
    notifyOnly: UPDATER_NOTIFY_ONLY,
    signedUpdates: SIGNED_UPDATES,
    channel: autoUpdater.channel,
    repository: source.repo,
    currentVersion: app.getVersion(),
  })

  const store = () => getStore("stodex.updater")
  // Cancelling electron-updater's promise alone can leave an HTTP transfer
  // running. Only close its dedicated session, and drain it before a retry.
  async function request<T>(signal: AbortSignal, run: () => Promise<T>) {
    signal.throwIfAborted()
    let closing: Promise<void> | undefined
    const stop = () => {
      closing = autoUpdater.netSession.closeAllConnections().catch(() => {
        logger.warn("could not close updater connections")
      })
    }
    signal.addEventListener("abort", stop, { once: true })
    try {
      return await run()
    } finally {
      signal.removeEventListener("abort", stop)
      if (closing) await closing
    }
  }
  let expected: ReturnType<typeof windowsReleaseFile> | undefined
  let installer: string | undefined
  const controller = createUpdaterController({
    enabled: UPDATER_ENABLED,
    currentVersion: app.getVersion(),
    automatic: {
      get: () => store().get("automatic", true) === true,
      set: (enabled) => store().set("automatic", enabled),
    },
    reviewUrl: UPDATER_NOTIFY_ONLY ? url : undefined,
    backend: {
      async checkForUpdates(signal) {
        expected = undefined
        installer = undefined
        const result = await request(signal, () => autoUpdater.checkForUpdates())
        signal.throwIfAborted()
        if (process.platform === "win32" && result?.isUpdateAvailable) {
          expected = windowsReleaseFile(result.updateInfo)
          if (SIGNED_UPDATES) verifyReleaseSignature(result.updateInfo, expected)
        }
        return result
      },
      async downloadUpdate(signal, progress) {
        if (process.platform === "win32" && (!expected || (!SIGNED_UPDATES && !WINDOWS_PUBLISHER)))
          throw new Error("无法确认更新包来源，已停止下载。")
        signal.throwIfAborted()
        const token = new pkg.CancellationToken()
        const stop = () => token.cancel()
        const report = (info: { percent: number; total: number }) => progress(info.percent, info.total)
        signal.addEventListener("abort", stop, { once: true })
        autoUpdater.on("download-progress", report)
        try {
          const files = await request(signal, () => autoUpdater.downloadUpdate(token))
          signal.throwIfAborted()
          if (!files.length) throw new Error("更新下载未完成。")
          installer = files[0]
        } finally {
          autoUpdater.removeListener("download-progress", report)
          signal.removeEventListener("abort", stop)
        }
      },
      async verifyDownload(version, options) {
        if (process.platform !== "win32") return
        if (!installer || !expected) throw new Error("找不到已下载的更新文件。")
        await verifyUpdateBytes(installer, expected, options)
        if (!SIGNED_UPDATES) await verifyWindowsInstaller(installer, WINDOWS_PUBLISHER, app.getName(), version)
      },
      quitAndInstall(relaunch) {
        // Keep the server alive until the actual before-quit event. A failed
        // installer must leave the running application fully usable.
        setAppQuitting()
        try {
          if (process.platform === "win32") autoUpdater.quitAndInstall(true, relaunch)
          else autoUpdater.quitAndInstall()
        } catch (error) {
          setAppQuitting(false)
          throw error
        }
      },
    },
    persistence: {
      get() {
        const value = store().get(key)
        if (!value || typeof value !== "object" || !("version" in value) || typeof value.version !== "string") return
        return { version: value.version } satisfies UpdaterReadyRecord
      },
      set: (value) => store().set(key, value),
      clear: () => {
        const target = store()
        if (target.has(key)) target.delete(key)
      },
    },
    prepare: async () => {
      if (!await flushLibraryWindows()) throw new Error("仍有资料未保存，请先保存后再更新。")
    },
    log: (message, data) => logger.log(message, data),
  })
  if (UPDATER_ENABLED) {
    autoUpdater.on("error", (error) => {
      if (controller.getState().status !== "installing") return
      setAppQuitting(false)
      controller.installationFailed(error)
      void dialog.showMessageBox({ type: "error", title: "更新失败", message: "无法启动安装程序，请重新检查更新。" })
    })
    let notified: string | undefined
    controller.subscribe((state) => {
      if (state.status !== "available" || notified === state.version || !Notification.isSupported()) return
      notified = state.version
      const notification = new Notification({ title: `Stodex ${state.version} 已发布`, body: "此版本仅提供更新提醒。点击查看 GitHub 发布页。" })
      notification.once("click", () => void shell.openExternal(url).catch(() => undefined))
      notification.show()
    })
  }
  return controller
}

export async function requestUpdateInstall(controller: ReturnType<typeof setupAutoUpdater>) {
  await controller.install().catch(async (error) => {
    getLogger().warn("update installation cancelled", error)
    await dialog.showMessageBox({
      type: "error",
      title: "未能安装更新",
      message: error instanceof Error && error.message.startsWith("仍有资料未保存")
        ? error.message : "安装包无法验证或启动，已停止更新。当前版本可继续使用。",
    })
  })
}

export async function showUpdaterDialog(controller: ReturnType<typeof setupAutoUpdater>, alertOnFail: boolean) {
  const state = await controller.check()
  if (state.status === "error") {
    if (!alertOnFail) return
    await dialog.showMessageBox({ type: "error", message: state.message, title: "检查更新失败" })
    return
  }
  if (state.status === "up-to-date" || state.status === "disabled") {
    if (!alertOnFail) return
    await dialog.showMessageBox({ type: "info", message: state.status === "disabled" ? "当前版本未启用更新。" : "已是最新版本。", title: "检查更新" })
    return
  }
  if (state.status !== "ready" && state.status !== "available") return
  const review = state.status === "available"
  const response = await dialog.showMessageBox({
    type: "info",
    message: review ? `Stodex ${state.version} 已发布。当前验收包仅提供更新提醒。` : `已下载 Stodex ${state.version}。现在保存资料并重启安装吗？`,
    title: "有可用更新",
    buttons: [review ? "查看发布页" : "安装并重启", "稍后"],
    defaultId: 0,
    cancelId: 1,
  })
  if (response.response !== 0 || controller.getState() !== state) return
  if (state.status === "available") return shell.openExternal(state.url)
  await requestUpdateInstall(controller)
}
