import { Ansi, Box, stringWidth } from "@anthropic/ink"
import chalk from "chalk"
import { marked } from "marked"
import type { Token, Tokens } from "marked"
import React, { useMemo } from "react"
import stripAnsi from "strip-ansi"

const cache = new Map<string, string>()

export function Markdown({ children, dimColor }: { children: string; dimColor?: boolean }) {
  const content = useMemo(() => {
    const hit = cache.get(children)
    if (hit !== undefined) return hit
    const value = marked.lexer(children).map((token) => formatToken(token)).join("").trim()
    if (cache.size >= 500) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(children, value)
    return value
  }, [children])

  return (
    <Box flexDirection="column" gap={1}>
      <Ansi dimColor={dimColor}>{content}</Ansi>
    </Box>
  )
}

function formatToken(token: Token, depth = 0, orderedNumber?: number, parent?: Token): string {
  switch (token.type) {
    case "blockquote": {
      const text = (token.tokens ?? []).map((item) => formatToken(item)).join("").trimEnd()
      return text.split("\n").map((line) => `${chalk.dim("│")} ${chalk.italic(line)}`).join("\n") + "\n"
    }
    case "code":
      return `${token.text}\n`
    case "codespan":
      return chalk.cyan(token.text)
    case "em":
      return chalk.italic((token.tokens ?? []).map((item) => formatToken(item, depth, orderedNumber, token)).join(""))
    case "strong":
      return chalk.bold((token.tokens ?? []).map((item) => formatToken(item, depth, orderedNumber, token)).join(""))
    case "heading": {
      const text = (token.tokens ?? []).map((item) => formatToken(item)).join("")
      return `${token.depth === 1 ? chalk.bold.italic.underline(text) : chalk.bold(text)}\n\n`
    }
    case "hr":
      return "---\n"
    case "image":
      return token.href
    case "link":
      return (token.tokens ?? []).map((item) => formatToken(item, depth, orderedNumber, token)).join("") || token.href
    case "list":
      return token.items.map((item: Token, index: number) => formatToken(item, depth, token.ordered ? token.start + index : undefined, token)).join("")
    case "list_item": {
      const content = (token.tokens ?? []).map((item) => formatToken(item, depth + 1, orderedNumber, token)).join("").trimEnd()
      const marker = orderedNumber === undefined ? "-" : `${orderedNumber}.`
      const indentation = "  ".repeat(depth)
      return content.split("\n").map((line, index) => `${indentation}${index === 0 ? `${marker} ` : "  "}${line}`).join("\n") + "\n"
    }
    case "paragraph":
      return (token.tokens ?? []).map((item) => formatToken(item, depth, orderedNumber, token)).join("") + "\n"
    case "space":
    case "br":
      return "\n"
    case "text":
      return token.tokens?.map((item) => formatToken(item, depth, orderedNumber, token)).join("") ?? token.text
    case "table":
      return formatTable(token as Tokens.Table)
    case "escape":
      return token.text
    case "del":
      return chalk.strikethrough((token.tokens ?? []).map((item) => formatToken(item)).join(""))
    case "html":
      return token.text
    case "def":
      return ""
  }
  return ""
}

function formatTable(token: Tokens.Table) {
  const text = (tokens: Token[] | undefined) => stripAnsi(tokens?.map((item) => formatToken(item)).join("") ?? "").trim()
  const widths = token.header.map((header, index) => Math.max(
    3,
    stringWidth(text(header.tokens)),
    ...token.rows.map((row) => stringWidth(text(row[index]?.tokens))),
  ))
  const row = (cells: Tokens.TableCell[]) => `| ${cells.map((cell, index) => {
    const value = text(cell.tokens)
    return value + " ".repeat(Math.max(0, widths[index]! - stringWidth(value)))
  }).join(" | ")} |`
  return `${row(token.header)}\n|${widths.map((width) => "-".repeat(width + 2)).join("|")}|\n${token.rows.map(row).join("\n")}\n\n`
}
