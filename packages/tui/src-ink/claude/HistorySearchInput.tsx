import React from "react"
import { stringWidth } from "@anthropic/ink"
import { Box, Text } from "@anthropic/ink"
import TextInput from "./TextInput"

type Props = {
  value: string
  onChange: (value: string) => void
  historyFailedMatch: boolean
  onSubmit?: () => void
  onExit?: () => void
  onHistoryUp?: () => void
  onHistoryDown?: () => void
}

export default function HistorySearchInput({ value, onChange, historyFailedMatch, onSubmit, onExit, onHistoryUp, onHistoryDown }: Props): React.ReactNode {
  return (
    <Box gap={1}>
      <Text dimColor>{historyFailedMatch ? "no matching prompt:" : "search prompts:"}</Text>
      <TextInput
        value={value}
        onChange={onChange}
        onSubmit={() => onSubmit?.()}
        onExit={() => onExit?.()}
        onHistoryUp={() => onHistoryUp?.()}
        onHistoryDown={() => onHistoryDown?.()}
        cursorOffset={value.length}
        onChangeCursorOffset={() => {}}
        columns={stringWidth(value) + 1}
        focus
        showCursor
        multiline={false}
        dimColor
      />
    </Box>
  )
}
