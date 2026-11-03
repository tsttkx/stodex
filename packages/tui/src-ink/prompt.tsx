import { Box, Text, stringWidth, useKeybindings, useTerminalSize, wrapText } from "@anthropic/ink"
import type { Key } from "@anthropic/ink"
import figures from "figures"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import stripAnsi from "strip-ansi"
import { useInputBuffer } from "../src-claude/hooks/useInputBuffer"
import type { PastedContent } from "../src-claude/utils/config"
import type { StodexCommand, StodexCommandHandler } from "./command"
import {
  formatPastedTextRef,
  getPastedTextRefNumLines,
  resolvePromptSubmission,
} from "./claude-prompt"
import type { PastedText } from "./claude-prompt"
import VimTextInput from "./claude/VimTextInput"
import TextInput from "./claude/TextInput"
import { HistorySearchDialog } from "./history-search"
import { getPromptMode, getPromptValue, usePromptHistory } from "./prompt-history"
import { PromptInputFooterSuggestions } from "./suggestions"
import { useTypeahead } from "./use-typeahead"
import { isFullscreenEnvEnabled } from "./fullscreen"
import { useSetPromptOverlay } from "../src-claude/context/promptOverlayContext"
import { PromptInputQueuedCommands } from "./claude/PromptInputQueuedCommands"
import { PromptInputModeIndicator } from "./claude/PromptInputModeIndicator"
import { usePromptInputPlaceholder } from "./claude/usePromptInputPlaceholder"
import { useMaybeTruncateInput } from "./claude/useMaybeTruncateInput"
import { useNotifications } from "./notifications"
import { PromptInputHelpMenu } from "../src-claude/components/PromptInput/PromptInputHelpMenu"
import {
  enqueue,
  isQueuedCommandEditable,
  popAllEditable,
  removeByFilter,
  useCommandQueue,
} from "./claude/commandQueue"

