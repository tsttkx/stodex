import type { ToolPart } from "@stodex-ai/sdk/v2"

export function webToolAttachments(part: ToolPart) {
  if (part.state.status !== "completed") return []
  const files: unknown[] = [
    ...(part.state.attachments ?? []),
    ...(Array.isArray(part.state.metadata.contentFiles) ? part.state.metadata.contentFiles : []),
  ]
  const seen = new Set<string>()
  return files.flatMap((file) => {
    if (!file || typeof file !== "object") return []
    const value = file as Record<string, unknown>
    if (typeof value.url !== "string" || typeof value.mime !== "string" || seen.has(value.url)) return []
    const image = /^image\/(png|jpeg|gif|webp)$/.test(value.mime)
    if (!/^https?:\/\//i.test(value.url) && !(image && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(value.url)))
      return []
    seen.add(value.url)
    return [
      {
        url: value.url,
        mime: value.mime,
        image,
        name: typeof value.filename === "string" ? value.filename : value.mime,
      },
    ]
  })
}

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
    const content = record.content ?? part.state.input.content
    const created =
      part.tool === "write" && (record.type === "create" || record.originalFile === null) && typeof content === "string"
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
        additions:
          typeof record.additions === "number"
            ? record.additions
            : created && content
              ? content.split("\n").length - Number(content.endsWith("\n"))
              : 0,
        deletions: typeof record.deletions === "number" ? record.deletions : 0,
        counted: created || (typeof record.additions === "number" && typeof record.deletions === "number"),
      },
    ]
  })
}

/** Compare durable absolute and workspace-relative paths without changing display paths. */
export function webToolFileKey(file: string, directory: string) {
  const windows = /^[a-z]:[/\\]|^\\\\|^\/\//i.test(directory)
  const path = windows ? file.replaceAll("\\", "/") : file
  const root = windows ? directory.replaceAll("\\", "/") : directory
  const absolute = /^(?:[a-z]:\/|\/)/i.test(path) ? path : `${root}/${path}`
  const normalized = absolute
    .split("/")
    .reduce<string[]>((parts, segment) => {
      if (segment === "." || !segment) return parts
      if (segment === "..") {
        parts.pop()
        return parts
      }
      parts.push(segment)
      return parts
    }, [])
    .join("/")
  return windows ? normalized.toLowerCase() : normalized
}
