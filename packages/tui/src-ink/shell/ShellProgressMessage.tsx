import { Box, Text } from "@anthropic/ink"
import React from "react"
import stripAnsi from "strip-ansi"
import { OffscreenFreeze } from "../claude/OffscreenFreeze"
import { MessageResponse } from "../message-response"
import { ShellTimeDisplay } from "./ShellTimeDisplay"

type Props = {
  output: string
  fullOutput: string
  elapsedTimeSeconds?: number
  totalLines?: number
  totalBytes?: number
  timeoutMs?: number
  verbose: boolean
}

export function ShellProgressMessage({
  output,
  fullOutput,
  elapsedTimeSeconds,
  totalLines,
  totalBytes,
  timeoutMs,
  verbose,
}: Props): React.ReactNode {
  const strippedFullOutput = stripAnsi(fullOutput.trim())
  const strippedOutput = stripAnsi(output.trim())
  const lines = strippedOutput.split("\n").filter((line) => line)
  const displayLines = verbose ? strippedFullOutput : lines.slice(-5).join("\n")

  if (!lines.length) {
    return (
      <MessageResponse>
        <OffscreenFreeze>
          <Text dimColor>Running… </Text>
          <ShellTimeDisplay elapsedTimeSeconds={elapsedTimeSeconds} timeoutMs={timeoutMs} />
        </OffscreenFreeze>
      </MessageResponse>
    )
  }

  const extraLines = totalLines ? Math.max(0, totalLines - 5) : 0
  const lineStatus =
    !verbose && totalBytes && totalLines
      ? `~${totalLines} lines`
      : !verbose && extraLines > 0
        ? `+${extraLines} lines`
        : ""

  return (
    <MessageResponse>
      <OffscreenFreeze>
        <Box flexDirection="column">
          <Box height={verbose ? undefined : Math.min(5, lines.length)} flexDirection="column" overflow="hidden">
            <Text dimColor>{displayLines}</Text>
          </Box>
          <Box flexDirection="row" gap={1}>
            {lineStatus ? <Text dimColor>{lineStatus}</Text> : null}
            <ShellTimeDisplay elapsedTimeSeconds={elapsedTimeSeconds} timeoutMs={timeoutMs} />
            {totalBytes ? <Text dimColor>{formatFileSize(totalBytes)}</Text> : null}
          </Box>
        </Box>
      </OffscreenFreeze>
    </MessageResponse>
  )
}

function formatFileSize(sizeInBytes: number) {
  const kb = sizeInBytes / 1024
  if (kb < 1) return `${sizeInBytes} bytes`
  if (kb < 1024) return `${kb.toFixed(1).replace(/\.0$/, "")}KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1).replace(/\.0$/, "")}MB`
  return `${(mb / 1024).toFixed(1).replace(/\.0$/, "")}GB`
}
