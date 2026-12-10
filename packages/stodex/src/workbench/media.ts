import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises"
import path from "node:path"
import { Workbench } from "@stodex-ai/schema/workbench"

const formats: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".heif": "image/heif", ".heic": "image/heic", ".wav": "audio/wav", ".mp3": "audio/mpeg",
}
const previewTickets = new Map<string, { directory: string; file: string; expires: number; modified: number; size: number; name: string; library?: true }>()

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
    case "audio/wav": return text.startsWith("RIFF") && text.slice(8, 12) === "WAVE"
    case "audio/mpeg": return text.startsWith("ID3") || bytes[0] === 255 && (bytes[1] & 224) === 224
    case "image/heif":
    case "image/heic": return text.slice(4, 8) === "ftyp" && /^(?:hei[cf]|he[iv][cx]|mi[fs]1|msf1)$/.test(text.slice(8, 12))
    case "video/webm": return bytes.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex"))
    default: return text.slice(4, 8) === "ftyp"
  }
}

export async function importWorkflowMedia(directory: string, name: string, body: ReadableStream<Uint8Array> | null, length: number) {
  return storeWorkflowMedia(directory, name, body, length, "upload")
}

async function storeWorkflowMedia(directory: string, name: string, body: ReadableStream<Uint8Array> | null, length: number, source: "upload" | "local") {
  const ext = path.extname(name).toLowerCase()
  const mime = formats[ext]
  if (!mime || !body) throw new Error("Choose a supported image, video or audio file")
  const kind = mime.startsWith("image/") ? "image" as const : mime.startsWith("audio/") ? "audio" as const : "video" as const
  // A local export has an authorized path and a verified file size. Bound its
  // streaming copy to that size even if the source subsequently grows.
  const max = source === "local" ? length : kind === "image" ? 64 * 1024 * 1024 : kind === "audio" ? 15_000_000 : 512 * 1024 * 1024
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
          if (bytes > max) throw new Error(source === "local" ? "The editor export changed while registering it" : "Selected media file is too large")
          if (header.length < 16) header = Buffer.concat([header, chunk.value.subarray(0, 16 - header.length)])
          await file.writeFile(chunk.value)
        }
        if (source === "local" && bytes !== length) throw new Error("The editor export changed while registering it")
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

/** A structured agent result is not proof that a media file was actually produced. */
export async function verifyWorkflowMedia(directory: string, ref: { path: string; mime: string; kind: string }) {
  const file = await projectMedia(directory, ref.path)
  if (!file.size || file.mime !== ref.mime || !file.mime.startsWith(ref.kind + "/"))
    throw new Error("The agent's media output does not match an existing project artifact")
  const bytes = Buffer.from(await Bun.file(file.file).slice(0, 16).arrayBuffer())
  if (!matchesSignature(file.mime, bytes)) throw new Error("The agent's media output has invalid file contents")
}

/** Register a real editor export without requiring an application-specific export directory. */
export async function registerWorkflowMedia(directory: string, ref: Workbench.MediaReference, authorize: (file: string) => Promise<void>) {
  const root = await realpath(directory)
  const file = path.resolve(root, ref.path)
  const relative = path.relative(root, file)
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("The agent's media output must be inside the current project")
  if (path.relative(file, await realpath(file)) !== "") throw new Error("Linked workflow media is unavailable")
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1 || !info.size || formats[path.extname(file).toLowerCase()] !== ref.mime || !ref.mime.startsWith(ref.kind + "/"))
    throw new Error("The agent's media output does not match an existing project artifact")
  await authorize(file)
  if (relative.replaceAll("\\", "/").startsWith(".stodex/workflow-media/")) {
    await verifyWorkflowMedia(root, ref)
    return { ...ref, path: relative.replaceAll("\\", "/"), bytes: info.size }
  }
  // Copy exports into the same managed storage used by generated media, so the
  // existing preview/download route and later nodes consume a durable reference.
  const result = await storeWorkflowMedia(root, path.basename(file), Bun.file(file).stream(), info.size, "local")
  const latest = await lstat(file).catch(() => undefined)
  if (!latest?.isFile() || latest.nlink !== 1 || latest.ino !== info.ino || latest.size !== info.size || latest.mtimeMs !== info.mtimeMs) {
    await unlink(path.join(root, result.path))
    throw new Error("The editor export changed while registering it")
  }
  return { ...result, name: displayName(ref.name, file) }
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

async function libraryMedia(directory: string, input: string) {
  const { checkPath } = await import("./store")
  const root = await realpath(directory)
  const file = path.resolve(root, input)
  await checkPath(root, file)
  const mime = Workbench.LibraryMediaTypes[path.extname(file).slice(1).toLowerCase()]
  const info = await lstat(file)
  if (!mime || !info.isFile() || info.nlink !== 1) throw new Error("Choose a video or audio file in this library")
  return { file, mime, size: info.size, modified: info.mtimeMs }
}

export async function previewLibraryMedia(directory: string, input: string, name?: string) {
  const media = await libraryMedia(directory, input)
  const now = Date.now()
  for (const [key, ticket] of previewTickets) if (ticket.expires <= now) previewTickets.delete(key)
  if (previewTickets.size >= 4096) previewTickets.delete(previewTickets.keys().next().value!)
  const key = randomUUID()
  previewTickets.set(key, { directory, file: media.file, size: media.size, modified: media.modified, expires: now + 3_600_000,
    name: displayName(name ?? "", media.file), library: true })
  return { url: "/web/workbench/media/play?ticket=" + key, bytes: media.size }
}

export async function playWorkflowMedia(ticket: string, range?: string, download = false) {
  const allowed = previewTickets.get(ticket)
  if (!allowed || Date.now() >= allowed.expires) {
    previewTickets.delete(ticket)
    return new Response(null, { status: 404 })
  }
  const media = allowed.library ? await libraryMedia(allowed.directory, allowed.file) : await projectMedia(allowed.directory, allowed.file)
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
