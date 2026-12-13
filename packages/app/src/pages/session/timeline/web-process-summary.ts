import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webActivityKind, webAgentActivity, webComputerStep, webToolOperation } from "@/utils/web-activity"
import { webToolFileKey, webToolFiles } from "./web-tool-files"

export function webProcessSummary(tools: ToolPart[], directory: string) {
  const counts = new Map<string, number>()
  const operations = new Map<string, NonNullable<ReturnType<typeof webToolOperation>>>()
  const reads = new Set<string>()
  const edits = new Set<string>()
  let failed = 0
  let cancelled = 0
  const add = (kind: string) => counts.set(kind, (counts.get(kind) ?? 0) + 1)
  for (const part of tools) {
    const state = part.state
    if (state.status === "error") {
      if (state.metadata?.interrupted === true || state.metadata?.cancelled === true) cancelled++
      else failed++
      continue
    }
    if (state.status !== "completed" || webAgentActivity(part)) continue
    if (part.tool === "read") {
      const display = state.metadata.display
      const record = display && typeof display === "object" ? display : undefined
      const file = record && "path" in record && typeof record.path === "string"
        ? record.path : state.input.filePath ?? state.input.path ?? state.metadata.filePath
      if ((record && "type" in record && record.type === "directory") || state.metadata.type === "directory")
        add("directories")
      else if (typeof file === "string" && file.trim()) {
        reads.add(webToolFileKey(file, directory))
        counts.set("files", reads.size)
      } else add("read")
      continue
    }
    if (["write", "edit", "apply_patch"].includes(part.tool)) {
      const files = webToolFiles(part)
      if (!files.length) {
        add(part.tool)
        continue
      }
      for (const file of files) edits.add(webToolFileKey(file.file, directory))
      counts.set("edits", edits.size)
      continue
    }
    const operation = webToolOperation(part.tool, state.input)
    if (operation) operations.set(operation, operation)
    add(operation ?? (webComputerStep(part) ? "computer"
      : part.tool === "bash" ? "commands"
      : part.tool === "list" ? "directories"
      : part.tool === "glob" || part.tool === "grep" ? "searches"
      : webActivityKind(part.tool) === "preview" ? "browser"
      : part.tool))
  }
  return { counts, operations, failed, cancelled }
}
