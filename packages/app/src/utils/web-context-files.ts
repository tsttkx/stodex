import type { Part, StodexClient } from "@stodex-ai/sdk/v2/client"
import { loadSessionV2Page } from "@/context/session-v2-history"
import { revertedMessageIDs, visibleRevertParts } from "./session-revert"

// Match the CLI /files sources; this is a transcript inventory, not a workspace scan.
export function webContextFiles(parts: readonly Part[], directory: string) {
  const files = [
    ...new Set(
      parts.flatMap((part) => {
        if (part.type === "file") {
          const value = part.filename ?? attachmentPath(part.url)
          return value ? [value] : []
        }
        if (
          part.type !== "tool" ||
          !["read", "edit", "write", "notebookedit"].includes(
            part.tool.toLowerCase().replaceAll("_", "").replaceAll("-", ""),
          )
        )
          return []
        return ["filePath", "file_path", "path", "notebook_path"].flatMap((key) =>
          typeof part.state.input[key] === "string" ? [part.state.input[key]] : [],
        )
      }),
    ),
  ].map((file) => relativeFile(file, directory))
  return [...new Map(files.map((file) => [fileKey(file, directory), file])).values()].toSorted((left, right) =>
    left.localeCompare(right),
  )
}

function attachmentPath(value: string) {
  if (!/^file:/i.test(value)) return
  // Native attachments are file URLs. Decode only this boundary so an encoded
  // URI and a tool's ordinary path identify the same file without changing names.
  try {
    const url = new URL(value)
    const file = decodeURIComponent(url.pathname)
    if (url.hostname && url.hostname !== "localhost") return `//${url.hostname}${file}`
    return /^\/[a-z]:\//i.test(file) ? file.slice(1) : file
  } catch {
    return value.slice("file:".length)
  }
}

export async function loadWebContextFiles(client: StodexClient, sessionID: string, signal: AbortSignal) {
  const session = await client.session.get({ sessionID }, { throwOnError: true, signal })
  const messages = new Map<string, string[]>()
  const projected = new Set<string>()
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await loadSessionV2Page(client, session.data, 200, cursor, signal)
    signal.throwIfAborted()
    // Retain filenames only; do not keep every historical tool output in memory.
    const hidden = revertedMessageIDs(
      page.items.map((item) => item.info),
      session.data.revert,
    )
    page.projectedIDs.forEach((id) => {
      projected.add(id)
      messages.delete(id)
    })
    page.items.forEach((item) => {
      if (projected.has(item.info.id) && !page.projectedIDs.has(item.info.id)) return
      messages.set(
        item.info.id,
        webContextFiles(
          hidden.has(item.info.id) ? [] : visibleRevertParts(item.parts, item.info.id, session.data.revert),
          session.data.directory,
        ),
      )
    })
    cursor = page.cursor
    if (cursor && seen.has(cursor)) throw new Error("Session history cursor did not advance.")
    if (cursor) seen.add(cursor)
  } while (cursor)
  return [
    ...new Map([...messages.values()].flat().map((file) => [fileKey(file, session.data.directory), file])).values(),
  ].toSorted((left, right) => left.localeCompare(right))
}

function fileKey(file: string, directory: string) {
  return /^[a-z]:[/\\]|^\\\\/i.test(directory) ? file.replaceAll("\\", "/").toLowerCase() : file
}

function relativeFile(file: string, directory: string) {
  const windows = /^[a-z]:[/\\]|^\\\\/i.test(directory)
  const normalized = windows ? file.replaceAll("\\", "/") : file
  if (!(windows ? /^(?:[a-z]:\/|\/)/i : /^\//).test(normalized)) return file
  const directoryPath = windows ? directory.replaceAll("\\", "/") : directory
  const prefix = (value: string) => (windows ? (/^\/\/[^/]+\/[^/]+|^[a-z]:/i.exec(value)?.[0] ?? "") : "")
  const directoryRoot = prefix(directoryPath)
  const fileRoot = prefix(normalized) || directoryRoot
  if (fileRoot.toLowerCase() !== directoryRoot.toLowerCase()) return file
  const segments = (value: string) =>
    value
      .split("/")
      .filter(Boolean)
      .reduce<string[]>((parts, part) => {
        if (part === ".") return parts
        if (part === "..") {
          parts.pop()
          return parts
        }
        parts.push(part)
        return parts
      }, [])
  const root = segments(directoryPath.slice(directoryRoot.length))
  const target = segments(normalized.slice(prefix(normalized).length))
  const common = root.findIndex((part, index) =>
    windows ? part.toLowerCase() !== target[index]?.toLowerCase() : part !== target[index],
  )
  const count = common === -1 ? root.length : common
  return (
    [...root.slice(count).map(() => ".."), ...target.slice(count)].join(windows ? "\\" : "/") || target.at(-1) || file
  )
}
