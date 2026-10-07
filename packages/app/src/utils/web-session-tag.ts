/** Same normalization and metadata field as the CLI /tag command. */
export function normalizeWebSessionTag(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069]/g, "")
    .trim()
}

export function webSessionTag(metadata: Record<string, unknown> | undefined) {
  const value = metadata?.claudeTag
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function webSessionTagMetadata(metadata: Record<string, unknown> | undefined, tag?: string) {
  if (tag !== undefined) return { ...metadata, claudeTag: tag }
  return Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => key !== "claudeTag"))
}

export function webSessionTagDescription(description: string, metadata: Record<string, unknown> | undefined) {
  const tag = webSessionTag(metadata)
  return tag ? `${description} · #${tag}` : description
}
