import { Box, Text, useHasSelection } from "@anthropic/ink"
import { useState } from "react"
import { useSelectedMessageBg } from "../src-claude/components/messageActions"
import { formatTokens } from "../src-claude/utils/format"

export type GoalCompletion = {
  objective: string
  reason: string
  elapsed: string
  turns: number
  tokens: number
}

// CCB GoalTool completion report, using the transcript's native hover surface.
export function GoalCompletionMessage({ completion, addMargin, verbose }: {
  completion: GoalCompletion
  addMargin: boolean
  verbose: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [hover, setHover] = useState(false)
  const selecting = useHasSelection()
  const selected = useSelectedMessageBg()
  return <Box flexDirection="column" width="100%" marginTop={addMargin ? 1 : 0}
    backgroundColor={hover ? "messageActionsBackground" : selected}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
    onClick={(event) => { event.stopImmediatePropagation(); if (!selecting) setExpanded(value => !value) }}>
    <Text><Text color="success">✓</Text><Text dimColor>Goal achieved ({completion.elapsed.replace(/ 0s$/, "")} · {completion.turns} {completion.turns === 1 ? "turn" : "turns"} · {formatTokens(completion.tokens)} tokens)</Text></Text>
    {(expanded || verbose) && <Box flexDirection="column" paddingLeft={2}>
      <Text dimColor>Goal: {completion.objective}</Text>
      <Text dimColor>Reason: {completion.reason}</Text>
    </Box>}
  </Box>
}
