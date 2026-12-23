import { decodeFilePath } from "@/context/file/path"
import { Workbench } from "@stodex-ai/schema/workbench"
import type { Part } from "@stodex-ai/sdk/v2"
import { libraryItemID } from "@stodex-ai/session-ui/message-file"

export function personalLibraryLocation(url: string) {
  const id = libraryItemID(url)
  if (!id) return
  return {
    activity: url.startsWith("stodex://open-experience?") ? "experience" : "library",
    workbenchItem: id, workbenchTable: undefined,
    workbenchDirectory: undefined, workbenchCreate: undefined, libraryLocal: undefined,
  }
}

export function recordedFilePaths(parts: readonly Part[]) {
  return parts.flatMap((part) => {
    if (part.type !== "tool" || part.state.status !== "completed") return []
    const input = part.state.input
    const paths = [input.path, input.filePath, input.file_path].filter(
      (path): path is string => typeof path === "string",
    )
    // Older shell-based deliveries have no file metadata. Reuse only literal,
    // quoted absolute paths from completed commands; never evaluate shell text.
    if (part.tool === "bash" && typeof input.command === "string") {
      for (const match of input.command.matchAll(/(["'])((?:[a-z]:[\\/]|\/)[^\r\n"']+)\1/gi)) {
        if (!/[$`]/.test(match[2]!)) paths.push(match[2]!)
      }
    }
    return paths
  })
}

export function localFileLink(href: string, directory: string) {
  if (!href || /[\u0000-\u001f]/.test(href) || href.startsWith("#")) return
  const target = decodeFilePath(href.replace(/[?#].*$/, "")).replace(/\\/g, "/")
  const local = target.replace(/^file:\/\//i, "").replace(/^\/([a-z]:\/)/i, "$1")
  if (/[\u0000-\u001f]/.test(local)) return
  if (/^[a-z][a-z\d+.-]*:/i.test(local) && !/^[a-z]:\//i.test(local)) return
  if (local.startsWith("//")) return
  const root = directory.replace(/\\/g, "/").replace(/\/$/, "")
  const windows = /^[a-z]:\//i.test(root)
  const absolute = /^(?:\/|[a-z]:\/)/i.test(local)
  const inside = windows ? local.toLowerCase().startsWith(`${root.toLowerCase()}/`) : local.startsWith(`${root}/`)
  if (absolute && !inside) return
  const relative = absolute ? local.slice(root.length + 1) : local.replace(/^\.\//, "")
  if (!relative || relative.split("/").some((part) => part === ".." || part === "")) return
  if (!/\.[a-z\d]{1,12}$/i.test(relative)) return
  return relative
}

export function fileExtension(path: string) {
  return path.split(".").at(-1)?.toLowerCase() ?? ""
}

export function sourceFile(path: string) {
  return /\.(?:[cm]?jsx?|tsx?|py|jsonc?|ya?ml|toml|xml|svg|css|scss|less|sh|ps1|bat|cmd|c|cc|cpp|h|hpp|rs|go|java|sql|vue|svelte|tex)$/i.test(
    path,
  )
}

// Only use paths already recorded by this session. A basename alone must never
// guess a directory outside the project, or choose between duplicate filenames.
export function knownFileLink(text: string, paths: readonly string[], directory: string) {
  const literal = text.replace(/\\/g, "/")
  const target =
    localFileLink(text, directory) ??
    (/^(?:[a-z]:\/|\/)[^\u0000-\u001f]+\.[a-z\d]{1,12}$/i.test(literal) &&
    !literal.startsWith("//") &&
    !literal.split("/").includes("..")
      ? literal
      : undefined)
  if (!target) return
  const windows = /^[a-z]:/i.test(directory)
  const canonical = (value: string) => (windows ? value.toLowerCase() : value)
  const matches = new Map<string, string>()
  for (const input of paths) {
    const path = input.replace(/\\/g, "/")
    if (/[\u0000-\u001f]/.test(path) || path.split("/").includes("..") || path.startsWith("//")) continue
    const relative = localFileLink(path, directory)
    if (!relative && !/^(?:[a-z]:\/|\/)[^\u0000-\u001f]+\.[a-z\d]{1,12}$/i.test(path)) continue
    if (
      canonical(relative ?? path) !== canonical(target) &&
      (target.includes("/") || canonical(path.split("/").at(-1)!) !== canonical(target))
    )
      continue
    matches.set(canonical(relative ?? path), relative ?? path)
  }
  return matches.size === 1 ? [...matches.values()][0] : undefined
}

// Document links are relative to the document, but must stay inside its workspace.
export function previewFileLink(href: string, document: string, directory: string) {
  if (document.startsWith("__attachments__/")) return
  const target = decodeFilePath(href.replace(/[?#].*$/, "")).replace(/\\/g, "/")
  if (!target || /[\u0000-\u001f]/.test(target)) return
  if (/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(target)) return localFileLink(href, directory)
  const parts = document.replace(/\\/g, "/").split("/").slice(0, -1)
  for (const part of target.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      if (!parts.length) return
      parts.pop()
      continue
    }
    parts.push(part)
  }
  // Encode again because localFileLink owns decoding, including literal percent signs.
  return localFileLink(parts.map(encodeURIComponent).join("/"), directory)
}

export function previewImageSource(content: { content: string; encoding?: "base64"; mimeType?: string }) {
  if (!content.mimeType?.startsWith("image/") || content.mimeType === "image/svg+xml") return
  if (content.encoding !== "base64") return
  // The Web shell permits data images, while blob images are blocked by its CSP.
  return `data:${content.mimeType};base64,${content.content}`
}

const mediaTypes = new Map(Object.entries(Workbench.LibraryMediaTypes))

export function previewMediaMime(path: string) {
  return mediaTypes.get(fileExtension(path))
}

// Uint8Array.from(string, map) first materializes one entry per character.
// On long video files that intermediate array can exceed the renderer heap.
export function previewBytes(base64: string) {
  const native = Uint8Array as Uint8ArrayConstructor & { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }
  if (native.fromBase64) return native.fromBase64(base64)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function previewMime(path: string, mime?: string) {
  if (fileExtension(path) === "pdf") return "application/pdf"
  const media = previewMediaMime(path)
  if (media) return media
  if (mime?.startsWith("image/") && mime !== "image/svg+xml") return mime
  return "text/plain;charset=utf-8"
}
