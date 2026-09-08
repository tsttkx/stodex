import { Box, Text } from "@anthropic/ink"
import React from "react"

type ParsedUpdate = {
  kind: "resource" | "polling"
  server: string
  target: string
  reason?: string
}

/** Claude Code's resource/polling update renderer, adapted to Stodex text parts. */
export function UserResourceUpdateMessage({ addMargin, text }: { addMargin: boolean; text: string }): React.ReactNode {
  const updates = parseUpdates(text)
  if (updates.length === 0) return null

  return (
    <Box flexDirection="column" marginTop={addMargin ? 1 : 0}>
      {updates.map((update, index) => (
        <Box key={`${update.kind}:${update.server}:${update.target}:${index}`}>
          <Text>
            <Text color="success">↻</Text>{" "}
            <Text dimColor>{update.server}:</Text>{" "}
            <Text color="suggestion">{update.kind === "resource" ? formatUri(update.target) : update.target}</Text>
            {update.reason ? <Text dimColor> · {update.reason}</Text> : null}
          </Text>
        </Box>
      ))}
    </Box>
  )
}

function parseUpdates(text: string): ParsedUpdate[] {
  const updates: ParsedUpdate[] = []
  const resourceRegex = /<mcp-resource-update\s+server="([^"]+)"\s+uri="([^"]+)"[^>]*>(?:[\s\S]*?<reason>([^<]+)<\/reason>)?/g
  for (const match of text.matchAll(resourceRegex)) {
    updates.push({ kind: "resource", server: match[1] ?? "", target: match[2] ?? "", reason: match[3] })
  }
  const pollingRegex = /<mcp-polling-update\s+type="([^"]+)"\s+server="([^"]+)"\s+tool="([^"]+)"[^>]*>(?:[\s\S]*?<reason>([^<]+)<\/reason>)?/g
  for (const match of text.matchAll(pollingRegex)) {
    updates.push({ kind: "polling", server: match[2] ?? "", target: match[3] ?? "", reason: match[4] })
  }
  return updates
}

function formatUri(uri: string) {
  if (uri.startsWith("file://")) {
    const path = uri.slice(7)
    const parts = path.split("/")
    return parts.at(-1) || path
  }
  return uri.length > 40 ? `${uri.slice(0, 39)}…` : uri
}
