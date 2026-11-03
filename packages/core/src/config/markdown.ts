export * as ConfigMarkdown from "./markdown"

export class UnsupportedLanguageError extends Error {
  constructor(language: string) {
    super(`Unsupported Markdown frontmatter language: ${language}`)
    this.name = "UnsupportedLanguageError"
  }
}

export function parse(content: string, options?: { discardMetadata?: boolean }) {
  // This API is synchronous. Require the existing parsers on first use rather
  // than loading them for configurations with no Markdown documents.
  const matter = require("gray-matter") as typeof import("gray-matter")
  const { safeLoad } = require("js-yaml") as typeof import("js-yaml")
  // Normalize every leading BOM before inspecting the header; gray-matter also
  // strips a BOM and must never reveal a language that escaped this check.
  const input = content.replace(/^\uFEFF+/, "")
  const language = input.startsWith("---") && !input.startsWith("----") ? matter.language(input.slice(3)).name : "yaml"
  if (language && !["yaml", "yml"].includes(language.toLowerCase())) throw new UnsupportedLanguageError(language)
  const engine = (source: string) => ({ value: options?.discardMetadata ? {} : safeLoad(source) })
  const parseMatter = (content: string) => {
    const file = matter(content, { engines: { yaml: engine, [language || "yaml"]: engine } })
    // Preserve YAML scalars for downstream schema validation.
    if (Object.hasOwn(file.data, "value")) file.data = file.data.value
    return file
  }
  // Explicit options bypass gray-matter's cache of partially parsed failures.
  // Bind the data parser directly so shared engine registrations cannot replace it.
  try {
    return parseMatter(input)
  } catch {
    return parseMatter(sanitize(input))
  }
}

export function parseOption(content: string) {
  try {
    return parse(content)
  } catch {
    return undefined
  }
}

// Other coding agents accept unquoted colons in frontmatter values. Retry
// those values as YAML block scalars so existing config files keep working.
export function sanitize(content: string) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return content
  const frontmatter = match[1]
  const result = frontmatter.split(/\r?\n/).flatMap((line) => {
    if (line.trim().startsWith("#") || line.trim() === "" || /^\s+/.test(line)) return [line]
    const entry = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/)
    if (!entry) return [line]
    const value = entry[2].trim()
    if (value === "" || value === ">" || value === "|" || value.startsWith('"') || value.startsWith("'")) return [line]
    if (value.startsWith("{") || value.startsWith("[")) return [line]
    if (!value.includes(":")) return [line]
    return [`${entry[1]}: |-`, `  ${value}`]
  })
  return content.replace(frontmatter, () => result.join("\n"))
}
