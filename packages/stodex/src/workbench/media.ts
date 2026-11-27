import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises"
import path from "node:path"

const formats: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
}
const previewTickets = new Map<string, { directory: string; file: string; expires: number; modified: number; size: number; name: string }>()

function displayName(name: string, fallback: string) {
  const value = path.win32.basename(name).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, "").trim()
  return value && value.length <= 180 && formats[path.extname(value).toLowerCase()] === formats[path.extname(fallback).toLowerCase()] ? value : path.basename(fallback)
}

export async function workflowMediaDirectory(directory: string) {
  const project = await realpath(directory)
  const config = path.join(project, ".stodex")
  const folder = path.join(config, "workflow-media")
  for (const entry of [config, folder]) {
    await mkdir(entry).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e })
    if ((await lstat(entry)).isSymbolicLink() || path.relative(entry, await realpath(entry)) !== "")
      throw new Error("Workflow media directory must be inside the project")
  }
  return folder
}

function matchesSignature(mime: string, bytes: Buffer) {
  const text = bytes.toString("latin1")
  switch (mime) {
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    case "image/jpeg": return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    case "image/gif": return text.startsWith("GIF87a") || text.startsWith("GIF89a")
    case "image/webp": return text.startsWith("RIFF") && text.slice(8, 12) === "WEBP"
    case "video/webm": return bytes.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex"))
    default: return text.slice(4, 8) === "ftyp"
  }
}

export async function importWorkflowMedia(directory: string, name: string, body: ReadableStream<Uint8Array> | null, length: number) {
  const ext = path.extname(name).toLowerCase()
  const mime = formats[ext]
  if (!mime || !body) throw new Error("Choose a supported image or video file")
  const kind = mime.startsWith("image/") ? "image" as const : "video" as const
  const max = kind === "image" ? 25_000_000 : 512 * 1024 * 1024
  if (length > max) throw new Error("Selected media file is too large")
  const folder = await workflowMediaDirectory(directory)
  const id = randomUUID()
  const temp = path.join(folder, id + ".part")
  const filename = id + ext
  const file = await open(temp, "wx", 0o600)
  let bytes = 0
  try {
    try {
      const reader = body.getReader()
      let header = Buffer.alloc(0)
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          bytes += chunk.value.byteLength
          if (bytes > max) throw new Error("Selected media file is too large")
          if (header.length < 16) header = Buffer.concat([header, chunk.value.subarray(0, 16 - header.length)])
          await file.writeFile(chunk.value)
        }
        if (!matchesSignature(mime, header)) throw new Error("File contents do not match the selected media format")
      } catch (error) {
        await reader.cancel().catch(() => {})
        throw error
      }
    } finally {
      await file.close()
    }
    await link(temp, path.join(folder, filename))
    return { kind, name: displayName(name, filename), mime, bytes, path: ".stodex/workflow-media/" + filename }
  } finally {
    await unlink(temp)
  }
}

export async function projectMedia(directory: string, input: string) {
  const project = await realpath(directory)
  const folder = path.join(project, ".stodex", "workflow-media")
  const file = path.resolve(project, input)
  const relative = path.relative(folder, file)
  if (!relative || relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative) || !formats[path.extname(file).toLowerCase()])
    throw new Error("Choose a workflow media artifact from this project")
  const resolved = await realpath(file)
  if (path.relative(file, resolved) !== "") throw new Error("Linked workflow media is unavailable")
  const info = await lstat(resolved)
  if (!info.isFile() || info.nlink !== 1) throw new Error("Workflow media file is unavailable")
  return { file: resolved, size: info.size, modified: info.mtimeMs, mime: formats[path.extname(file).toLowerCase()] }
}

export async function previewWorkflowMedia(directory: string, input: string, name?: string) {
  const media = await projectMedia(directory, input)
  const now = Date.now()
  for (const [key, ticket] of previewTickets) if (ticket.expires <= now) previewTickets.delete(key)
  if (previewTickets.size >= 4096) previewTickets.delete(previewTickets.keys().next().value!)
  const key = randomUUID()
  previewTickets.set(key, { directory, file: media.file, size: media.size, modified: media.modified, expires: now + 3_600_000,
    name: displayName(name ?? "", media.file) })
  return { url: "/web/workbench/media/play?ticket=" + key }
}

export async function playWorkflowMedia(ticket: string, range?: string, download = false) {
  const allowed = previewTickets.get(ticket)
  if (!allowed || Date.now() >= allowed.expires) {
    previewTickets.delete(ticket)
    return new Response(null, { status: 404 })
  }
  const media = await projectMedia(allowed.directory, allowed.file)
  if (media.size !== allowed.size || media.modified !== allowed.modified) return new Response(null, { status: 404 })
  const headers = {
    "accept-ranges": "bytes", "content-type": media.mime, "x-content-type-options": "nosniff",
    "cache-control": "private, no-store", "referrer-policy": "no-referrer",
    ...(download ? { "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(allowed.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16)) } : {}),
  }
  const blob = Bun.file(media.file)
  if (!range) return new Response(blob, { headers: { ...headers, "content-length": String(media.size) } })
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  const start = match?.[1] ? Number(match[1]) : Math.max(0, media.size - Number(match?.[2]))
  const end = match?.[1] && match[2] ? Math.min(Number(match[2]), media.size - 1) : media.size - 1
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= media.size)
    return new Response(null, { status: 416, headers: { "content-range": "bytes */" + media.size } })
  return new Response(blob.slice(start, end + 1), { status: 206, headers: { ...headers,
    "content-range": "bytes " + start + "-" + end + "/" + media.size, "content-length": String(end - start + 1) } })
}
