import type { ToolPart } from "@stodex-ai/sdk/v2"

/** Native search returns structured hits alongside its model-facing text protocol. */
export function webSearchResults(part: ToolPart) {
  if (part.tool !== "websearch" || part.state.status !== "completed") return
  const results = part.state.metadata.results
  const hits = Array.isArray(results)
    ? results.flatMap((entry: unknown) => {
        if (!entry || typeof entry !== "object") return []
        const record = entry as Record<string, unknown>
        return Array.isArray(record.content) ? record.content : [record]
      })
    : undefined
  const legacy = part.state.output.match(/^Links: (\[.*\])\s*$/m)?.[1]
  const values: unknown = hits ?? (legacy ? parseLinks(legacy) : undefined)
  if (!Array.isArray(values)) return
  return values.flatMap((value: unknown) => {
    if (!value || typeof value !== "object") return []
    const hit = value as Record<string, unknown>
    if (typeof hit.url !== "string" || !/^https?:\/\//i.test(hit.url) || !URL.canParse(hit.url)) return []
    return [{ url: hit.url, title: typeof hit.title === "string" && hit.title.trim() ? hit.title : hit.url }]
  })
}

function parseLinks(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
