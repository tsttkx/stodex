import { Ansi, Box, color, stringWidth, supportsHyperlinks, useTheme } from "@anthropic/ink"
import type { ThemeName } from "@anthropic/ink"
import chalk from "chalk"
import { marked } from "marked"
import type { Token, Tokens } from "marked"
import React, { Suspense, use, useMemo } from "react"
import stripAnsi from "strip-ansi"
import type { CliHighlight } from "../src-ccb/utils/cliHighlight"
import { getCliHighlightPromise } from "../src-ccb/utils/cliHighlight"
import { createHyperlink } from "../src-ccb/utils/hyperlink"

const cache = new Map<string, string>()
const eol = "\n"
const strippedTags = /<(commit_analysis|context|function_analysis|pr_analysis)>.*?<\/\1>\n?/gs
let configured = false

export function Markdown({ children, dimColor }: { children: string; dimColor?: boolean }) {
  return (
    <Suspense fallback={<MarkdownBody dimColor={dimColor} highlight={null}>{children}</MarkdownBody>}>
      <MarkdownWithHighlight dimColor={dimColor}>{children}</MarkdownWithHighlight>
    </Suspense>
  )
}

function configureMarked() {
  if (configured) return
  configured = true
  marked.use({
    tokenizer: {
      del() {
        return undefined
      },
    },
  })
}

function formatToken(
  token: Token,
  theme: ThemeName,
  listDepth = 0,
  orderedListNumber: number | null = null,
  parent: Token | null = null,
  highlight: CliHighlight | null = null,
): string {
  switch (token.type) {
    case "blockquote": {
      const content = (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, null, highlight)).join("")
      const bar = chalk.dim("│")
      return content
        .split(eol)
        .map((line) => stripAnsi(line).trim() ? bar + " " + chalk.italic(line) : line)
        .join(eol)
    }
    case "code": {
      if (!highlight) return token.text + eol
      const language = token.lang && highlight.supportsLanguage(token.lang) ? token.lang : "plaintext"
      return highlight.highlight(token.text, { language }) + eol
    }
    case "codespan":
      return color("permission", theme)(token.text)
    case "em":
      return chalk.italic(
        (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, parent, highlight)).join(""),
      )
    case "strong":
      return chalk.bold(
        (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, parent, highlight)).join(""),
      )
    case "heading": {
      const text = (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, null, highlight)).join("")
      return (token.depth === 1 ? chalk.bold.italic.underline(text) : chalk.bold(text)) + eol + eol
    }
    case "hr":
      return "---"
    case "image":
      return token.href
    case "link": {
      if (token.href.startsWith("mailto:")) return token.href.replace(/^mailto:/, "")
      const text = (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, token, highlight)).join("")
      const plain = stripAnsi(text)
      if (plain && plain !== token.href) return createHyperlink(token.href, text)
      return createHyperlink(token.href)
    }
    case "list":
      return token.items
        .map((item: Token, index: number) =>
          formatToken(item, theme, listDepth, token.ordered ? token.start + index : null, token, highlight),
        )
        .join("")
    case "list_item":
      return (token.tokens ?? [])
        .map((item) =>
          "  ".repeat(listDepth) + formatToken(item, theme, listDepth + 1, orderedListNumber, token, highlight),
        )
        .join("")
    case "paragraph":
      return (token.tokens ?? []).map((item) => formatToken(item, theme, 0, null, null, highlight)).join("") + eol
    case "space":
    case "br":
      return eol
    case "text":
      if (parent?.type === "link") return token.text
      if (parent?.type === "list_item") {
        const marker = orderedListNumber === null ? "-" : listNumber(listDepth, orderedListNumber) + "."
        const text = token.tokens
          ?.map((item) => formatToken(item, theme, listDepth, orderedListNumber, token, highlight))
          .join("") ?? linkifyIssueReferences(token.text)
        return marker + " " + text + eol
      }
      return linkifyIssueReferences(token.text)
    case "table":
      return formatTable(token as Tokens.Table, theme, highlight)
    case "escape":
      return token.text
    case "def":
    case "del":
    case "html":
      return ""
  }
  return ""
}

