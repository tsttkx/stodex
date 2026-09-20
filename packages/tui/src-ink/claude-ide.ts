import { readdir, readFile, stat, unlink } from "node:fs/promises"
import { createConnection } from "node:net"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { getStodexConfigDirectory } from "./stodex-paths"

type LockfileJsonContent = {
  workspaceFolders?: string[]
  pid?: number
  ideName?: string
  transport?: "ws" | "sse"
  runningInWindows?: boolean
  authToken?: string
}

export type IdeLockfileInfo = {
  workspaceFolders: string[]
  port: number
  pid?: number
  ideName?: string
  useWebSocket: boolean
  runningInWindows: boolean
  authToken?: string
}

export type DetectedIDEInfo = {
  name: string
  port: number
  workspaceFolders: string[]
  url: string
  isValid: boolean
  authToken?: string
  ideRunningInWindows?: boolean
}

type DetectIDEOptions = {
  configHome?: string
  cwd?: string
  envPort?: number | null
  skipValidCheck?: boolean
  terminal?: string | null
}

const displayNames: Record<string, string> = {
  cursor: "Cursor",
  windsurf: "Windsurf",
  vscode: "VS Code",
  pycharm: "PyCharm",
  intellij: "IntelliJ IDEA",
  webstorm: "WebStorm",
  phpstorm: "PhpStorm",
  rubymine: "RubyMine",
  clion: "CLion",
  goland: "GoLand",
  rider: "Rider",
  datagrip: "DataGrip",
  appcode: "AppCode",
  dataspell: "DataSpell",
  aqua: "Aqua",
  gateway: "Gateway",
  fleet: "Fleet",
  androidstudio: "Android Studio",
}

export async function getSortedIdeLockfiles(configHome = getStodexConfigDirectory()) {
  try {
    const entries = await readdir(join(configHome, "ide"), { withFileTypes: true })
    return (await Promise.all(
      entries
        .filter((entry) => entry.name.endsWith(".lock"))
        .map(async (entry) => {
          const file = join(configHome, "ide", entry.name)
          return await stat(file).then((info) => ({ path: file, mtime: info.mtime }), () => null)
        }),
    ))
      .filter((entry): entry is { path: string; mtime: Date } => entry !== null)
      .toSorted((left, right) => right.mtime.getTime() - left.mtime.getTime())
      .map((entry) => entry.path)
  } catch {
    return []
  }
}

export async function readIdeLockfile(file: string): Promise<IdeLockfileInfo | null> {
  try {
    const content = await readFile(file, "utf8")
    const parsed: unknown = (() => {
      try {
        return JSON.parse(content)
      } catch {
        return { workspaceFolders: content.split("\n").map((line) => line.trim()) }
      }
    })()
    const filename = file.split(sep).pop()
    if (!filename || !/^\d+\.lock$/.test(filename) || !isIdeLockfile(parsed)) return null
    const port = Number(filename.slice(0, -5))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      workspaceFolders: parsed.workspaceFolders ?? [],
      port,
      pid: parsed.pid,
      ideName: parsed.ideName,
      useWebSocket: parsed.transport === "ws",
      runningInWindows: parsed.runningInWindows === true,
      authToken: parsed.authToken,
    }
  } catch {
    return null
  }
}

function isIdeLockfile(input: unknown): input is LockfileJsonContent {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  if ("workspaceFolders" in input && (!Array.isArray(input.workspaceFolders) || !input.workspaceFolders.every((folder) => typeof folder === "string"))) return false
  if ("pid" in input && (typeof input.pid !== "number" || !Number.isInteger(input.pid) || input.pid <= 0)) return false
  if ("ideName" in input && typeof input.ideName !== "string") return false
  if ("authToken" in input && typeof input.authToken !== "string") return false
  if ("transport" in input && input.transport !== "ws" && input.transport !== "sse") return false
  if ("runningInWindows" in input && typeof input.runningInWindows !== "boolean") return false
  return true
}

