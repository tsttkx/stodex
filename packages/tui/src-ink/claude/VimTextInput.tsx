import chalk from "chalk"
import React from "react"
import { Box, color, useTerminalFocus, useTheme } from "@anthropic/ink"
import { BaseTextInput } from "./BaseTextInput"
import type { TextHighlight } from "./types"
import type { VimTextInputProps } from "./types"
import { useVimInput } from "./useVimInput"

export default function VimTextInput(props: VimTextInputProps & { highlights?: TextHighlight[] }) {
  const [theme] = useTheme()
  const terminalFocus = useTerminalFocus()
  const vimInputState = useVimInput({
    value: props.value,
    onChange: props.onChange,
    onSubmit: props.onSubmit,
    onExit: props.onExit,
    onExitMessage: props.onExitMessage,
    onHistoryReset: props.onHistoryReset,
    onHistoryUp: props.onHistoryUp,
    onHistoryDown: props.onHistoryDown,
    onClearInput: props.onClearInput,
    focus: props.focus,
    mask: props.mask,
    multiline: props.multiline,
    cursorChar: props.showCursor ? " " : "",
    highlightPastedText: props.highlightPastedText,
    invert: terminalFocus ? chalk.inverse : (text) => text,
    themeText: color("text", theme),
    columns: props.columns,
    maxVisibleLines: props.maxVisibleLines,
    onImagePaste: props.onImagePaste,
    disableCursorMovementForUpDownKeys: props.disableCursorMovementForUpDownKeys,
    disableEscapeDoublePress: props.disableEscapeDoublePress,
    externalOffset: props.cursorOffset,
    onOffsetChange: props.onChangeCursorOffset,
    inputFilter: props.inputFilter,
    onModeChange: props.onModeChange,
    onUndo: props.onUndo,
  })
  React.useEffect(() => {
    if (props.initialMode && props.initialMode !== vimInputState.mode) {
      vimInputState.setMode(props.initialMode)
    }
  }, [props.initialMode, vimInputState.mode, vimInputState.setMode])
  return (
    <Box flexDirection="column">
      <BaseTextInput
        inputState={vimInputState}
        terminalFocus={terminalFocus}
        highlights={props.highlights}
        {...props}
      />
    </Box>
  )
}
