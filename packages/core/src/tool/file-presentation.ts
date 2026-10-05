export * as FilePresentation from "./file-presentation"

import { structuredPatch } from "diff"
import { Schema } from "effect"

export const Hunk = Schema.Struct({
  oldStart: Schema.Number,
  oldLines: Schema.Number,
  newStart: Schema.Number,
  newLines: Schema.Number,
  lines: Schema.Array(Schema.String),
})

const CONTEXT_LINES = 3
const DIFF_TIMEOUT_MS = 5_000

/** CCB's display-patch boundary, without its analytics side effects. */
export function getPatchFromContents(filePath: string, oldContent: string, newContent: string) {
  const result = structuredPatch(
    filePath,
    filePath,
    convertLeadingTabsToSpaces(oldContent),
    convertLeadingTabsToSpaces(newContent),
    undefined,
    undefined,
    { context: CONTEXT_LINES, timeout: DIFF_TIMEOUT_MS },
  )
  return result?.hunks ?? []
}

function convertLeadingTabsToSpaces(content: string) {
  if (!content.includes("\t")) return content
  return content.replace(/^\t+/gm, (tabs) => "  ".repeat(tabs.length))
}