function formatTable(token: Tokens.Table, theme: ThemeName, highlight: CliHighlight | null) {
  const formatted = (tokens: Token[] | undefined) =>
    tokens?.map((item) => formatToken(item, theme, 0, null, null, highlight)).join("") ?? ""
  const plain = (tokens: Token[] | undefined) => stripAnsi(formatted(tokens))
  const widths = token.header.map((header, index) => Math.max(
    3,
    stringWidth(plain(header.tokens)),
    ...token.rows.map((row) => stringWidth(plain(row[index]?.tokens))),
  ))
  const row = (cells: Tokens.TableCell[]) => "| " + cells.map((cell, index) => {
    const content = formatted(cell.tokens)
    return align(content, stringWidth(plain(cell.tokens)), widths[index]!, token.align?.[index])
  }).join(" | ") + " |"
  return row(token.header) + eol +
    "|" + widths.map((width) => "-".repeat(width + 2)).join("|") + "|" + eol +
    token.rows.map(row).join(eol) + eol + eol
}

function align(
  content: string,
  displayWidth: number,
  width: number,
  direction: "center" | "left" | "right" | null | undefined,
) {
  const padding = Math.max(0, width - displayWidth)
  if (direction === "center") {
    const left = Math.floor(padding / 2)
    return " ".repeat(left) + content + " ".repeat(padding - left)
  }
  if (direction === "right") return " ".repeat(padding) + content
  return content + " ".repeat(padding)
}

const issueReference = /(^|[^\w./-])([A-Za-z0-9][\w-]*\/[A-Za-z0-9][\w.-]*)#(\d+)\b/g

function linkifyIssueReferences(text: string) {
  if (!supportsHyperlinks()) return text
  return text.replace(issueReference, (_match, prefix, repo, number) =>
    prefix + createHyperlink("https://github.com/" + repo + "/issues/" + number, repo + "#" + number))
}

function listNumber(depth: number, value: number) {
  if (depth <= 1) return value.toString()
  if (depth === 2) return numberToLetter(value)
  if (depth === 3) return numberToRoman(value)
  return value.toString()
}

function numberToLetter(value: number): string {
  const previous = value - 1
  return (previous >= 26 ? numberToLetter(Math.floor(previous / 26)) : "") +
    String.fromCharCode(97 + previous % 26)
}

function numberToRoman(value: number) {
  const values: ReadonlyArray<readonly [number, string]> = [
    [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"],
    [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
  ]
  const parts: string[] = []
  const append = (remaining: number, index: number): void => {
    if (index >= values.length) return
    const entry = values[index]!
    const count = Math.floor(remaining / entry[0])
    if (count) parts.push(entry[1].repeat(count))
    append(remaining % entry[0], index + 1)
  }
  append(value, 0)
  return parts.join("")
}

function MarkdownWithHighlight({ children, dimColor }: { children: string; dimColor?: boolean }) {
  return <MarkdownBody dimColor={dimColor} highlight={use(getCliHighlightPromise())}>{children}</MarkdownBody>
}

function MarkdownBody({
  children,
  dimColor,
  highlight,
}: {
  children: string
  dimColor?: boolean
  highlight: CliHighlight | null
}) {
  const [theme] = useTheme()
  const content = useMemo(() => {
    configureMarked()
    const key = `${theme}\0${highlight ? "highlight" : "plain"}\0${children}`
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    const value = marked
      .lexer(children.replace(strippedTags, "").trim())
      .map((token) => formatToken(token, theme, 0, null, null, highlight))
      .join("")
      .trim()
    if (cache.size >= 500) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
    return value
  }, [children, highlight, theme])

  return (
    <Box flexDirection="column" gap={1}>
      <Ansi dimColor={dimColor}>{content}</Ansi>
    </Box>
  )
}
