import { Box, Text } from "@anthropic/ink"
import React from "react"
import { CtrlOToExpand } from "../claude/CtrlOToExpand"
import { ToolUseLoader } from "../claude/ToolUseLoader"
import { useElapsedTime } from "../useElapsedTime"

export type CollapsedReadSearchMetadata = {
  claudeType: "collapsed-read-search"
  sourceMessageIDs: string[]
  searchCount: number
  readCount: number
  listCount: number
  active: boolean
  startedAt: number
  completedAt?: number
  hint?: string
}

export function CollapsedReadSearchMessage({
  text,
  metadata,
  expanded,
}: {
  text: string
  metadata?: CollapsedReadSearchMetadata
  expanded: boolean
}) {
  const elapsed = useElapsedTime(metadata?.startedAt ?? 0, metadata?.active ?? false, 1000, 0, metadata?.completedAt)
  if (!metadata) return <Text dimColor>{text}</Text>
  const parts = [
    metadata.searchCount > 0
      ? `${metadata.active ? "Searching" : "Searched"} ${metadata.searchCount} ${metadata.searchCount === 1 ? "pattern" : "patterns"}`
      : "",
    metadata.readCount > 0
      ? `${metadata.active ? "Reading" : "Read"} ${metadata.readCount} ${metadata.readCount === 1 ? "file" : "files"}`
      : "",
    metadata.listCount > 0
      ? `${metadata.active ? "Listing" : "Listed"} ${metadata.listCount} ${metadata.listCount === 1 ? "directory" : "directories"}`
      : "",
  ].filter(Boolean)
  return (
    <Box flexDirection="column" marginTop={1} width="100%">
      <Box flexDirection="row">
        <ToolUseLoader shouldAnimate={metadata.active} isUnresolved={metadata.active} isError={false} />
        <Text dimColor={!metadata.active}>
          {parts.join(", ") || text}
          {metadata.active ? "…" : ""}
          {!metadata.active && elapsed !== "0s" ? ` · ${elapsed}` : ""}
          {expanded ? null : (
            <>
              <Text> </Text>
              <CtrlOToExpand />
            </>
          )}
        </Text>
      </Box>
      {metadata.active && metadata.hint ? (
        <Box flexDirection="row">
          <Box width={5} flexShrink={0}>
            <Text dimColor> ⎿ </Text>
          </Box>
          <Text dimColor>{metadata.hint}</Text>
        </Box>
      ) : null}
    </Box>
  )
}
