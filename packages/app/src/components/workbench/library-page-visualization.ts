import { prepareStandaloneVisualization } from "@/utils/web-html-preview"

export function pageVisualizationRequest(prompt: string): string {
  return [
    "Create one self-contained interactive HTML5 visualization. Return a Markdown fragment with the exact heading ## Visualization followed by one fenced html code block containing the full document, including <!doctype html> and </html>.",
    "Use UTF-8 and inline CSS and JavaScript. It must work offline without external assets, libraries, or network requests.",
    "Use the language and content requested by the user.",
    "",
    prompt,
  ].join("\n")
}

export function pageVisualizationHtml(response: string): string | undefined {
  const text = response.trim().replace(/^## (?:Visualization|可视化)\s*\r?\n/i, "").trimStart()
  const fence = /^(`{3,}|~{3,})[ \t]*(?:html)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i.exec(text)
  const source = (fence?.[2] ?? text).trim()
  // A browser's HTML parser repairs fragments and ordinary text into documents.
  if (!/^(?:<!doctype\s+html\s*>\s*)?<html(?=[\s>])[^>]*>[\s\S]*<\/html\s*>$/i.test(source)) return

  const document = new DOMParser().parseFromString(source, "text/html")
  if (!document.body.childElementCount && !document.body.textContent?.trim() && !document.head.querySelector("script")) return
  return prepareStandaloneVisualization(document)
}