export function PromptInput({
  value,
  active,
  busy,
  starting,
  viewingAgentName,
  viewingAgentTitle,
  commands,
  commandHandlers,
  footer,
  header,
  searchFiles,
  history = [],
  onChange,
  onSubmit,
  onExit,
  onInterrupt,
  onMessageActionsEnter,
  onCyclePermissionMode,
  onDownFromEmpty,
  hasSuppressedDialogs,
  vimEnabled = false,
  onVimModeChange,
  promptBorderColor = "promptBorder",
}: {
  value: string
  active: boolean
  busy: boolean
  starting?: boolean
  viewingAgentName?: string
  viewingAgentTitle?: string
  commands: StodexCommand[]
  commandHandlers: StodexCommandHandler[]
  footer: React.ReactNode
  header?: React.ReactNode
  searchFiles: (query: string) => Promise<string[]>
  history?: readonly string[]
  onChange: (value: string) => void
  onSubmit: (value: string, delivery?: "steer" | "queue") => void
  onExit: () => void
  onInterrupt: () => void
  onMessageActionsEnter?: () => void
  onCyclePermissionMode: () => void
  onDownFromEmpty?: () => void
  hasSuppressedDialogs?: boolean
  vimEnabled?: boolean
  onVimModeChange?: (mode: "INSERT" | "NORMAL") => void
  promptBorderColor?: React.ComponentProps<typeof Text>["backgroundColor"]
}) {
  const { columns, rows } = useTerminalSize()
  const agentLabel = viewingAgentTitle ? wrapText(viewingAgentTitle.replace(/[\r\n\t]/g, " "), Math.max(1, columns - 4), "truncate-end") : undefined
  const { addNotification } = useNotifications()
  const [cursorOffset, setCursorOffset] = useState(0)
  const [mode, setMode] = useState<"prompt" | "bash">(() => getPromptMode(value))
  const [vimMode, setVimMode] = useState<"INSERT" | "NORMAL">("INSERT")
  const [delivery, setDelivery] = useState<"steer" | "queue">("steer")
  const [helpOpen, setHelpOpen] = useState(false)
  const [isExternalEditorActive, setIsExternalEditorActive] = useState(false)
  const [stashedPrompt, setStashedPrompt] = useState<{
    text: string
    mode: "prompt" | "bash"
    cursorOffset: number
    pastedContents: Record<number, PastedText>
  }>()
  const queued = useCommandQueue()
  const queuedCommands = queued.filter(isQueuedCommandEditable).map((command) => command.value)
  const [pastedContents, setPastedContents] = useState<Record<number, PastedText>>({})
  const nextPasteID = useRef(1)
  const inputEdited = useRef(false)
  const { pushToBuffer, undo, canUndo, clearBuffer } = useInputBuffer({
    maxBufferSize: 50,
    debounceMs: 1000,
  })
  useEffect(() => {
    const edited = inputEdited.current
    inputEdited.current = false
    if (value) return
    setPastedContents({})
    nextPasteID.current = 1
    setMode("prompt")
    setVimMode("INSERT")
    if (!edited) clearBuffer()
  }, [clearBuffer, value])
  useEffect(() => {
    onVimModeChange?.(vimMode)
  }, [onVimModeChange, vimMode])
  const setHistoryValue = useCallback((next: string, nextMode: "prompt" | "bash") => {
    setMode(nextMode)
    onChange(next)
    setCursorOffset(next.length)
  }, [onChange])
  const historyState = usePromptHistory({
    entries: history,
    value,
    mode,
    onChange: setHistoryValue,
    onCursorChange: setCursorOffset,
  })
  useKeybindings(
    { "history:search": historyState.openSearch },
    { context: "Global", isActive: !historyState.searchOpen },
  )
  useKeybindings(
    { "chat:messageActions": () => onMessageActionsEnter?.() },
    { context: "Chat", isActive: active && !historyState.searchOpen },
  )
  useMaybeTruncateInput({
    input: value,
    pastedContents,
    onInputChange: onChange,
    setCursorOffset,
    setPastedContents,
  })
  useEffect(() => {
    if (queued.length === 0 || history.length === 0) return
    const historySet = new Set(history)
    removeByFilter((command) => historySet.has(command.value))
  }, [history, queued.length])
  const handleChange = useCallback((next: string) => {
    if (next === "?" && value.length === 0) {
      setHelpOpen((current) => !current)
      return
    }
    setHelpOpen(false)
    const processed = next.replaceAll("\t", "    ")
    if (value !== processed) {
      inputEdited.current = true
      pushToBuffer(value, cursorOffset, toClaudePastedContents(pastedContents), mode)
    }
    if (next.startsWith("!") && value.length === 0) {
      setMode("bash")
      onChange(getPromptValue(processed))
      setCursorOffset(Math.max(0, next.length - 1))
      return
    }
    if (mode === "bash" && processed.length === 0) setMode("prompt")
    onChange(processed)
  }, [cursorOffset, mode, onChange, pastedContents, pushToBuffer, value])

  const handleUndo = useCallback(() => {
    if (!canUndo) return
    const previousState = undo()
    if (!previousState) return
    inputEdited.current = true
    onChange(previousState.text)
    setCursorOffset(previousState.cursorOffset)
    setPastedContents(fromClaudePastedContents(previousState.pastedContents))
    setMode(previousState.mode ?? getPromptMode(previousState.text))
  }, [canUndo, onChange, undo])

  const handleExternalEditor = useCallback(async () => {
    setIsExternalEditorActive(true)
    try {
      const { editPromptInEditor } = await import("../src-claude/utils/promptEditor")
      const result = await editPromptInEditor(value, toClaudePastedContents(pastedContents))
      if (result.error) {
        addNotification({
          key: "external-editor-error",
          text: result.error,
          priority: "high",
          timeoutMs: 4_000,
        })
      }
      if (result.content === null || result.content === value) return
      pushToBuffer(value, cursorOffset, toClaudePastedContents(pastedContents), mode)
      onChange(result.content)
      setCursorOffset(result.content.length)
      setMode(getPromptMode(result.content))
    } catch (error) {
      addNotification({
        key: "external-editor-error",
        text: `External editor failed: ${error instanceof Error ? error.message : String(error)}`,
        priority: "high",
        timeoutMs: 4_000,
      })
    } finally {
      setIsExternalEditorActive(false)
    }
  }, [addNotification, cursorOffset, mode, onChange, pastedContents, pushToBuffer, value])

  const handleStash = useCallback(() => {
    if (value.trim() === "" && stashedPrompt) {
      onChange(stashedPrompt.text)
      setCursorOffset(stashedPrompt.cursorOffset)
      setPastedContents(stashedPrompt.pastedContents)
      setMode(stashedPrompt.mode)
      setStashedPrompt(undefined)
      return
    }
    if (value.trim() === "") return
    setStashedPrompt({
      text: value,
      mode,
      cursorOffset,
      pastedContents,
    })
    onChange("")
    setCursorOffset(0)
    setPastedContents({})
  }, [cursorOffset, mode, onChange, pastedContents, stashedPrompt, value])

  const chatHandlers = {
    "chat:undo": handleUndo,
    "chat:externalEditor": handleExternalEditor,
    "chat:stash": handleStash,
  }
  useKeybindings(chatHandlers, {
    context: "Chat",
    isActive: active && !historyState.searchOpen && !isExternalEditorActive,
  })
  const submit = useCallback((submitted: string) => {
    const normalized = mode === "bash" ? `!${submitted}` : submitted
    const result = resolvePromptSubmission(normalized, pastedContents, commands, commandHandlers)
    if (result.type === "empty") return
    if (result.type === "exit") {
      onExit()
      return
    }
    if (result.type === "command") {
      queueMicrotask(() => {
        onChange("")
        historyState.resetHistory("", "prompt")
        result.run(result.arguments)
      })
      return
    }
    if (delivery === "queue") {
      enqueue({ value: result.text, mode, priority: "next" })
    }
    onSubmit(result.text, delivery)
    historyState.resetHistory("", "prompt")
    setDelivery("steer")
  }, [commandHandlers, commands, delivery, historyState, mode, onChange, onExit, onSubmit, pastedContents])
  const typeahead = useTypeahead({
    input: value,
    cursorOffset,
    commands,
    searchFiles,
    onChange: handleChange,
    setCursorOffset,
    onSubmit: submit,
  })
  const isFullscreen = isFullscreenEnvEnabled()
  const overlayData = useMemo(
    () => isFullscreen && typeahead.suggestions.length > 0 ? {
      suggestions: typeahead.suggestions,
      selectedSuggestion: typeahead.selectedSuggestion,
      maxColumnWidth: typeahead.maxColumnWidth,
    } : null,
    [isFullscreen, typeahead.suggestions, typeahead.selectedSuggestion, typeahead.maxColumnWidth],
  )
  useSetPromptOverlay(overlayData)
  const placeholder = usePromptInputPlaceholder({ input: value, mode, queuedCommands, viewingAgentName })
  const handleSubmit = (submitted: string) => {
    const command = submitted.trim().match(/^\/([^\s]+)$/)?.[1]
    if (typeahead.suggestions.length > 0 && !commands.some((item) => item.name === command || item.aliases?.includes(command ?? ""))) return
    submit(submitted)
  }
  const onKeypress = useCallback((character: string, key: Key) => {
    if (starting && key.ctrl && character === "c") {
      onExit()
      return true
    }
    if (key.ctrl && character === "q") {
      setDelivery((current) => current === "steer" ? "queue" : "steer")
      return true
    }
    if (helpOpen && value.length === 0 && (key.backspace || key.delete)) {
      setHelpOpen(false)
    }
    if (key.escape && helpOpen) {
      setHelpOpen(false)
      return true
    }
    if (key.escape && value.length === 0 && queuedCommands.length > 0) {
      const combined = popAllEditable("", 0)
      if (!combined) return true
      setMode("prompt")
      onChange(combined.text)
      setCursorOffset(combined.cursorOffset)
      return true
    }
    if (typeahead.onKeypress(character, key)) return true
    if (key.return && helpOpen) setHelpOpen(false)
    return false
  }, [helpOpen, onChange, onExit, queuedCommands, starting, typeahead, value.length])
  const onHistoryUp = useCallback(() => {
    if (value.length === 0 && queuedCommands.length > 0) {
      const combined = popAllEditable("", 0)
      if (!combined) return
      setMode("prompt")
      onChange(combined.text)
      setCursorOffset(combined.cursorOffset)
      return
    }
    historyState.onHistoryUp()
  }, [historyState, onChange, queuedCommands, value.length])
  const inputProps = {
    value,
    onChange: handleChange,
    onSubmit: handleSubmit,
    onExit,
    // Keep child-page Escape behind the input's help/completion handlers.
    onCancel: starting || busy ? onInterrupt : viewingAgentName && !value ? onExit : undefined,
    onHistoryUp,
    onHistoryDown: () => {
      if (typeahead.suggestions.length === 0 && historyState.onHistoryDown() && !value) onDownFromEmpty?.()
    },
    focus: active && !historyState.searchOpen,
    showCursor: active,
    multiline: true,
    columns: Math.max(8, columns - 3),
    maxVisibleLines: Math.max(3, Math.floor(rows / 2) - 4),
    disableCursorMovementForUpDownKeys: typeahead.suggestions.length > 0,
    disableEscapeDoublePress: typeahead.suggestions.length > 0,
    cursorOffset: Math.min(cursorOffset, value.length),
    onChangeCursorOffset: setCursorOffset,
    onShiftTab: onCyclePermissionMode,
    onKeypress,
    placeholder,
    onPaste: (rawText: string) => {
      queueMicrotask(() => {
        const text = stripAnsi(rawText).replace(/\r\n?/g, "\n").replaceAll("\t", "    ")
        const numLines = getPastedTextRefNumLines(text)
        const collapse = text.length > 800 || numLines > Math.min(rows - 10, 2)
        // Restored drafts can contain IDs from before the empty-input reset.
        while (Object.hasOwn(pastedContents, nextPasteID.current)) nextPasteID.current++
        const pasteID = collapse ? nextPasteID.current++ : undefined
        const inserted = pasteID ? formatPastedTextRef(pasteID, numLines) : text
        if (pasteID) {
          setPastedContents((current) => ({
            ...current,
            [pasteID]: { id: pasteID, type: "text", content: text },
          }))
        }
        handleChange(value.slice(0, cursorOffset) + inserted + value.slice(cursorOffset))
        setCursorOffset(cursorOffset + inserted.length)
      })
    },
  }
  if (isExternalEditorActive) {
    return (
      <Box
        flexDirection="row"
        alignItems="center"
        justifyContent="center"
        borderColor={promptBorderColor}
        borderStyle="round"
        borderLeft={false}
        borderRight={false}
        borderBottom
        width="100%"
      >
        <Text dimColor italic>Save and close editor to continue...</Text>
      </Box>
    )
  }

  if (historyState.searchOpen) return <HistorySearchDialog
    initialQuery={value}
    onCancel={historyState.closeSearch}
    onSelect={(entry) => {
      historyState.closeSearch()
      setHistoryValue(getPromptValue(entry.display), getPromptMode(entry.display))
      setPastedContents(fromClaudePastedContents(entry.pastedContents ?? {}))
    }}
  />

  return (
    <Box flexDirection="column" width={columns}>
      {hasSuppressedDialogs ? (
        <Box marginTop={1} marginLeft={2}>
          <Text dimColor>Waiting for permission…</Text>
        </Box>
      ) : null}
      {stashedPrompt ? (
        <Box paddingLeft={2}>
          <Text dimColor>{figures.pointerSmall} Stashed (Ctrl+S to restore)</Text>
        </Box>
      ) : null}
      {typeahead.mentioning && !isFullscreen && typeahead.suggestions.length > 0 && (
        <Box paddingX={2}>
          <PromptInputFooterSuggestions
            suggestions={typeahead.suggestions}
            selectedSuggestion={typeahead.selectedSuggestion}
            maxColumnWidth={typeahead.maxColumnWidth}
            overlay
          />
        </Box>
      )}
      <PromptInputQueuedCommands commands={queued} />
      {header}
      {agentLabel && <Text color={promptBorderColor}>
        {"─".repeat(Math.max(0, columns - stringWidth(agentLabel) - 4))}
        <Text backgroundColor={promptBorderColor} color="inverseText"> {agentLabel} </Text>
        {"──"}
      </Text>}
      <Box
        flexDirection="row"
        alignItems="flex-start"
        justifyContent="flex-start"
        borderColor={promptBorderColor}
        borderStyle="round"
        borderLeft={false}
        borderRight={false}
        borderTop={!agentLabel}
        borderBottom
        width="100%"
      >
        <Box alignItems="flex-start" alignSelf="flex-start" flexWrap="nowrap" justifyContent="flex-start">
          <Text dimColor={busy}>{mode === "bash" ? "!" : "❯"}&nbsp;</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          {vimEnabled ? <VimTextInput {...inputProps} initialMode={vimMode} onModeChange={setVimMode} /> : <TextInput {...inputProps} />}
        </Box>
      </Box>
      <PromptInputModeIndicator mode={mode} vimMode={vimEnabled ? vimMode : undefined} delivery={delivery} isLoading={busy} />
      {typeahead.suggestions.length > 0 && !isFullscreen && !typeahead.mentioning ? (
        <Box paddingX={2} paddingY={0}>
          <PromptInputFooterSuggestions
            suggestions={typeahead.suggestions}
            selectedSuggestion={typeahead.selectedSuggestion}
            maxColumnWidth={typeahead.maxColumnWidth}
          />
        </Box>
      ) : helpOpen ? (
        <PromptInputHelpMenu dimColor fixedWidth paddingX={2} />
      ) : footer}
    </Box>
  )
}

function toClaudePastedContents(contents: Record<number, PastedText>): Record<number, PastedContent> {
  return Object.fromEntries(
    Object.entries(contents).map(([id, content]) => [id, { id: content.id, type: "text", content: content.content }]),
  )
}

function fromClaudePastedContents(contents: Record<number, PastedContent>): Record<number, PastedText> {
  return Object.fromEntries(
    Object.entries(contents)
      .filter(([, content]) => content.type === "text")
      .map(([id, content]) => [id, { id: content.id, type: "text" as const, content: content.content }]),
  )
}
