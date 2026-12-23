import type { Workbench } from "@stodex-ai/schema/workbench"

export function experienceExcerpt(content: string) {
  return content.split("\n").find(line => line.trim())?.trim().slice(0, 100) ?? ""
}

// Older records have several distinct fields. Project them into the page
// without rewriting the original record on open, rename or status change.
export function experiencePage(item: Workbench.Save, exceptionLabel: string): Workbench.Save {
  const data = item.data
  if (data.kind !== "experience" || data.fileID) return item
  const content = [
    data.when,
    data.steps.join("\n\n"),
    data.exceptions && `${exceptionLabel} — ${data.exceptions}`,
  ].filter(Boolean).join("\n\n")
  const duplicate = item.description === data.when || item.description === experienceExcerpt(content)
  return { ...item, description: duplicate ? "" : item.description, data: { kind: "page", content } }
}

export function experienceEdit(item: Workbench.Save, edit: Partial<Workbench.Save>): Partial<Workbench.Save> {
  const data = item.data
  if (data.kind !== "experience" || data.fileID || edit.data?.kind !== "page") return edit
  const content = edit.data.content
  const summary = item.description && item.description !== data.when &&
    item.description !== experienceExcerpt(data.steps[0] ?? "")
  return {
    ...edit,
    description: summary ? item.description : experienceExcerpt(content),
    data: { ...data, when: "", steps: [content], exceptions: "" },
  }
}
