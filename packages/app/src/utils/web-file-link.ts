import { decodeFilePath } from "@/context/file/path"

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

export function previewMime(path: string, mime?: string) {
  if (fileExtension(path) === "pdf") return "application/pdf"
  if (mime?.startsWith("image/") && mime !== "image/svg+xml") return mime
  return "text/plain;charset=utf-8"
}
