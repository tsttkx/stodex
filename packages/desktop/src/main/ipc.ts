import { execFile } from "node:child_process"
import { stat } from "node:fs/promises"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { inspectStorage, cleanStorageLogs } from "./storage-management"
import { scheduleMaterialBackup, pendingMaterialBackup, cancelMaterialBackup } from "./material-backup"
import { basename } from "node:path"
import { app, BrowserWindow, Notification, clipboard, dialog, ipcMain, shell } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from "electron"
import type { DesktopMenuAction } from "@stodex-ai/app/desktop-menu"

import type { FatalRendererError, ServerReadyData, TitlebarTheme } from "../preload/types"
import { runDesktopMenuAction } from "./desktop-menu-actions"
import { assertAttachmentBudget, createPickedFileAuthorizations } from "./attachment-picker"
import { getStore, removeStoreFileIfEmpty } from "./store"
import { personalMaterialsRoot } from "@stodex-ai/core/personal-materials"
import { cancelMaterialsMove, localData, pendingMaterialsMove, scheduleMaterialsMove } from "./material-storage"
import { getPinchZoomEnabled, getWindowID, isTrustedRendererEvent, setPinchZoomEnabled, setTitlebar } from "./windows"
import { requestUpdateInstall } from "./updater"
import type { UpdaterController } from "./updater-controller"
import { createUpdaterSubscriptions } from "./updater-subscriptions"

const pickerFilters = (ext?: string[]) => {
  if (!ext || ext.length === 0) return undefined
  return [{ name: "Files", extensions: ext }]
}

const pickedFiles = createPickedFileAuthorizations()

type Deps = {
  relaunch: () => void
  awaitInitialization: () => Promise<ServerReadyData>
  consumeInitialDeepLinks: (sender: WebContents) => Promise<string[]> | string[]
  getDefaultServerUrl: () => Promise<string | null> | string | null
  setDefaultServerUrl: (url: string | null) => Promise<void> | void
  isFirstLaunchOnboardingPending: () => Promise<boolean> | boolean
  finishFirstLaunchOnboarding: (createDefaultProject: boolean) => Promise<string | null> | string | null
  getDisplayBackend: () => Promise<string | null>
  setDisplayBackend: (backend: string | null) => Promise<void> | void
  parseMarkdown: (markdown: string) => Promise<string> | string
  checkAppExists: (appName: string) => Promise<boolean> | boolean
  resolveAppPath: (appName: string) => Promise<string | null>
  updater: UpdaterController
  showUpdater: () => Promise<void> | void
  setBackgroundColor: (color: string) => void
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void> | void
}

export function handleRenderer<A extends unknown[]>(channel: string, run: (event: IpcMainInvokeEvent, ...args: A) => unknown) {
  ipcMain.handle(channel, (event, ...args: A) => {
    if (!isTrustedRendererEvent(event)) throw new Error("This operation requires the Stodex main window")
    return run(event, ...args)
  })
}

function listen<A extends unknown[]>(channel: string, run: (event: IpcMainEvent, ...args: A) => void) {
  ipcMain.on(channel, (event, ...args: A) => {
    if (isTrustedRendererEvent(event)) run(event, ...args)
  })
}

