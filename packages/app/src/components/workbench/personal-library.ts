import { queryOptions } from "@tanstack/solid-query"
import type { ServerSDK } from "@/context/server-sdk"
import { previewMediaMime } from "@/utils/web-file-link"
import { Workbench } from "@stodex-ai/schema/workbench"
import type { ServerConnection } from "@/context/server"
import { authTokenFromCredentials } from "@/utils/server"

export function libraryMediaType(path: string) {
  if (!path.includes(".")) return
  if (/\.(srt|ass|vtt)$/i.test(path)) return "subtitles"
  const mime = previewMediaMime(path)
  if (mime?.startsWith("video/")) return "video"
  if (mime?.startsWith("audio/")) return "audio"
}

export function libraryUploadLimit(name: string) {
  const type = libraryMediaType(name)
  return (type === "video" || type === "audio" ? Workbench.LibraryMediaMaxBytes : Workbench.LibraryDocumentMaxBytes) / 1024 / 1024
}

export function exceedsLibraryLimit(name: string, size: number) {
  return size > libraryUploadLimit(name) * 1024 * 1024
}

export async function uploadLibraryBlob(server: ServerConnection.HttpBase, directory: string, blob: Blob,
  input: Omit<Workbench.LibraryUpload, "base64">, signal: AbortSignal) {
  const url = new URL(server.url)
  url.pathname = url.pathname.replace(/\/+$/, "") + "/web/workbench/library/stream"
  url.search = ""
  for (const [key, value] of Object.entries(input)) if (value !== undefined && value !== null && value !== false) url.searchParams.set(key, String(value))
  const headers = new Headers({ "x-stodex-directory": encodeURIComponent(directory), "content-type": "application/octet-stream" })
  if (server.password) headers.set("authorization", "Basic " + authTokenFromCredentials({ username: server.username, password: server.password }))
  const response = await fetch(url, { method: "POST", headers, body: blob, signal, credentials: "omit", redirect: "error" })
  if (!response.ok) throw new Error(await response.text())
  return { data: await response.json() as unknown }
}

export const personalLibraryQuery = (sdk: ServerSDK) => queryOptions({
  queryKey: [sdk.scope, "personal-library"],
  queryFn: async ({ signal }) => (await sdk.createClient({}).workbench.initializeLibrary(
    { importProject: false }, { signal, throwOnError: true },
  )).data.directory,
  staleTime: Infinity,
  retry: false,
})

export const readLibraryUploadBytes = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "")
  reader.onerror = () => reject(reader.error)
  reader.onabort = () => reject(new DOMException("File reading was aborted", "AbortError"))
  reader.readAsDataURL(blob)
})
