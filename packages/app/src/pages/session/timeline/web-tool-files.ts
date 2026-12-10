import type { FilePart, Message, Part, ToolPart } from "@stodex-ai/sdk/v2"
import { partTextKey, readPartText } from "@stodex-ai/session-ui/message-part-text"

export function isSentImage(part: Part): part is FilePart {
  return part.type === "file" && part.mime.startsWith("image/") && /^(data:image\/|https?:\/\/)/i.test(part.url)
}

// Child transcripts virtualize provider messages separately. Keep consecutive
// reads together even when a provider puts each read in a separate message.
export function childImageGroups(
  messages: Message[],
  parts: (message: Message) => Part[],
  deltas: Record<string, string>,
) {
  const groups = new Map<string, { name: string; url: string }[]>()
  let run: { name: string; url: string }[] | undefined
  let parent: string | undefined
  for (const message of messages) {
    const items = parts(message)
    if (message.role === "user") {
      run = undefined
      const images = items.filter(isSentImage)
      if (images.length) {
        groups.set(
          partTextKey(images[0]),
          images.map((file) => ({ url: file.url, name: file.filename || file.mime })),
        )
        for (const image of images.slice(1)) groups.set(partTextKey(image), [])
      }
      continue
    }
    if (message.parentID !== parent) run = undefined
    parent = message.parentID
    for (const part of items) {
      const images = webReadImages(part)
      if (images.length) {
        const key = partTextKey(part)
        if (run) {
          groups.set(key, [])
          run.push(...images)
          continue
        }
        groups.set(key, images)
        run = images
        continue
      }
      if (part.type === "step-start" || part.type === "step-finish") continue
      if ((part.type === "text" || part.type === "reasoning") && !readPartText(deltas, part)) continue
      run = undefined
    }
  }
  return groups
}

export function webReadImages(part: Part) {
  if (part.type !== "tool" || part.state.status !== "completed") return []
  if (!/^(?:read|(?:.*(?:__|[./]))?(?:view_image|read_image|open_image))$/i.test(part.tool)) return []
  const attachments = webToolAttachments(part)
  if (attachments.length) return attachments.every((item) => item.image) ? attachments : []
  const metadata = part.state.metadata
  const file = metadata?.file
  if (metadata?.type !== "image" || !file || typeof file !== "object") return []
  if (!("base64" in file) || typeof file.base64 !== "string" || !file.base64) return []
  if (!("type" in file) || typeof file.type !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return []
  const name = part.state.input.filePath ?? part.state.input.path
  return [{ url: `data:${file.type};base64,${file.base64}`, name: typeof name === "string" ? name : file.type }]
}

export function webToolAttachments(part: ToolPart) {
  if (part.state.status !== "completed") return []
  const files: unknown[] = [
    ...(part.state.attachments ?? []),
    ...(Array.isArray(part.state.metadata?.contentFiles) ? part.state.metadata.contentFiles : []),
  ]
  const seen = new Set<string>()
  return files.flatMap((file) => {
    if (!file || typeof file !== "object") return []
    const value = file as Record<string, unknown>
    if (typeof value.url !== "string" || typeof value.mime !== "string" || seen.has(value.url)) return []
    const image = /^image\/(png|jpeg|gif|webp)$/.test(value.mime)
    const pdf = value.mime === "application/pdf" && /^data:application\/pdf;base64,/i.test(value.url)
    if (!/^https?:\/\//i.test(value.url) && !(image && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(value.url)) && !pdf)
      return []
    seen.add(value.url)
    return [
      {
        url: value.url,
        mime: value.mime,
        image,
        ...(/^video\//i.test(value.mime) ? { media: "video" as const } : /^audio\//i.test(value.mime) ? { media: "audio" as const } : {}),
        name: typeof value.filename === "string" ? value.filename : value.mime,
      },
    ]
  })
}

/** Omit duplicated PDF bytes from the view only; copying still uses state.output. */
export function webToolAttachmentOutput(part: ToolPart, files: ReturnType<typeof webToolAttachments>) {
  if (part.state.status !== "completed" || !files.some(file => file.mime === "application/pdf" && file.url.startsWith("data:"))) return
  const output = part.state.output
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return
  }
  // Only transform the exact structured JSON emitted by our adapter. Arbitrary
  // provider text, duplicate keys, large numeric literals and escapes stay raw.
  if (JSON.stringify(value, null, 2) !== output || !value || typeof value !== "object" || Array.isArray(value)
    || !("content" in value) || !Array.isArray(value.content)) return
  let changed = false
  const content = value.content.map(item => {
    if (!item || typeof item !== "object" || item.type !== "resource" || !item.resource || typeof item.resource !== "object") return item
    const resource = item.resource
    if (resource.mimeType !== "application/pdf" || typeof resource.blob !== "string"
      || !files.some(file => file.mime === resource.mimeType && file.url === `data:${resource.mimeType};base64,${resource.blob}`)) return item
    const result = { ...resource }
    delete result.blob
    changed = true
    return { ...item, resource: result }
  })
  return changed ? JSON.stringify({ ...value, content }, null, 2) : undefined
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
