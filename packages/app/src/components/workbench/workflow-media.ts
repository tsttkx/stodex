import type { ServerConnection } from "@/context/server"
import type { Workbench } from "@stodex-ai/schema/workbench"
import { authTokenFromCredentials } from "@/utils/server"

export type WorkflowMedia = Workbench.MediaReference

const formats = {
  image: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic", "image/heif"],
  audio: ["audio/mpeg", "audio/wav", "audio/x-wav"],
  video: ["video/mp4", "video/webm", "video/quicktime"],
}

export function acceptsMedia(kind: WorkflowMedia["kind"], file: File) {
  if (formats[kind].includes(file.type)) return true
  if (file.type && file.type !== "application/octet-stream") return false
  return (kind === "image" ? /\.(png|jpe?g|webp|gif|heic|heif)$/i : kind === "audio" ? /\.(mp3|wav)$/i : /\.(mp4|webm|mov)$/i).test(file.name)
}

export function isWorkflowMedia(value: unknown): value is WorkflowMedia {
  if (!value || typeof value !== "object") return false
  return "kind" in value && (value.kind === "image" || value.kind === "video" || value.kind === "audio")
    && "mime" in value && typeof value.mime === "string" && formats[value.kind].includes(value.mime)
    && "name" in value && typeof value.name === "string"
    && "path" in value && typeof value.path === "string" && !!value.path
    && !/^(?:[a-z][\w+.-]*:|[/\\])/i.test(value.path) && !value.path.split(/[/\\]/).includes("..")
}

export function resultMedia(value: unknown) {
  return mediaResults(value).files
}

export function mediaResults(value: unknown) {
  const files = new Map<string, WorkflowMedia>()
  const failures = new Map<string, { index: number; message: string }>()
  const visit = (item: unknown) => {
    if (isWorkflowMedia(item)) {
      files.set(item.path, item)
      if ("images" in item && Array.isArray(item.images)) {
        item.images.forEach(visit)
        if ("errors" in item && Array.isArray(item.errors)) for (const error of item.errors) {
          if (error && Number.isInteger(error.index) && error.index >= 0 && typeof error.message === "string")
            failures.set(item.path + ":" + error.index, { index: error.index, message: error.message })
        }
      }
      return
    }
    if (item && typeof item === "object") Object.values(item).forEach(visit)
  }
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    try {
      visit(JSON.parse(value))
    } catch {
      // A truncated trace or a plain text response can start like JSON.
    }
  } else {
    visit(value)
  }
  return { files, failures: [...failures.values()] }
}

export async function requestWorkflowMedia(server: ServerConnection.HttpBase, directory: string, source: File | WorkflowMedia, signal: AbortSignal) {
  const upload = !("kind" in source)
  const url = new URL(server.url)
  url.pathname = url.pathname.replace(/\/+$/, "") + "/web/workbench/media" + (upload ? "" : "/preview")
  url.search = ""
  url.searchParams.set("name", source.name)
  if (!upload) url.searchParams.set("path", source.path)
  const headers = new Headers({ "x-stodex-directory": encodeURIComponent(directory) })
  if (server.password) headers.set("authorization", "Basic " + authTokenFromCredentials({ username: server.username, password: server.password }))
  if (upload) headers.set("content-type", "application/octet-stream")
  const res = await fetch(url, { method: "POST", headers, body: upload ? source : undefined, credentials: "omit", redirect: "error", signal })
  if (!res.ok) {
    const detail = await res.text()
    throw new Error(detail || `HTTP ${res.status}`)
  }
  const data: unknown = await res.json()
  return data
}

export function workflowPreviewURL(server: string, response: unknown) {
  if (!response || typeof response !== "object" || !("url" in response) || typeof response.url !== "string") return
  const base = new URL(server)
  const path = base.pathname.replace(/\/+$/, "") + "/web/workbench/media/play"
  const url = new URL(response.url, base)
  if (url.origin !== base.origin || url.username || url.password || !url.searchParams.get("ticket")) return
  if (url.pathname === "/web/workbench/media/play") url.pathname = path
  if (url.pathname === path) return url.href
}

export async function downloadWorkflowMedia(server: ServerConnection.HttpBase, directory: string, asset: WorkflowMedia, signal: AbortSignal) {
  // A result can stay open longer than its preview ticket is valid.
  const ticket = await requestWorkflowMedia(server, directory, asset, signal)
  const source = workflowPreviewURL(server.url, ticket)
  if (!source) throw new Error("Invalid workflow media ticket")
  const url = new URL(source)
  url.searchParams.set("download", "1")
  const response = await fetch(url, { credentials: "omit", redirect: "error", signal })
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
  if (!type || !formats[asset.kind].includes(type)) throw new Error("Unexpected workflow media type")
  return response.blob()
}
