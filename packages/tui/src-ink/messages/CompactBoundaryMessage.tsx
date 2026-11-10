import { Box, Text } from "@anthropic/ink"
import React from "react"
import { UserCommandMessage } from "../../src-claude/components/messages/UserCommandMessage"
import { ConfigurableShortcutHint } from "../../src-claude/components/ConfigurableShortcutHint"
import { MessageResponse } from "../message-response"
import { CompactTip } from "../compact-tip"
import { CompactSummary } from "../../src-claude/components/CompactSummary"
import { createUserMessage } from "../../src-claude/utils/uiMessages"
import type { Screen } from "../../src-claude/types/screen"

export function CompactBoundaryMessage({ result, screen }: {
  result?: { id: string; summary: string; auto?: boolean }
  screen: Screen
}) {
  const summary = screen === "transcript" && result?.summary ? createUserMessage({
    uuid: `${result.id}:summary`, isCompactSummary: true, content: [],
  }) : undefined
  const summaryView = summary && result ? <CompactSummary screen={screen} message={{ ...summary,
    message: { ...summary.message, content: [{ type: "text", text: result.summary }] },
  }} /> : null
  if (result && !result.auto) return <Box flexDirection="column" width="100%">
    <UserCommandMessage addMargin param={{ type: "text", text: "<command-message>compact</command-message>" }} />
    <MessageResponse>
      <Box flexDirection="column" flexGrow={1}>
        <Text dimColor>Compacted{screen === "prompt" && result.summary ? <> <ConfigurableShortcutHint
          action="app:toggleTranscript" context="Global" fallback="ctrl+o" description="see full summary" parens
        /></> : null}</Text>
        <CompactTip seed={result.id} />
      </Box>
    </MessageResponse>
    {summaryView}
  </Box>
  return <Box marginTop={1} flexDirection="column"><Text dimColor>✻ Conversation compacted</Text>{summaryView}</Box>
}
