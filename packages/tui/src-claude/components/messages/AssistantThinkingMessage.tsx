import type { ThinkingBlock, ThinkingBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import React from 'react'
import { Box, Text } from '../../ink.js'
import { Markdown, StreamingMarkdown } from '../Markdown.js'

type ThinkingParam = ThinkingBlock | ThinkingBlockParam | {
  type: 'thinking'
  thinking: string
  thinkingDurationMs?: number
}

type Props = {
  param: ThinkingParam
  addMargin: boolean
  isTranscriptMode: boolean
  verbose: boolean
  streaming?: boolean
  /** When true, hide this thinking block entirely (used for past thinking in transcript mode) */
  hideInTranscript?: boolean
}

function thoughtDurationLabel(durationMs?: number): string {
  const seconds = Math.max(1, Math.round((durationMs ?? 0) / 1000))
  return `Thought for ${seconds}s`
}

function thinkingDurationMs(param: ThinkingParam): number | undefined {
  if ('thinkingDurationMs' in param && typeof param.thinkingDurationMs === 'number') {
    return param.thinkingDurationMs
  }
  return undefined
}

export function AssistantThinkingMessage({
  param,
  addMargin = false,
  isTranscriptMode,
  verbose,
  streaming = false,
  hideInTranscript = false,
}: Props): React.ReactNode {
  const Renderer = streaming ? StreamingMarkdown : Markdown
  const { thinking } = param
  if (!thinking) {
    return null
  }

  if (hideInTranscript) {
    return null
  }

  const shouldShowFullThinking = isTranscriptMode || verbose
  if (!shouldShowFullThinking) {
    return (
      <Box marginTop={addMargin ? 1 : 0}>
        <Text dimColor italic>
          {thoughtDurationLabel(thinkingDurationMs(param))}
        </Text>
      </Box>
    )
  }

  return (
    <Box marginTop={addMargin ? 1 : 0} width="100%">
      <Box width={2} flexShrink={0}>
        <Text dimColor>∴</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0}>
        <Renderer dimColor>{thinking}</Renderer>
      </Box>
    </Box>
  )
}