export async function checkIdeConnection(host: string, port: number, timeout = 500) {
  return await new Promise<boolean>((complete) => {
    const socket = createConnection({ host, port, timeout })
    socket.on("connect", () => {
      socket.destroy()
      complete(true)
    })
    socket.on("error", () => complete(false))
    socket.on("timeout", () => {
      socket.destroy()
      complete(false)
    })
  }).catch(() => false)
}

export async function cleanupStaleIdeLockfiles(configHome = getStodexConfigDirectory()) {
  for (const file of await getSortedIdeLockfiles(configHome)) {
    const lockfile = await readIdeLockfile(file)
    const host = process.env.CLAUDE_CODE_IDE_HOST_OVERRIDE ?? "127.0.0.1"
    const shouldDelete = !lockfile || (lockfile.pid ? !isProcessRunning(lockfile.pid) : !(await checkIdeConnection(host, lockfile.port)))
    if (!shouldDelete) continue
    await unlink(file).catch(() => undefined)
  }
}

export async function detectIDEs(includeInvalid: boolean, options: DetectIDEOptions = {}) {
  try {
    const cwd = (options.cwd ?? process.cwd()).normalize("NFC")
    const envPort = options.envPort === undefined
      ? process.env.CLAUDE_CODE_SSE_PORT
        ? Number.parseInt(process.env.CLAUDE_CODE_SSE_PORT, 10)
        : null
      : options.envPort
    const terminal = options.terminal === undefined ? detectTerminal() : options.terminal
    const terminalDisplayName = terminal ? displayNames[terminal.toLowerCase()] : undefined
    const supportedTerminal = Boolean(terminalDisplayName) || isEnvTruthy(process.env.FORCE_CODE_TERMINAL)
    const lockfiles = await getSortedIdeLockfiles(options.configHome)
    const lockfileInfos = await Promise.all(lockfiles.map(readIdeLockfile))
    let ancestorPids: Promise<Set<number>> | undefined
    const getAncestors = () => {
      ancestorPids ??= getAncestorPids()
      return ancestorPids
    }
    const detected = (
      await Promise.all(
        lockfileInfos.flatMap((lockfile): Array<Promise<DetectedIDEInfo | null>> => {
          if (!lockfile) return []
          const isValid = options.skipValidCheck ?? isEnvTruthy(process.env.CLAUDE_CODE_IDE_SKIP_VALID_CHECK)
            ? true
            : lockfile.port === envPort
              ? true
              : lockfile.workspaceFolders.some((folder) => isWorkspaceFolder(folder, cwd))
          if (!isValid && !includeInvalid) return []
          return [
            (async () => {
              if (supportedTerminal && lockfile.port !== envPort) {
                if (!lockfile.pid || !isProcessRunning(lockfile.pid)) return null
                if (process.ppid !== lockfile.pid && !(await getAncestors()).has(lockfile.pid)) return null
              }
              const host = process.env.CLAUDE_CODE_IDE_HOST_OVERRIDE ?? "127.0.0.1"
              return {
                name: lockfile.ideName ?? terminalDisplayName ?? "IDE",
                port: lockfile.port,
                workspaceFolders: lockfile.workspaceFolders,
                url: lockfile.useWebSocket
                  ? `ws://${host}:${lockfile.port}`
                  : `http://${host}:${lockfile.port}/sse`,
                isValid,
                authToken: lockfile.authToken,
                ideRunningInWindows: lockfile.runningInWindows,
              }
            })(),
          ]
        }),
      )
    ).filter((ide): ide is DetectedIDEInfo => ide !== null)
    if (!includeInvalid && envPort) {
      const matches = detected.filter((ide) => ide.isValid && ide.port === envPort)
      if (matches.length === 1) return matches
    }
    return detected
  } catch {
    return []
  }
}

