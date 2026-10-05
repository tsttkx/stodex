export * as SkillMarkdown from "./markdown"

import { ConfigMarkdown } from "../config/markdown"

export function parse(content: string): { data: unknown; content: string; error?: unknown; skipped?: boolean } {
  try {
    return ConfigMarkdown.parse(content)
  } catch (error) {
    if (error instanceof ConfigMarkdown.UnsupportedLanguageError) {
      return { data: undefined, content: "", error, skipped: true }
    }
    // Skills remain invocable after malformed YAML, with all metadata dropped.
    // Other Markdown configuration keeps its existing strict parsing behavior.
    return { ...ConfigMarkdown.parse(content, { discardMetadata: true }), error }
  }
}
