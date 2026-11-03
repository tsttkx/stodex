import { stringWidth } from "@anthropic/ink"
import type { Key } from "@anthropic/ink"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  applyCommandSuggestion,
  generateCommandSuggestions,
  getCommandName,
} from "./claude-command-suggestions"
import type { StodexCommand } from "./ccb-bridge"
import type { SuggestionItem } from "./suggestions"

type CompletionContext =
  | { kind: "command"; query: string }
  | { kind: "mention"; query: string; start: number }

export function useTypeahead({
  input,
  cursorOffset,
  commands,
  searchFiles,
  onChange,
  setCursorOffset,
  onSubmit,
}: {
  input: string
  cursorOffset: number
  commands: StodexCommand[]
  searchFiles: (query: string) => Promise<string[]>
  onChange: (value: string) => void
  setCursorOffset: (offset: number) => void
  onSubmit: (value: string, acceptedSuggestion?: boolean) => void
}) {
  const context = useMemo(() => completionContext(input, cursorOffset), [cursorOffset, input])
  const mentionQuery = context?.kind === "mention" ? context.query : undefined
  const [result, setResult] = useState<{ query: string; files: string[] }>()
  const [selection, setSelection] = useState<{ input: string; index: number }>()
  const pending = useRef(selection)
  const [dismissed, setDismissed] = useState<string>()

  useEffect(() => {
    if (mentionQuery === undefined) {
      setResult(undefined)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void searchFiles(mentionQuery).then(
        (items) => {
          if (!cancelled) setResult({ query: mentionQuery, files: items.slice(0, 30) })
        },
        () => {
          if (!cancelled) setResult({ query: mentionQuery, files: [] })
        },
      )
    }, mentionQuery ? 60 : 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mentionQuery, searchFiles])

  const all = useMemo(() => {
    if (!context) return []
    if (context.kind === "command") {
      return generateCommandSuggestions(`/${context.query}`, commands).map((item): SuggestionItem => ({
        ...item,
        kind: "command",
        value: item.metadata && typeof item.metadata === "object" && "name" in item.metadata
          ? getCommandName(item.metadata as StodexCommand)
          : item.displayText.slice(1),
      }))
    }
    if (result?.query !== context.query) return []
    return result.files.map((file): SuggestionItem => ({
      id: `file-${file}`,
      displayText: file,
      kind: /[\\/]$/.test(file) ? "directory" : "file",
      value: file,
    })).slice(0, 30)
  }, [commands, context, result])
  const suggestions = dismissed === input ? [] : all
  const initial = context?.kind === "mention" ? -1 : 0
  const selectedSuggestion = Math.min(selection?.input === input ? selection.index : initial, suggestions.length - 1)
  useEffect(() => {
    if (dismissed !== input) setDismissed(undefined)
    if (pending.current?.input !== input) {
      pending.current = undefined
      setSelection(undefined)
    }
  }, [input, dismissed])

  const accept = useCallback((index: number, execute: boolean) => {
    const suggestion = suggestions[index]
    if (!suggestion || !context) return
    if (suggestion.kind === "command") {
      applyCommandSuggestion(
        suggestion,
        execute,
        commands,
        onChange,
        setCursorOffset,
        onSubmit,
      )
      return
    }

    if (context.kind !== "mention") return
    const mention = /\s/.test(suggestion.value) ? `@"${suggestion.value}" ` : `@${suggestion.value} `
    const value = input.slice(0, context.start) + mention + input.slice(cursorOffset)
    onChange(value)
    setCursorOffset(context.start + mention.length)
  }, [context, cursorOffset, input, onChange, onSubmit, setCursorOffset, suggestions])

  const onKeypress = useCallback((character: string, key: Key) => {
    if (suggestions.length === 0) {
      if (context?.kind !== "mention" || dismissed === input || result?.query === context.query) return false
      if (key.escape) setDismissed(input)
      return key.escape || (key.return && !key.shift && !key.meta)
    }
    const index = Math.min(pending.current?.input === input ? pending.current.index : initial, suggestions.length - 1)
    const select = (index: number) => {
      pending.current = { input, index }
      setSelection(pending.current)
    }
    if (key.upArrow || (key.ctrl && character === "p")) {
      select(index <= 0 ? suggestions.length - 1 : index - 1)
      return true
    }
    if (key.downArrow || (key.ctrl && character === "n")) {
      select(index >= suggestions.length - 1 ? 0 : index + 1)
      return true
    }
    if (key.tab || key.rightArrow) {
      accept(Math.max(0, index), false)
      return true
    }
    if (key.return && !key.shift && !key.meta) {
      accept(Math.max(0, index), true)
      return true
    }
    if (key.escape) {
      setDismissed(input)
      pending.current = undefined
      setSelection(undefined)
      return true
    }
    return false
  }, [accept, context, dismissed, initial, input, result, suggestions.length])

  return {
    suggestions,
    mentioning: context?.kind === "mention",
    selectedSuggestion,
    onKeypress,
    maxColumnWidth: suggestions.reduce((width, item) => Math.max(width, stringWidth(item.displayText) + 5), 0),
  }
}

function completionContext(input: string, cursorOffset: number): CompletionContext | undefined {
  const before = input.slice(0, cursorOffset)
  const command = before.match(/^\/([^\s]*)$/)
  if (command) return { kind: "command", query: command[1] ?? "" }
  const mention = before.match(/(^|\s)@(?:"([^"]*)|([^\s"]*))$/)
  if (!mention || mention.index === undefined) return
  return {
    kind: "mention",
    query: mention[2] ?? mention[3] ?? "",
    start: mention.index + (mention[1]?.length ?? 0),
  }
}
