import { open, stat } from "node:fs/promises"
import path from "node:path"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MemoryAge } from "@/memory/age"
import { MemoryPaths } from "@/memory/paths"
import { MemoryScan } from "@/memory/scan"

export interface Relevant {
  path: string
  mtimeMs: number
}

export interface Surfaced extends Relevant {
  content: string
  header: string
  limit?: number
}

export const MAX_MEMORY_LINES = 200
export const MAX_MEMORY_BYTES = 4096
export const MAX_SESSION_BYTES = 60 * 1024

export const SELECT_SYSTEM_PROMPT = `You are selecting memories that will be useful to Claude Code as it processes a user's query. You will be given the user's query and a list of available memory files with their filenames and descriptions.

Return a list of filenames for the memories that will clearly be useful to Claude Code as it processes the user's query (up to 5). Only include memories that you are certain will be helpful based on their name and description.
- If you are unsure if a memory will be useful in processing the user's query, then do not include it in your list. Be selective and discerning.
- If there are no memories in the list that would clearly be useful, feel free to return an empty list.
- If a list of recently-used tools is provided, do not select memories that are usage reference or API documentation for those tools (Claude Code is already exercising them). DO still select memories containing warnings, gotchas, or known issues about those tools — active use is exactly when those matter.
`

export function request(query: string, memories: MemoryScan.Header[], recentTools: readonly string[]) {
  const tools = recentTools.length ? `\n\nRecently used tools: ${recentTools.join(", ")}` : ""
  return `Query: ${query}\n\nAvailable memories:\n${MemoryScan.manifest(memories)}${tools}`
}

export function selected(raw: string, memories: MemoryScan.Header[]) {
  const parsed = parse(raw)
  const valid = new Map(memories.map((memory) => [memory.filename, memory]))
  return parsed
    .map((filename) => valid.get(filename))
    .filter((memory): memory is MemoryScan.Header => memory !== undefined)
    .slice(0, 5)
    .map((memory) => ({ path: memory.filePath, mtimeMs: memory.mtimeMs }))
}

export async function read(selected: Relevant[], signal?: AbortSignal) {
  const results = await Promise.all(
    selected.map(async (memory): Promise<Surfaced | null> => {
      try {
        signal?.throwIfAborted()
        const size = (await stat(memory.path)).size
        const descriptor = await open(memory.path, "r")
        const buffer = Buffer.alloc(Math.min(size, MAX_MEMORY_BYTES + 1))
        const read = await descriptor.read(buffer, 0, buffer.length, 0).finally(() => descriptor.close())
        signal?.throwIfAborted()
        const byteTruncated = size > MAX_MEMORY_BYTES
        const safe = truncateUtf8(buffer.subarray(0, read.bytesRead), MAX_MEMORY_BYTES)
        const lines = safe.split("\n")
        const lineTruncated = lines.length > MAX_MEMORY_LINES
        const lineCount = Math.min(lines.length, MAX_MEMORY_LINES)
        const content = lines.slice(0, MAX_MEMORY_LINES).join("\n")
        const truncated = byteTruncated || lineTruncated
        return {
          ...memory,
          content: truncated
            ? content +
              `\n\n> This memory file was truncated (${byteTruncated ? `${MAX_MEMORY_BYTES} byte limit` : `first ${MAX_MEMORY_LINES} lines`}). Use the Read tool to view the complete file at: ${memory.path}`
            : content,
          header: header(memory.path, memory.mtimeMs),
          limit: truncated ? lineCount : undefined,
        }
      } catch {
        return null
      }
    }),
  )
  return results.filter((result): result is Surfaced => result !== null)
}

export function header(path: string, mtimeMs: number) {
  const staleness = MemoryAge.freshnessText(mtimeMs)
  if (staleness) return `${staleness}\n\nMemory: ${path}:`
  return `Memory (saved ${MemoryAge.display(mtimeMs)}): ${path}:`
}

export function reminder(memory: Surfaced) {
  return `<system-reminder>\n${memory.header}\n\n${memory.content}\n</system-reminder>`
}

export function collectSurfaced(messages: SessionV1.WithParts[]) {
  const paths = new Set<string>()
  const totalBytes = messages.reduce((total, message) =>
    total +
    message.parts.reduce((partTotal, part) => {
      if (part.type !== "text") return partTotal
      const memoryPath = part.metadata?.["memoryRelevantPath"]
      if (typeof memoryPath !== "string") return partTotal
      paths.add(memoryPath)
      const bytes = part.metadata?.["memoryRelevantBytes"]
      return partTotal + (typeof bytes === "number" ? bytes : part.text.length)
    }, 0), 0)
  return { paths, totalBytes }
}

export function contextPaths(messages: SessionV1.WithParts[], memoryDir: string, directory: string) {
  return new Set(
    messages.flatMap((message) =>
      message.parts.flatMap((part) => {
        if (part.type !== "tool" || part.state.status !== "completed") return []
        if (!['read', 'write', 'edit'].includes(part.tool)) return []
        const target = toolPath(part.state.input)
        if (!target) return []
        const absolute = path.isAbsolute(target) ? target : path.resolve(directory, target)
        return MemoryPaths.contains(memoryDir, absolute) ? [absolute] : []
      }),
    ),
  )
}

export function recentSuccessfulTools(messages: SessionV1.WithParts[], userID: string) {
  const start = messages.findIndex((message) => message.info.id === userID)
  const succeeded = new Set<string>()
  const failed = new Set<string>()
  for (const message of messages.slice(start < 0 ? 0 : start + 1)) {
    for (const part of message.parts) {
      if (part.type !== "tool") continue
      if (part.state.status === "completed") succeeded.add(part.tool)
      if (part.state.status === "error") failed.add(part.tool)
    }
  }
  return [...succeeded].filter((tool) => !failed.has(tool))
}

function parse(raw: string) {
  const object = raw.match(/\{[\s\S]*\}/)?.[0]
  if (!object) return []
  try {
    const value: unknown = JSON.parse(object)
    if (typeof value !== "object" || value === null || !("selected_memories" in value)) return []
    const selected = value.selected_memories
    if (!Array.isArray(selected)) return []
    return selected.filter((item): item is string => typeof item === "string")
  } catch {
    return []
  }
}

function truncateUtf8(buffer: Buffer, maxBytes: number) {
  if (buffer.length <= maxBytes) return buffer.toString("utf8")
  let end = maxBytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--
  return buffer.subarray(0, end).toString("utf8")
}

function toolPath(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if ("filePath" in input && typeof input.filePath === "string") return input.filePath
  if ("file_path" in input && typeof input.file_path === "string") return input.file_path
}

export * as MemoryRelevance from "./relevance"
