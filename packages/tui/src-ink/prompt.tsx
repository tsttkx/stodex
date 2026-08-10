import { Box, Text, useTerminalSize } from "@anthropic/ink"
import React, { useCallback, useState } from "react"
import type { StodexCommand } from "./ccb-bridge"
import TextInput from "./ccb/TextInput"
import { PromptInputFooterSuggestions } from "./suggestions"
import { useTypeahead } from "./use-typeahead"

export function PromptInput({
  value,
  active,
  busy,
  commands,
  footer,
  searchFiles,
  onChange,
  onSubmit,
  onExit,
  onInterrupt,
  onCyclePermissionMode,
  onDownFromEmpty,
}: {
  value: string
  active: boolean
  busy: boolean
  commands: StodexCommand[]
  footer: React.ReactNode
  searchFiles: (query: string) => Promise<string[]>
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  onExit: () => void
  onInterrupt: () => void
  onCyclePermissionMode: () => void
  onDownFromEmpty?: () => void
}) {
  const { columns, rows } = useTerminalSize()
  const [cursorOffset, setCursorOffset] = useState(0)
  const submit = useCallback((submitted: string) => {
    const [name, ...args] = submitted.trim().slice(1).split(/\s+/)
    const local = submitted.trim().startsWith("/") && args.length === 0
      ? commands.find((command) => command.name === name && command.run)
      : undefined
    if (local?.run) {
      queueMicrotask(() => {
        onChange("")
        local.run?.()
      })
      return
    }
    onSubmit(submitted)
  }, [commands, onChange, onSubmit])
  const typeahead = useTypeahead({
    input: value,
    cursorOffset,
    commands,
    searchFiles,
    onChange,
    setCursorOffset,
    onSubmit: submit,
  })
  const handleSubmit = (submitted: string) => {
    const command = submitted.trim().match(/^\/([^\s]+)$/)?.[1]
    if (typeahead.suggestions.length > 0 && !commands.some((item) => item.name === command)) return
    submit(submitted)
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box
        flexDirection="row"
        alignItems="flex-start"
        justifyContent="flex-start"
        borderColor="promptBorder"
        borderStyle="round"
        borderLeft={false}
        borderRight={false}
        borderBottom
        width="100%"
      >
        <Box alignItems="flex-start" alignSelf="flex-start" flexWrap="nowrap" justifyContent="flex-start">
          <Text dimColor={busy}>❯&nbsp;</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <TextInput
            value={value}
            onChange={onChange}
            onSubmit={handleSubmit}
            onExit={onExit}
            onCancel={busy ? onInterrupt : undefined}
            onHistoryUp={() => {}}
            onHistoryDown={() => {
              if (typeahead.suggestions.length === 0 && !value) onDownFromEmpty?.()
            }}
            focus={active}
            showCursor={active}
            multiline
            columns={Math.max(8, columns - 3)}
            maxVisibleLines={Math.max(3, Math.floor(rows / 2) - 4)}
            disableCursorMovementForUpDownKeys={typeahead.suggestions.length > 0}
            disableEscapeDoublePress={typeahead.suggestions.length > 0}
            cursorOffset={Math.min(cursorOffset, value.length)}
            onChangeCursorOffset={setCursorOffset}
            onShiftTab={onCyclePermissionMode}
            onKeypress={typeahead.onKeypress}
            placeholder={busy ? "Steer the running session..." : "Message Stodex"}
            onPaste={(text) => {
              onChange(value.slice(0, cursorOffset) + text + value.slice(cursorOffset))
              setCursorOffset(cursorOffset + text.length)
            }}
          />
        </Box>
      </Box>
      {typeahead.suggestions.length > 0 ? (
        <Box paddingX={2} paddingY={0}>
          <PromptInputFooterSuggestions
            suggestions={typeahead.suggestions}
            selectedSuggestion={typeahead.selectedSuggestion}
            maxColumnWidth={typeahead.maxColumnWidth}
          />
        </Box>
      ) : footer}
    </Box>
  )
}
