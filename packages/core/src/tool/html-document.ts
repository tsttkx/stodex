import { ToolFailure } from "@stodex-ai/llm"

// Only a document cut off inside its opening metadata is conclusive here.
// HTML fragments, optional closing tags and existing files are valid edits.
export function truncatedHtmlHeader(path: string, content: string) {
  if (!/\.html?$/i.test(path)) return
  if (!/^\s*<!doctype\s+html\s*>\s*(?:<html(?:\s[^<>]*)?>\s*)?(?:<head(?:\s[^<>]*)?>\s*)?<(?:meta|base|link)\b[^<>]*$/i.test(content))
    return
  return new ToolFailure({
    message: "The new HTML document ends inside a metadata tag before any page content. No files were written. Retry with a complete, renderable document and verify the first frame.",
  })
}
