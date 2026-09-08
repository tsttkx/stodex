import { Box, color, useTerminalFocus, useTheme } from "@anthropic/ink"
import chalk from "chalk"
import React from "react"
import { BaseTextInput } from "./BaseTextInput"
import type { BaseTextInputProps } from "./types"
import { useTextInput } from "./useTextInput"

export default function TextInput(props: BaseTextInputProps) {
  const [theme] = useTheme()
  const terminalFocus = useTerminalFocus()
  const invert = terminalFocus ? chalk.inverse : (text: string) => text
  const inputState = useTextInput({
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
    invert,
    themeText: color("text", theme),
    columns: props.columns,
    maxVisibleLines: props.maxVisibleLines,
    disableCursorMovementForUpDownKeys: props.disableCursorMovementForUpDownKeys,
    disableEscapeDoublePress: props.disableEscapeDoublePress,
    externalOffset: props.cursorOffset,
    onOffsetChange: props.onChangeCursorOffset,
    inputFilter: props.inputFilter,
    inlineGhostText: props.inlineGhostText,
    dim: chalk.dim,
  })
  return <Box><BaseTextInput inputState={inputState} terminalFocus={terminalFocus} invert={invert} {...props} /></Box>
}
