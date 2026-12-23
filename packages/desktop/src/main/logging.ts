import { MainLogger } from "electron-log"
import log from "electron-log/main.js"
import { app, crashReporter, netLog, shell } from "electron"
import { mkdirSync, readFileSync } from "node:fs"
import { open, writeFile } from "node:fs/promises"
import { ZipWriter, BlobWriter, BlobReader } from "@zip.js/zip.js"
import { join } from "node:path"
import { homedir } from "node:os"
import { collectLogFiles, expireDesktopLogs, redactLogData, redactText, type LogFile } from "./log-privacy"
import { initConsoleTransport } from "./logging-console"

const MAX_LOG_AGE_DAYS = 7
const TAIL_LINES = 1000
const EXPORT_WINDOW = 24 * 60 * 60 * 1000
const MAX_EXPORT_BYTES = 32 * 1024 * 1024
const NET_LOG_SIZE = 20 * 1024 * 1024

let root = ""
let run = ""
let netLogPath: string | undefined

let logger: MainLogger
export const getLogger = () => logger

export function initLogging() {
  initRunDirectory()
  log.transports.file.maxSize = 5 * 1024 * 1024
  log.transports.file.resolvePathFn = (_vars, message) =>
    join(
      run,
      `${safeLogName(message?.scope ?? (message?.variables?.processType === "renderer" ? "renderer" : "main"))}.log`,
    )
  log.hooks.push(message => ({ ...message, data: message.data.map(value => redactLogData(value)) }))
  log.initialize({ preload: false, spyRendererConsole: true })
  initConsoleTransport(log.transports.console)
  void expireDesktopLogs(root, Date.now() - MAX_LOG_AGE_DAYS * 86400_000).catch(() => undefined)
  return (logger = log)
}

export function initCrashReporter() {
  const dir = join(app.getPath("userData"), "Crashpad")
  mkdirSync(dir, { recursive: true })
  app.setPath("crashDumps", dir)
  crashReporter.start({ uploadToServer: false, compress: true })
  write("crash", "crash reporter started", { path: dir })
}

export async function startNetLog() {
  if (process.env.STODEX_DESKTOP_NET_LOG !== "1" || netLog.currentlyLogging) return
  netLogPath = join(run, "network.netlog")
  await netLog.startLogging(netLogPath, { captureMode: "default", maxFileSize: NET_LOG_SIZE })
  write("network", "net log started", { path: netLogPath })
}

export async function exportDebugLogs() {
  const output = join(app.getPath("downloads"), `stodex-debug-${stamp()}.zip`)
  const since = Date.now() - EXPORT_WINDOW
  const files = await Promise.all([
    collectLogFiles(root, "desktop", since),
    ...serverLogRoots().map((dir, i) => collectLogFiles(dir, "server-" + (i + 1), since)),
  ])
  await writeZip(output, files.flat().sort((a, b) => b.modified - a.modified))
  shell.showItemInFolder(output)
  return output
}

export function write(
  name: string,
  message: string,
  extra?: Record<string, unknown>,
  level: "info" | "warn" | "error" = "info",
) {
  if (!run) return
  const scoped = log.scope(safeLogName(name))
  if (extra !== undefined) {
    scoped[level](message, extra)
    return
  }
  scoped[level](message)
}

export function tail(): string {
  try {
    const path = log.transports.file.getFile().path
    const contents = readFileSync(path, "utf8")
    const lines = contents.split("\n")
    return lines.slice(Math.max(0, lines.length - TAIL_LINES)).join("\n")
  } catch {
    return ""
  }
}

function initRunDirectory() {
  root = join(app.getPath("userData"), "logs")
  run = join(root, stamp())
  mkdirSync(run, { recursive: true })
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
}

function safeLogName(name: string) {
  return name.replace(/[^a-z0-9_.-]/gi, "_") || "main"
}

function manifest() {
  return {
    generated: new Date().toISOString(),
    version: app.getVersion(),
    name: app.getName(),
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    versions: process.versions,
    uptime: process.uptime(),
  }
}

function serverLogRoots() {
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return [...new Set([join(xdgData, "stodex", "log"), join(app.getPath("userData"), "stodex", "log")])]
}

// Network captures and memory dumps can contain private data. Only export
// recent, bounded text logs, including redaction for logs from earlier versions.
async function writeZip(output: string, entries: LogFile[]) {
  const writer = new ZipWriter(new BlobWriter("application/zip"))
  const add = (name: string, content: string) => writer.add(name, new BlobReader(new Blob([content])))
  await add("manifest.json", JSON.stringify(manifest(), null, 2))
  let remaining = MAX_EXPORT_BYTES
  for (const entry of entries) {
    if (entry.size > remaining) continue
    const file = await open(entry.path, "r").catch(() => undefined)
    if (!file) continue
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1 || info.size !== entry.size || info.mtimeMs !== entry.modified ||
        info.dev !== entry.device || info.ino !== entry.inode || info.ctimeMs !== entry.changed) continue
      const bytes = Buffer.alloc(info.size)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== bytes.length) continue
      await add(entry.name, redactText(bytes.toString("utf8")))
      remaining -= bytesRead
    } finally {
      await file.close()
    }
  }
  const zip = await writer.close()
  await writeFile(output, Buffer.from(await zip.arrayBuffer()), { flag: "wx", mode: 0o600 })
}
