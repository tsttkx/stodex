import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises"
import { join, relative } from "node:path"

const secretKey = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|passwd|secret|access[-_]?token|refresh[-_]?token|token|ticket|stodex_server_password|client[-_]?secret)$/i

export function redactText(value: string) {
  return value
    .replace(/((?:https?|wss?):\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:basic\s+|bearer\s+)?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/(\b(?:set-)?cookie["']?\s*[:=]\s*["']?)[^\r\n"']*/gi, "$1[redacted]")
    .replace(/(\b(?:x-api-key|api[-_]?key|password|passwd|secret|access[-_]?token|refresh[-_]?token|token|ticket|STODEX_SERVER_PASSWORD|client[-_]?secret|x-amz-signature)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&"'#,;}]+)/gi, '$1"[redacted]"')
    .replace(/\b(Bearer|Basic)\s+[a-z\d+._~/-]{8,}=*/gi, "$1 [redacted]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[a-z\d]{20,}|github_pat_[\w]{20,})\b/gi, "[redacted]")
}

export function redactLogData(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactText(value)
  if (typeof value !== "object" || !value) return value
  if (value instanceof Error) return redactText(value.stack ?? value.message)
  if (seen.has(value)) return "[omitted]"
  seen.add(value)
  if (depth >= 6 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[omitted]"
  if (Array.isArray(value)) return value.slice(0, 100).map(item => redactLogData(item, depth + 1, seen))
  return Object.fromEntries(Object.keys(value).slice(0, 100).map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (secretKey.test(key)) return [key, "[redacted]"]
    return [key, field && "value" in field ? redactLogData(field.value, depth + 1, seen) : "[omitted]"]
  }))
}

export type LogFile = { name: string; path: string; size: number; modified: number; inode: number; device: number; changed: number }

export async function collectLogFiles(root: string, prefix: string, since: number) {
  const files: LogFile[] = []
  const base = await lstat(root).catch(() => undefined)
  if (!base?.isDirectory() || base.isSymbolicLink()) return files
  const visit = async (dir: string, depth: number) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isSymbolicLink() || /[\\/:]/.test(entry.name)) continue
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 6) await visit(file, depth + 1)
        continue
      }
      if (!entry.isFile() || !/\.log(?:\.\d+)?$/i.test(entry.name)) continue
      const info = await lstat(file).catch(() => undefined)
      if (!info?.isFile() || info.nlink !== 1 || info.mtimeMs < since || info.size > 10 * 1024 * 1024) continue
      const canonical = await realpath(file).catch(() => undefined)
      if (!canonical || relative(file, canonical)) continue
      files.push({ name: join(prefix, relative(root, file)).replace(/\\/g, "/"), path: file, size: info.size, modified: info.mtimeMs, inode: info.ino, device: info.dev, changed: info.ctimeMs })
    }
  }
  await visit(root, 0)
  return files
}

// A folder timestamp is not evidence that every file in it is disposable.
export async function expireDesktopLogs(root: string, cutoff: number) {
  const base = await lstat(root)
  if (!base.isDirectory() || base.isSymbolicLink() || relative(root, await realpath(root))) return
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^\d{8}T\d{6}$/.test(entry.name)) continue
    const dir = join(root, entry.name)
    const info = await lstat(dir).catch(() => undefined)
    if (!info?.isDirectory() || info.isSymbolicLink() || info.mtimeMs >= cutoff) continue
    const logs = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const log of logs) {
      if (!log.isFile() || !/(?:\.log(?:\.\d+)?|^network\.netlog)$/i.test(log.name)) continue
      const file = join(dir, log.name)
      const target = await realpath(file).catch(() => undefined)
      if (!target || relative(file, target)) continue
      const current = await lstat(file).catch(() => undefined)
      if (!current?.isFile() || current.nlink !== 1 || current.mtimeMs >= cutoff) continue
      await unlink(file).catch(() => undefined)
    }
    await rmdir(dir).catch(() => undefined)
  }
}
