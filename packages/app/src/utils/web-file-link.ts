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

export function previewMime(path: string, mime?: string) {
  if (fileExtension(path) === "pdf") return "application/pdf"
  if (mime?.startsWith("image/") && mime !== "image/svg+xml") return mime
  return "text/plain;charset=utf-8"
}