export function formatWorkspaceFolders(folders: string[], cwd = process.cwd(), maxLength = 100) {
  if (folders.length === 0) return ""
  const foldersToShow = folders.slice(0, 2)
  const hasMore = folders.length > 2
  const availableLength = maxLength - (foldersToShow.length - 1) * 2 - (hasMore ? 3 : 0)
  const maxLengthPerPath = Math.floor(availableLength / foldersToShow.length)
  const cwdNFC = cwd.normalize("NFC")
  const result = foldersToShow
    .map((folder) => {
      const folderNFC = folder.normalize("NFC")
      const relative = folderNFC.startsWith(cwdNFC + sep) ? folderNFC.slice(cwdNFC.length + 1) : folderNFC
      if (relative.length <= maxLengthPerPath) return relative
      return `…${relative.slice(-(maxLengthPerPath - 1))}`
    })
    .join(", ")
  return hasMore ? `${result}, …` : result
}

export function ideMcpConfig(ide: DetectedIDEInfo) {
  if (!ide.url.startsWith("ws:")) {
    return { type: "remote" as const, transport: "sse" as const, url: ide.url, oauth: false as const }
  }
  return {
    type: "websocket" as const,
    url: ide.url,
    ...(ide.authToken ? { headers: { "X-Claude-Code-Ide-Authorization": ide.authToken } } : {}),
  }
}

export async function openProjectInIde(ide: DetectedIDEInfo, directory: string) {
  const name = ide.name.toLowerCase()
  if (!name.includes("vscode") && !name.includes("cursor") && !name.includes("windsurf")) return false
  const child = Bun.spawn(["code", directory], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  return (await child.exited) === 0
}

function isWorkspaceFolder(folder: string, cwd: string) {
  if (!folder) return false
  const path = relative(resolve(folder).normalize("NFC"), resolve(cwd).normalize("NFC"))
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function isProcessRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isEnvTruthy(value: string | boolean | undefined) {
  if (!value) return false
  if (typeof value === "boolean") return value
  return ["1", "true", "yes", "on"].includes(value.toLowerCase().trim())
}

export function detectTerminal() {
  if (process.env.CURSOR_TRACE_ID || process.env.VSCODE_GIT_ASKPASS_MAIN?.includes("cursor")) return "cursor"
  if (process.env.VSCODE_GIT_ASKPASS_MAIN?.includes("windsurf")) return "windsurf"
  if (process.env.TERMINAL_EMULATOR === "JetBrains-JediTerm") return "pycharm"
  if (process.env.TERM === "xterm-ghostty") return "ghostty"
  if (process.env.TERM?.includes("kitty")) return "kitty"
  return process.env.TERM_PROGRAM ?? null
}

async function getAncestorPids() {
  const command = process.platform === "win32"
    ? [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$currentPid = ${process.ppid}; $ancestors = @(); for ($i = 0; $i -lt 10; $i++) { $item = Get-CimInstance Win32_Process -Filter \"ProcessId=$currentPid\" -ErrorAction SilentlyContinue; if (-not $item -or -not $item.ParentProcessId -or $item.ParentProcessId -eq 0) { break }; $currentPid = $item.ParentProcessId; $ancestors += $currentPid }; $ancestors -join ','`,
      ]
    : [
        "sh",
        "-c",
        `pid=${process.ppid}; for i in $(seq 1 10); do ppid=$(ps -o ppid= -p $pid 2>/dev/null | tr -d ' '); if [ -z \"$ppid\" ] || [ \"$ppid\" = \"0\" ] || [ \"$ppid\" = \"1\" ]; then break; fi; echo $ppid; pid=$ppid; done`,
      ]
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", windowsHide: true })
  if ((await child.exited) !== 0) return new Set<number>()
  return new Set(
    (await new Response(child.stdout).text())
      .trim()
      .split(process.platform === "win32" ? "," : "\n")
      .map((pid) => Number.parseInt(pid, 10))
      .filter((pid) => Number.isFinite(pid)),
  )
}
