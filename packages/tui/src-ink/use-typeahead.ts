import { stringWidth } from "@anthropic/ink"
import type { Key } from "@anthropic/ink"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
  const [files, setFiles] = useState<string[]>([])
  const [selected, setSelected] = useState(0)
  const dismissed = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (mentionQuery === undefined) {
      setFiles([])
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void searchFiles(mentionQuery).then(
        (items) => {
          if (!cancelled) setFiles(items.slice(0, 30))
        },
        () => {
          if (!cancelled) setFiles([])
        },
      )
    }, 60)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mentionQuery, searchFiles])

  const all = useMemo(() => {
    if (!context) return []
    if (context.kind === "command") {
      const query = context.query.toLowerCase()
      return commands
        .filter((command) => `${command.name} ${command.description ?? ""}`.toLowerCase().includes(query))
        .toSorted((left, right) => Number(!left.name.toLowerCase().startsWith(query)) - Number(!right.name.toLowerCase().startsWith(query)))
        .slice(0, 30)
        .map((command): SuggestionItem => ({
          id: `command-${command.name}`,
          displayText: `/${command.name}`,
          description: command.description,
          tag: command.run ? "local" : undefined,
          kind: "command",
          value: command.name,
        }))
    }
    return files.map((file): SuggestionItem => ({
      id: `file-${file}`,
      displayText: file,
      description: "file",
      kind: "file",
      value: file,
    })).slice(0, 30)
  }, [commands, context, files])
  const suggestions = dismissed.current === input ? [] : all
  const selectedSuggestion = suggestions.length === 0 ? 0 : Math.min(selected, suggestions.length - 1)

  useEffect(() => setSelected(0), [context?.kind, context?.query])

  const accept = useCallback((execute: boolean) => {
    const suggestion = suggestions[selectedSuggestion]
    if (!suggestion || !context) return
    if (suggestion.kind === "command") {
      const value = `/${suggestion.value}`
      if (execute) {
        setTimeout(() => {
          onChange("")
          setCursorOffset(0)
          onSubmit(value, true)
        }, 0)
        return
      }
      onChange(`${value} `)
      setCursorOffset(value.length + 1)
      return
    }

    if (context.kind !== "mention") return
    const mention = suggestion.value.includes(" ") ? `@\"${suggestion.value}\" ` : `@${suggestion.value} `
    const value = input.slice(0, context.start) + mention + input.slice(cursorOffset)
    onChange(value)
    setCursorOffset(context.start + mention.length)
  }, [context, cursorOffset, input, onChange, onSubmit, selectedSuggestion, setCursorOffset, suggestions])

  const onKeypress = useCallback((character: string, key: Key) => {
    if (suggestions.length === 0) return false
    if (key.upArrow || (key.ctrl && character === "p")) {
      setSelected((value) => value <= 0 ? suggestions.length - 1 : value - 1)
      return true
    }
    if (key.downArrow || (key.ctrl && character === "n")) {
      setSelected((value) => value >= suggestions.length - 1 ? 0 : value + 1)
      return true
    }
    if (key.tab || key.rightArrow) {
      accept(false)
      return true
    }
    if (key.return && !key.shift && !key.meta) {
      accept(true)
      return true
    }
    if (key.escape) {
      dismissed.current = input
      setSelected(0)
      return true
    }
    return false
  }, [accept, input, suggestions.length])

  return {
    suggestions,
    selectedSuggestion,
    onKeypress,
    maxColumnWidth: suggestions.reduce((width, item) => Math.max(width, stringWidth(item.displayText) + 5), 0),
  }
}

function completionContext(input: string, cursorOffset: number): CompletionContext | undefined {
  const before = input.slice(0, cursorOffset)
  const command = before.match(/^\/([^\s]*)$/)
  if (command) return { kind: "command", query: command[1] ?? "" }
  const mention = before.match(/(^|\s)@([^\s"]*)$/)
  if (!mention || mention.index === undefined) return
  return {
    kind: "mention",
    query: mention[2] ?? "",
    start: mention.index + (mention[1]?.length ?? 0),
  }
}
