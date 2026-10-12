import type { ToolPart } from "@stodex-ai/sdk/v2"

export function webToolFiles(part: ToolPart) {
  if (!["write", "edit", "apply_patch"].includes(part.tool) || part.state.status !== "completed") return []
  const metadata = part.state.metadata
  const candidates: unknown[] = Array.isArray(metadata.files)
    ? metadata.files
    : metadata.filediff
      ? [metadata.filediff]
      : [{ ...metadata, file: metadata.filePath ?? part.state.input.filePath ?? part.state.input.path }]
  return candidates.flatMap((value) => {
    if (!value || typeof value !== "object") return []
    const record = value as Record<string, unknown>
    const file = record.file ?? record.relativePath ?? record.movePath ?? record.filePath
    if (typeof file !== "string" || !file) return []
    return [
      {
        file,
        patch:
          typeof (record.patch ?? record.diff ?? metadata.diff) === "string"
            ? String(record.patch ?? record.diff ?? metadata.diff)
            : undefined,
        before:
          typeof record.before === "string"
            ? record.before
            : part.tool === "write" && typeof record.originalFile === "string"
              ? record.originalFile
              : typeof part.state.input.oldString === "string"
                ? part.state.input.oldString
                : undefined,
        after:
          typeof record.after === "string"
            ? record.after
            : part.tool === "write" && typeof record.content === "string"
              ? record.content
              : typeof part.state.input.newString === "string"
                ? part.state.input.newString
                : typeof part.state.input.content === "string"
                  ? part.state.input.content
                  : undefined,
        additions: typeof record.additions === "number" ? record.additions : 0,
        deletions: typeof record.deletions === "number" ? record.deletions : 0,
        counted: typeof record.additions === "number" && typeof record.deletions === "number",
      },
    ]
  })
}
