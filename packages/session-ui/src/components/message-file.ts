import type { FilePart } from "@stodex-ai/sdk/v2"

export function libraryItemID(url: string) {
  return /^stodex:\/\/open-(?:library|experience)\?item=(wsi_[a-f0-9]{12}_[a-f0-9-]{36})$/.exec(url)?.[1]
}

export function attached(part: FilePart) {
  return part.url.startsWith("data:") || (part.mime === "application/x-stodex-library" && !!libraryItemID(part.url))
}

export function inline(part: FilePart) {
  if (attached(part)) return false
  return part.source?.text?.start !== undefined && part.source?.text?.end !== undefined
}

export function kind(part: FilePart) {
  return part.mime.startsWith("image/") ? "image" : "file"
}
