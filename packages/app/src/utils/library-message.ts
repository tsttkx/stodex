import { Workbench } from "@stodex-ai/schema/workbench"

export const selectionPrefix = Workbench.SelectionPrefix

// Existing V2 turns keep selections next to private system instructions.
// Only project the selected identity and display name into the transcript.
export function libraryMessageFiles(system?: string, historicalExperiences?: () => ReadonlySet<string>) {
  if (!system?.includes(selectionPrefix)) return []
  const files = new Map<string, { type: "file"; mime: string; url: string; filename: string }>()
  for (const line of system.split(/\r?\n/)) {
    if (!line.startsWith(selectionPrefix)) continue
    try {
      const item: unknown = JSON.parse(line.slice(selectionPrefix.length))
      if (!item || typeof item !== "object" || !("id" in item) || !("title" in item)) continue
      if (typeof item.id !== "string" || !/^wsi_[a-zA-Z0-9_-]{1,150}$/.test(item.id)) continue
      if (typeof item.title !== "string" || !item.title.trim()) continue
      const experience = "kind" in item ? item.kind === "experience" : historicalExperiences?.().has(item.id)
      files.set(item.id, {
        type: "file", mime: "application/x-stodex-library",
        url: `stodex://open-${experience ? "experience" : "library"}?item=${item.id}`, filename: item.title,
      })
    } catch {
      // Malformed historical selections must not hide the rest of the turn.
      continue
    }
  }
  return [...files.values()]
}
