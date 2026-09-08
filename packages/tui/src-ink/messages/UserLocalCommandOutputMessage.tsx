import { Box, Text } from "@anthropic/ink"
import React from "react"
import { Markdown } from "../markdown"
import { MessageResponse } from "../message-response"

const DIAMOND_OPEN = "◇"
const DIAMOND_FILLED = "◆"
const NO_CONTENT_MESSAGE = "(no content)"

export function UserLocalCommandOutputMessage({ content }: { content: string }): React.ReactNode {
  const stdout = extractTag(content, "local-command-stdout")
  const stderr = extractTag(content, "local-command-stderr")
  if (!stdout && !stderr) {
    return (
      <MessageResponse>
        <Text dimColor>{NO_CONTENT_MESSAGE}</Text>
      </MessageResponse>
    )
  }

  return [
    stdout?.trim() ? <IndentedContent key="stdout">{stdout.trim()}</IndentedContent> : null,
    stderr?.trim() ? <IndentedContent key="stderr">{stderr.trim()}</IndentedContent> : null,
  ]
}

function IndentedContent({ children }: { children: string }): React.ReactNode {
  if (children.startsWith(`${DIAMOND_OPEN} `) || children.startsWith(`${DIAMOND_FILLED} `)) {
    return <CloudLaunchContent>{children}</CloudLaunchContent>
  }
  return (
    <Box flexDirection="row">
      <Text dimColor>{"  ⎿  "}</Text>
      <Box flexDirection="column" flexGrow={1}>
        <Markdown>{children}</Markdown>
      </Box>
    </Box>
  )
}

function CloudLaunchContent({ children }: { children: string }): React.ReactNode {
  const diamond = children[0]!
  const newline = children.indexOf("\n")
  const header = newline === -1 ? children.slice(2) : children.slice(2, newline)
  const rest = newline === -1 ? "" : children.slice(newline + 1).trim()
  const separator = header.indexOf(" · ")
  const label = separator === -1 ? header : header.slice(0, separator)
  const suffix = separator === -1 ? "" : header.slice(separator)

  return (
    <Box flexDirection="column">
      <Text>
        <Text color="background">{diamond} </Text>
        <Text bold>{label}</Text>
        {suffix && <Text dimColor>{suffix}</Text>}
      </Text>
      {rest && (
        <Box flexDirection="row">
          <Text dimColor>{"  ⎿  "}</Text>
          <Text dimColor>{rest}</Text>
        </Box>
      )}
    </Box>
  )
}

function extractTag(html: string, tagName: string): string | null {
  if (!html.trim() || !tagName.trim()) return null

  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const pattern = new RegExp(
    `<${escapedTag}(?:\\s+[^>]*)?>` +
      "([\\s\\S]*?)" +
      `<\\/${escapedTag}>`,
    "gi",
  )
  let match: RegExpExecArray | null
  let lastIndex = 0
  const openingTag = new RegExp(`<${escapedTag}(?:\\s+[^>]*?)?>`, "gi")
  const closingTag = new RegExp(`<\\/${escapedTag}>`, "gi")

  while ((match = pattern.exec(html)) !== null) {
    const beforeMatch = html.slice(lastIndex, match.index)
    openingTag.lastIndex = 0
    let depth = 0
    while (openingTag.exec(beforeMatch) !== null) depth++
    closingTag.lastIndex = 0
    while (closingTag.exec(beforeMatch) !== null) depth--
    if (depth === 0 && match[1]) return match[1]
    lastIndex = match.index + match[0].length
  }
  return null
}