export function registerIpcHandlers(deps: Deps) {
  const updaterSubscriptions = createUpdaterSubscriptions()
  app.once("will-quit", updaterSubscriptions.clear)
  handleRenderer("download-library-media", async (event, input: string) => {
    const server = await deps.awaitInitialization()
    const configured = await deps.getDefaultServerUrl()
    const origins = [new URL(server.url).origin, ...(configured && /^https?:\/\//.test(configured) ? [new URL(configured).origin] : [])]
    const url = new URL(input)
    if (!origins.includes(url.origin) || url.pathname !== "/web/workbench/media/play" ||
      url.username || url.password || !/^[a-f\d-]{36}$/.test(url.searchParams.get("ticket") ?? "") || url.searchParams.get("download") !== "1")
      throw new Error("Only a library media ticket from the current server can be downloaded here")
    event.sender.downloadURL(url.href)
  })

  handleRenderer("storage-management", async (event, action: string) => {
    if (!["scan", "clean-logs", "backup", "restore", "cancel-backup"].includes(action)) throw new Error("Unknown storage operation")
    await deps.awaitInitialization()
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error("Missing settings window")
    const data = localData()
    const profile = app.getPath("userData")
    let deletedBytes: number | undefined
    if (action === "clean-logs") {
      const snapshot = await inspectStorage(data, profile)
      const bytes = snapshot.candidates.reduce((sum, file) => sum + file.bytes, 0)
      if (bytes) {
        const confirmation = await dialog.showMessageBox(owner, { type: "question", title: "清理旧日志", buttons: ["取消", "清理"],
          defaultId: 0, cancelId: 0, message: `清理 ${snapshot.candidates.length} 个超过 7 天的日志文件，共 ${(bytes / 1024 ** 2).toFixed(1)} MB？`,
          detail: "不会删除资料、会话、模型缓存或安装文件。扫描后又被修改的日志会跳过。" })
        if (confirmation.response === 1) deletedBytes = await cleanStorageLogs(data, profile, snapshot.candidates)
      }
    }
    if (action === "backup" || action === "restore") {
      if (await pendingMaterialsMove(data)) throw new Error("请先完成或取消资料迁移")
      const choice = await dialog.showOpenDialog(owner, { title: action === "backup" ? "选择资料备份保存位置" : "选择 Stodex 资料备份文件夹", properties: ["openDirectory", "createDirectory"] })
      if (!choice.canceled && choice.filePaths[0]) {
        const confirmation = action === "restore" ? await dialog.showMessageBox(owner, { type: "question", buttons: ["取消", "下次启动时恢复"], defaultId: 0, cancelId: 0,
          message: "用备份恢复资料空间和工作流？", detail: "本机资料将在下次启动时替换。恢复前的原资料会保留一份，会话、模型配置和缓存保持不变。" }) : undefined
        if (action === "backup" || confirmation?.response === 1) await scheduleMaterialBackup(data, action, choice.filePaths[0])
      }
    }
    if (action === "cancel-backup") await cancelMaterialBackup(data)
    const result = await readFile(path.join(data, "material-backup-result.json"), "utf8").then(value => JSON.parse(value) as { message: string }, () => undefined)
    return { ...(await inspectStorage(data, profile)).report, deletedBytes, backup: await pendingMaterialBackup(data), message: result?.message }
  })

  handleRenderer("materials-storage", async (event, action: "status" | "choose" | "cancel", title?: string) => {
    await deps.awaitInitialization()
    const data = localData()
    if (action === "choose") {
      if (await pendingMaterialBackup(data)) throw new Error("请先完成或取消资料备份或恢复")
      const owner = BrowserWindow.fromWebContents(event.sender)
      if (!owner) throw new Error("Missing settings window")
      const chosen = await dialog.showOpenDialog(owner, { title, properties: ["openDirectory", "createDirectory"] })
      if (!chosen.canceled && chosen.filePaths[0]) {
        await scheduleMaterialsMove(data, chosen.filePaths[0])
        getStore().delete("materialsMoveError")
      }
    }
    if (action === "cancel") {
      await cancelMaterialsMove(data)
      getStore().delete("materialsMoveError")
    }
    return { directory: personalMaterialsRoot(data), pending: (await pendingMaterialsMove(data))?.target,
      error: getStore().get("materialsMoveError") }
  })

  handleRenderer("await-initialization", () => deps.awaitInitialization())
  handleRenderer("consume-initial-deep-links", (event) => deps.consumeInitialDeepLinks(event.sender))
  handleRenderer("get-default-server-url", () => deps.getDefaultServerUrl())
  handleRenderer("set-default-server-url", (_event: IpcMainInvokeEvent, url: string | null) =>
    deps.setDefaultServerUrl(url),
  )
  handleRenderer("is-first-launch-onboarding-pending", () => deps.isFirstLaunchOnboardingPending())
  handleRenderer("finish-first-launch-onboarding", (_event: IpcMainInvokeEvent, createDefaultProject: boolean) =>
    deps.finishFirstLaunchOnboarding(createDefaultProject),
  )
  handleRenderer("get-display-backend", () => deps.getDisplayBackend())
  handleRenderer("set-display-backend", (_event: IpcMainInvokeEvent, backend: string | null) =>
    deps.setDisplayBackend(backend),
  )
  handleRenderer("parse-markdown", (_event: IpcMainInvokeEvent, markdown: string) => deps.parseMarkdown(markdown))
  handleRenderer("check-app-exists", (_event: IpcMainInvokeEvent, appName: string) => deps.checkAppExists(appName))
  handleRenderer("resolve-app-path", (_event: IpcMainInvokeEvent, appName: string) => deps.resolveAppPath(appName))
  handleRenderer("updater-subscribe", (event) => {
    const id = event.sender.id
    updaterSubscriptions.set(
      id,
      deps.updater.subscribe((state) => {
        if (event.sender.isDestroyed()) return updaterSubscriptions.delete(id)
        event.sender.send("updater-state", state)
      }),
    )
    event.sender.once("destroyed", () => updaterSubscriptions.delete(id))
  })
  handleRenderer("updater-unsubscribe", (event) => updaterSubscriptions.delete(event.sender.id))
  handleRenderer("updater-check", () => deps.updater.check())
  handleRenderer("updater-cancel", () => deps.updater.cancel())
  handleRenderer("updater-set-automatic", (_, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new TypeError("Automatic update setting must be a boolean")
    return deps.updater.setAutomatic(enabled)
  })
  handleRenderer("updater-install", () => requestUpdateInstall(deps.updater))
  handleRenderer("set-background-color", (_event: IpcMainInvokeEvent, color: string) => deps.setBackgroundColor(color))
  handleRenderer("export-debug-logs", () => deps.exportDebugLogs())
  handleRenderer("record-fatal-renderer-error", (_event: IpcMainInvokeEvent, error: FatalRendererError) =>
    deps.recordFatalRendererError(error),
  )
  handleRenderer("store-get", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    try {
      const store = getStore(name)
      const value = store.get(key)
      if (value === undefined || value === null) return null
      return typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      return null
    }
  })
  handleRenderer("store-set", (_event: IpcMainInvokeEvent, name: string, key: string, value: string) => {
    getStore(name).set(key, value)
  })
  handleRenderer("store-delete", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    getStore(name).delete(key)
    removeStoreFileIfEmpty(name)
  })
  handleRenderer("store-clear", (_event: IpcMainInvokeEvent, name: string) => {
    getStore(name).clear()
    removeStoreFileIfEmpty(name)
  })
  handleRenderer("store-keys", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store)
  })
  handleRenderer("store-length", (_event: IpcMainInvokeEvent, name: string) => {
    const store = getStore(name)
    return Object.keys(store.store).length
  })

  handleRenderer(
    "open-directory-picker",
    async (_event: IpcMainInvokeEvent, opts?: { multiple?: boolean; title?: string; defaultPath?: string }) => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory", ...(opts?.multiple ? ["multiSelections" as const] : []), "createDirectory"],
        title: opts?.title ?? "Choose a folder",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return opts?.multiple ? result.filePaths : result.filePaths[0]
    },
  )

  handleRenderer(
    "open-file-picker",
    async (
      event: IpcMainInvokeEvent,
      opts?: { multiple?: boolean; title?: string; defaultPath?: string; extensions?: string[] },
    ) => {
      const result = await dialog.showOpenDialog({
        properties: ["openFile", ...(opts?.multiple ? ["multiSelections" as const] : [])],
        title: opts?.title ?? "Choose a file",
        defaultPath: opts?.defaultPath,
        filters: pickerFilters(opts?.extensions),
      })
      if (result.canceled) return null
      const files = await Promise.all(
        result.filePaths.map(async (filePath) => ({
          path: filePath,
          name: basename(filePath),
          size: (await stat(filePath)).size,
        })),
      )
      assertAttachmentBudget(files)
      const token = pickedFiles.add(event.sender.id, result.filePaths)
      return { token, files }
    },
  )

  handleRenderer("read-picked-file", async (event: IpcMainInvokeEvent, token: string, filePath: string) => {
    return pickedFiles.read(event.sender.id, token, filePath)
  })

  handleRenderer("release-picked-files", (event: IpcMainInvokeEvent, token: string) => {
    pickedFiles.release(event.sender.id, token)
  })

  handleRenderer(
    "save-file-picker",
    async (_event: IpcMainInvokeEvent, opts?: { title?: string; defaultPath?: string }) => {
      const result = await dialog.showSaveDialog({
        title: opts?.title ?? "Save file",
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return result.filePath ?? null
    },
  )

  listen("open-link", (_event: IpcMainEvent, url: string) => {
    if (!URL.canParse(url)) return
    const target = new URL(url)
    if (!["https:", "http:", "mailto:"].includes(target.protocol) || target.username || target.password) return
    void shell.openExternal(target.href).catch(() => undefined)
  })

  handleRenderer("open-path", async (_event: IpcMainInvokeEvent, path: string, app?: string) => {
    if (!app) return shell.openPath(path)
    await new Promise<void>((resolve, reject) => {
      const [cmd, args] =
        process.platform === "darwin" ? (["open", ["-a", app, path]] as const) : ([app, [path]] as const)
      execFile(cmd, args, (err) => (err ? reject(err) : resolve()))
    })
  })

  handleRenderer("read-clipboard-image", () => {
    const image = clipboard.readImage()
    if (image.isEmpty()) return null
    const buffer = Uint8Array.from(image.toPNG()).buffer
    const size = image.getSize()
    return { buffer, width: size.width, height: size.height }
  })

  handleRenderer("write-clipboard-text", (event, text: unknown) => {
    if (typeof text !== "string") throw new TypeError("Clipboard text must be a string")
    clipboard.writeText(text)
    if (clipboard.readText() !== text) throw new Error("The system clipboard did not accept the text")
  })

  listen("show-notification", (_event: IpcMainEvent, title: string, body?: string) => {
    new Notification({ title, body }).show()
  })

  handleRenderer("get-window-count", () => BrowserWindow.getAllWindows().length)

  handleRenderer("get-window-id", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) throw new Error("Window not found")
    const id = getWindowID(win)
    if (!id) throw new Error("Window ID not found")
    return id
  })

  handleRenderer("get-window-focused", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFocused() ?? false
  })

  handleRenderer("get-window-fullscreen", (event: IpcMainInvokeEvent) =>
    BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false,
  )

  handleRenderer("set-window-focus", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.focus()
  })

  handleRenderer("show-window", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.show()
  })

  listen("relaunch", () => {
    deps.relaunch()
  })

  handleRenderer("get-zoom-factor", (event: IpcMainInvokeEvent) => event.sender.getZoomFactor())
  handleRenderer("set-zoom-factor", (event: IpcMainInvokeEvent, factor: number) => {
    event.sender.setZoomFactor(factor)
  })
  handleRenderer("get-pinch-zoom-enabled", () => getPinchZoomEnabled())
  handleRenderer("set-pinch-zoom-enabled", (_event: IpcMainInvokeEvent, enabled: boolean) => {
    setPinchZoomEnabled(enabled)
  })
  handleRenderer("set-titlebar", (event: IpcMainInvokeEvent, theme: TitlebarTheme) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    setTitlebar(win, theme)
  })
  handleRenderer("run-desktop-menu-action", (event: IpcMainInvokeEvent, action: DesktopMenuAction) => {
    runDesktopMenuAction(BrowserWindow.fromWebContents(event.sender), action, {
      checkForUpdates: () => void deps.showUpdater(),
      relaunch: deps.relaunch,
    })
  })
}

export function sendMenuCommand(win: BrowserWindow, id: string) {
  win.webContents.send("menu-command", id)
}

export function sendDeepLinks(win: BrowserWindow, urls: string[]) {
  win.webContents.send("deep-link", urls)
}
