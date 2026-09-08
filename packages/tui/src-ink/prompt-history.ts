import { useCallback, useMemo, useRef, useState } from "react"
import { getModeFromInput, getValueFromInput } from "./claude/inputModes"

export type PromptMode = "prompt" | "bash"

export const getPromptMode = getModeFromInput
export const getPromptValue = getValueFromInput


export function usePromptHistory({
  entries,
  value,
  mode,
  onChange,
  onCursorChange,
}: {
  entries: readonly string[]
  value: string
  mode: PromptMode
  onChange: (value: string, mode: PromptMode) => void
  onCursorChange: (offset: number) => void
}) {
  const [historyIndex, setHistoryIndex] = useState(0)
  const historyIndexRef = useRef(0)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchIndex, setSearchIndex] = useState(0)
  const searchDraft = useRef({ value, mode })
  const draft = useRef({ value, mode })
  const valueRef = useRef(value)
  const modeRef = useRef(mode)
  valueRef.current = value
  modeRef.current = mode
  const filtered = useMemo(
    () => entries
      .map((entry) => ({ value: getPromptValue(entry), mode: getPromptMode(entry), raw: entry }))
      .filter((entry) => entry.mode === mode || mode === "prompt")
      .filter((entry, index, all) => all.findIndex((candidate) => candidate.raw === entry.raw) === index),
    [entries, mode],
  )
  const matches = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase()
    if (!query) return filtered
    return filtered.filter((entry) => entry.value.toLocaleLowerCase().includes(query))
  }, [filtered, searchQuery])
  const setEntry = useCallback((entry: { value: string; mode: PromptMode }) => {
    onChange(entry.value, entry.mode)
    onCursorChange(entry.value.length)
  }, [onChange, onCursorChange])
  const onHistoryUp = useCallback(() => {
    const index = historyIndexRef.current
    if (index === 0) draft.current = { value: valueRef.current, mode: modeRef.current }
    const next = filtered[index]
    if (!next) return
    historyIndexRef.current = index + 1
    setHistoryIndex(index + 1)
    setEntry(next)
  }, [filtered, setEntry])
  const onHistoryDown = useCallback(() => {
    const index = historyIndexRef.current
    if (index === 0) return true
    const nextIndex = index - 1
    historyIndexRef.current = nextIndex
    setHistoryIndex(nextIndex)
    if (nextIndex === 0) setEntry(draft.current)
    else {
      const next = filtered[nextIndex - 1]
      if (next) setEntry(next)
    }
    return nextIndex === 0
  }, [filtered, setEntry])
  const resetHistory = useCallback((nextValue?: string, nextMode?: PromptMode) => {
    historyIndexRef.current = 0
    setHistoryIndex(0)
    draft.current = { value: nextValue ?? valueRef.current, mode: nextMode ?? modeRef.current }
  }, [])
  const openSearch = useCallback(() => {
    searchDraft.current = { value, mode }
    setSearchQuery("")
    setSearchIndex(0)
    setSearchOpen(true)
  }, [mode, value])
  const closeSearch = useCallback(() => {
    const draft = searchDraft.current
    onChange(draft.value, draft.mode)
    onCursorChange(draft.value.length)
    setSearchOpen(false)
    setSearchQuery("")
    setSearchIndex(0)
  }, [onChange, onCursorChange])
  const acceptSearch = useCallback(() => {
    const match = matches[searchIndex]
    if (match) {
      setEntry(match)
      setSearchOpen(false)
      setSearchQuery("")
      setSearchIndex(0)
      return
    }
    closeSearch()
  }, [closeSearch, matches, searchIndex, setEntry])
  const moveSearch = useCallback((delta: number) => {
    setSearchIndex((index) => matches.length === 0 ? 0 : (index + delta + matches.length) % matches.length)
  }, [matches.length])
  return {
    historyIndex,
    onHistoryUp,
    onHistoryDown,
    resetHistory,
    searchOpen,
    searchQuery,
    setSearchQuery,
    searchIndex,
    matches,
    historyFailedMatch: searchQuery.trim().length > 0 && matches.length === 0,
    openSearch,
    closeSearch,
    acceptSearch,
    moveSearch,
  }
}
