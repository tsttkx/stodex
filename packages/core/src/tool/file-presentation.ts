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
const AMPERSAND_TOKEN = "<<:AMPERSAND_TOKEN:>>"
const DOLLAR_TOKEN = "<<:DOLLAR_TOKEN:>>"

/** CCB's display-patch boundary, without its analytics side effects. */
export function getPatchFromContents(filePath: string, oldContent: string, newContent: string) {
  const result = structuredPatch(
    filePath,
    filePath,
    escapeForDiff(convertLeadingTabsToSpaces(oldContent)),
    escapeForDiff(convertLeadingTabsToSpaces(newContent)),
    undefined,
    undefined,
    { context: CONTEXT_LINES, timeout: DIFF_TIMEOUT_MS },
  )
  if (!result) return []
  return result.hunks.map((hunk) => ({
    ...hunk,
    lines: hunk.lines.map(unescapeFromDiff),
  }))
}

function convertLeadingTabsToSpaces(content: string) {
  if (!content.includes("\t")) return content
  return content.replace(/^\t+/gm, (tabs) => "  ".repeat(tabs.length))
}

function escapeForDiff(content: string) {
  return content.replaceAll("&", AMPERSAND_TOKEN).replaceAll("$", DOLLAR_TOKEN)
}

function unescapeFromDiff(content: string) {
  return content.replaceAll(AMPERSAND_TOKEN, "&").replaceAll(DOLLAR_TOKEN, "$")
}
