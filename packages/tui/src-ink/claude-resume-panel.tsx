import {
  Box,
  Byline,
  Divider,
  KeyboardShortcutHint,
  Text,
  useInput,
  useTerminalSize,
  useIsInsideModal,
  HIDE_CURSOR,
} from "@anthropic/ink"
import type { Session } from "@stodex-ai/sdk/v2"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { Select } from "./claude/CustomSelect"
import TextInput from "./claude/TextInput"
import { truncateToWidth } from "./claude/truncate"
import { firstGrapheme, lastGrapheme } from "./claude/intl"
import { ClaudeSearchBox } from "./claude-search-box"
import { ClaudeSpinner } from "./claude-spinner"
import { ClaudeTagTabs } from "./claude-tag-tabs"
import { claudeSessionDisplayTitle, isDefaultSessionTitle } from "./claude-resume"
import type { ResumeSession, ResumeSessionMetadata, ResumeSessionPage, ResumeSessionQuery } from "./claude-resume"
import { sessionTag } from "./claude-tag"
import { useModalOrTerminalSize } from "../src-claude/context/modalContext"
import { isEnvTruthy } from "../src-claude/utils/envUtils"
import { formatFileSize } from "../src-claude/utils/format"

type ViewMode = "list" | "search" | "rename"

export function ClaudeResumePanel({
  sessions,
  currentSessionID,
  loadMetadata,
  loadSessions,
  onRename,
  onSelect,
  onDone,
}: {
  sessions: readonly ResumeSession[]
  currentSessionID?: string
  loadMetadata: (session: Session, cachedOnly?: boolean | "title", signal?: AbortSignal) => Promise<ResumeSessionMetadata>
  loadSessions?: (query: ResumeSessionQuery, signal: AbortSignal) => Promise<ResumeSessionPage>
  onRename: (sessionID: string, title: string) => Promise<void>
  onSelect: (sessionID: string, signal: AbortSignal) => void | Promise<void>
  onDone: (message?: string) => void
}) {
  const insideModal = useIsInsideModal()
  useEffect(() => {
    if (process.stdout.isTTY && !isEnvTruthy(process.env.CLAUDE_CODE_ACCESSIBILITY)) {
      process.stdout.write(HIDE_CURSOR)
    }
  }, [])
  const { rows, columns } = useModalOrTerminalSize(useTerminalSize())
  const [page, setPage] = useState<ResumeSessionPage & { loading: boolean; error?: string }>({
    sessions: [],
    loading: !!loadSessions,
  })
  const listingRef = useRef<AbortController | undefined>(undefined)
  const retryPosition = useRef<ResumeSessionPage["next"]>(undefined)
  const resumable = useMemo(
    () =>
      (loadSessions ? page.sessions : sessions).filter(
        (session) => !session.parentID && session.id !== currentSessionID,
      ),
    [currentSessionID, sessions, loadSessions, page.sessions],
  )
  const [metadata, setMetadata] = useState<Record<string, ResumeSessionMetadata>>()
  const [viewMode, setViewMode] = useState<ViewMode>("list")
  const [query, setQuery] = useState("")
  const requestPage = (position?: ResumeSessionPage["next"]) => {
    if (!loadSessions) return
    listingRef.current?.abort()
    const controller = new AbortController()
    listingRef.current = controller
    retryPosition.current = position
    setPage((current) => ({ ...current, next: position, loading: true, error: undefined }))
    void loadSessions({ search: query.trim() || undefined, ...position }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        setPage((current) => ({
          sessions: [
            ...new Map([...current.sessions, ...result.sessions].map((session) => [session.id, session])).values(),
          ].sort((left, right) => right.time.updated - left.time.updated || right.id.localeCompare(left.id)),
          next: result.next,
          loading: false,
        }))
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setPage((current) => ({
            ...current,
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          }))
      })
  }
  useEffect(() => {
    if (!loadSessions) return
    requestPage()
    return () => listingRef.current?.abort()
  }, [loadSessions, query])
  const [cursorOffset, setCursorOffset] = useState(0)
  const [selectedTagIndex, setSelectedTagIndex] = useState(0)
  const [focusedSessionID, setFocusedSessionID] = useState<string>()
  const [renameValue, setRenameValue] = useState("")
  const [renameCursorOffset, setRenameCursorOffset] = useState(0)
  const [renameError, setRenameError] = useState<string>()
  const renamingRef = useRef<AbortController | undefined>(undefined)
  const [restoring, setRestoring] = useState<string>()
  const [restoreError, setRestoreError] = useState<string>()
  const restoringRef = useRef<AbortController | undefined>(undefined)
  useEffect(
    () => () => {
      restoringRef.current?.abort()
      renamingRef.current?.abort()
    },
    [],
  )

  const cancelRename = () => {
    renamingRef.current?.abort()
    renamingRef.current = undefined
    setRenameValue("")
    setRenameError(undefined)
    setViewMode("list")
  }

  useEffect(() => {
    let active = true
    if (!loadSessions) setMetadata(undefined)
    void Promise.all(
      resumable.map(
        async (session) => [session.id, await loadMetadata(session, !!loadSessions).catch(() => ({}))] as const,
      ),
    ).then((items) => {
      if (active) setMetadata(previous => Object.fromEntries(items.map(([id, item]) => [id, { ...previous?.[id], ...item }])))
    })
    return () => {
      active = false
    }
  }, [loadMetadata, loadSessions, resumable])

  const logs = useMemo(() => {
    if (!metadata) return []
    return resumable.flatMap((session) => {
      const details = metadata[session.id]
      const title =
        claudeSessionDisplayTitle(session, details?.firstPrompt) || (loadSessions ? session.title || session.id : "")
      if (!title) return []
      return [{ session, title, messageCount: details?.messageCount, tag: sessionTag(session.metadata) }]
    })
  }, [metadata, resumable, loadSessions])
  const tags = useMemo(
    () => ["All", ...[...new Set(logs.flatMap((log) => (log.tag ? [log.tag] : [])))].toSorted()],
    [logs],
  )
  const selectedTag = tags[selectedTagIndex] ?? "All"
  const filtered = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase()
    return logs.filter((log) => {
      if (selectedTag !== "All" && log.tag !== selectedTag) return false
      if (!normalized) return true
      return `${log.title} ${log.tag ?? ""} ${log.session.directory}`.toLocaleLowerCase().includes(normalized)
    })
  }, [logs, query, selectedTag])

  useEffect(() => {
    if (!metadata || logs.length > 0 || (loadSessions && (page.loading || page.error || page.next || query))) return
    onDone("No conversations found to resume")
  }, [logs.length, metadata, onDone, loadSessions, page.loading, page.error, page.next, query])
  const visibleCount = Math.max(1, Math.floor((rows - 10 - (tags.length > 1 ? 1 : 0) - (restoreError ? 1 : 0)) / 3))
  const focusedIndex = Math.max(1, filtered.findIndex((log) => log.session.id === focusedSessionID) + 1)
  const loadedTitles = useRef(new Set<string>())
  const visibleTitles = filtered.slice(Math.max(0, focusedIndex - visibleCount), Math.max(visibleCount, focusedIndex))
    .filter(log => isDefaultSessionTitle(log.session.title) && log.session.metadata?.manualTitle !== log.session.title)
  const visibleTitleKey = JSON.stringify(visibleTitles.map(log => [log.session.id, log.session.time.updated]))
  useEffect(() => {
    if (!loadSessions) return
    const controller = new AbortController()
    for (const { session } of visibleTitles) {
      const key = `${session.id}:${session.time.updated}`
      if (loadedTitles.current.has(key)) continue
      void loadMetadata(session, "title", controller.signal).then(details => {
        if (controller.signal.aborted) return
        loadedTitles.current.add(key)
        setMetadata(previous => ({ ...previous, [session.id]: { ...previous?.[session.id], ...details } }))
      }).catch(() => undefined)
    }
    return () => controller.abort()
  }, [visibleTitleKey, loadMetadata, loadSessions])

  useEffect(() => {
    if (focusedSessionID === "resume:more" && (page.next || page.error)) return
    if (!filtered.some((log) => log.session.id === focusedSessionID)) setFocusedSessionID(filtered[0]?.session.id)
  }, [filtered, focusedSessionID, page.next, page.error])

  useInput((input, key, event) => {
    if (loadSessions && page.loading && page.sessions.length === 0 && key.escape) {
      event.stopImmediatePropagation()
      listingRef.current?.abort()
      onDone("Resume cancelled")
      return
    }
    if (restoring) {
      if (key.escape) {
        event.stopImmediatePropagation()
        restoringRef.current?.abort()
        onDone("Resume cancelled")
      }
      return
    }
    if (viewMode === "rename") {
      if (key.escape) {
        event.stopImmediatePropagation()
        cancelRename()
      }
      return
    }
    if (key.tab && tags.length > 1) {
      event.stopImmediatePropagation()
      setSelectedTagIndex((current) => (current + (key.shift ? tags.length - 1 : 1)) % tags.length)
      return
    }
    if (key.ctrl && input.toLocaleLowerCase() === "r" && focusedSessionID && focusedSessionID !== "resume:more") {
      event.stopImmediatePropagation()
      const title = logs.find((log) => log.session.id === focusedSessionID)?.title ?? ""
      setRenameValue(title)
      setRenameError(undefined)
      setRenameCursorOffset(title.length)
      setViewMode("rename")
      return
    }
    if (viewMode === "list") {
      if (!key.ctrl && !key.meta && input.length > 0 && !key.return && !key.escape) {
        event.stopImmediatePropagation()
        setQuery(input)
        setCursorOffset(input.length)
        setViewMode("search")
      }
      return
    }
    if (key.escape) {
      event.stopImmediatePropagation()
      setQuery("")
      setCursorOffset(0)
      setViewMode("list")
      return
    }
    if (key.leftArrow) {
      event.stopImmediatePropagation()
      setCursorOffset((current) => current - lastGrapheme(query.slice(0, current)).length)
      return
    }
    if (key.rightArrow) {
      event.stopImmediatePropagation()
      setCursorOffset((current) => current + firstGrapheme(query.slice(current)).length)
      return
    }
    if (key.backspace || key.delete) {
      event.stopImmediatePropagation()
      if (cursorOffset === 0) return
      const previous = cursorOffset - lastGrapheme(query.slice(0, cursorOffset)).length
      setQuery((current) => current.slice(0, previous) + current.slice(cursorOffset))
      setCursorOffset(previous)
      return
    }
    if (!key.ctrl && !key.meta && input.length > 0 && !key.return) {
      event.stopImmediatePropagation()
      setQuery((current) => current.slice(0, cursorOffset) + input + current.slice(cursorOffset))
      setCursorOffset((current) => current + input.length)
    }
  })

  if (restoring) {
    return (
      <Box flexDirection="column">
        {!insideModal && <Divider color="suggestion" />}
        <Box flexDirection="column" paddingX={insideModal ? 0 : 2} paddingY={1}>
          <Text bold color="suggestion">
            Resume session
          </Text>
          <Box marginTop={1}>
            <ClaudeSpinner />
            <Text> Resuming conversation…</Text>
          </Box>
        </Box>
      </Box>
    )
  }
  if (!metadata || (loadSessions && page.loading && page.sessions.length === 0)) {
    return (
      <Box>
        <ClaudeSpinner />
        <Text> Loading conversations…</Text>
      </Box>
    )
  }
  if (logs.length === 0 && !loadSessions) return null
  if (viewMode === "rename") {
    const focused = logs.find((log) => log.session.id === focusedSessionID)
    return (
      <Box flexDirection="column">
        {!insideModal && <Divider color="suggestion" />}
        <Box paddingX={2} paddingTop={1} flexDirection="column">
          <Text bold>Rename session:</Text>
          <Box paddingTop={1}>
            <TextInput
              value={renameValue}
              onChange={setRenameValue}
              onSubmit={() => {
                if (!focused || !renameValue.trim() || renamingRef.current) return
                const controller = new AbortController()
                renamingRef.current = controller
                setRenameError(undefined)
                void onRename(focused.session.id, renameValue.trim())
                  .then(() => {
                    if (controller.signal.aborted) return
                    if (loadSessions)
                      setPage((current) => ({
                        ...current,
                        sessions: current.sessions.map((session) =>
                          session.id === focused.session.id
                            ? {
                                ...session,
                                title: renameValue.trim(),
                                metadata: { ...session.metadata, manualTitle: renameValue.trim() },
                              }
                            : session,
                        ),
                      }))
                    setViewMode("list")
                  })
                  .catch((error: unknown) => {
                    if (!controller.signal.aborted)
                      setRenameError(error instanceof Error ? error.message : String(error))
                  })
                  .finally(() => {
                    if (renamingRef.current === controller) renamingRef.current = undefined
                  })
              }}
              onExit={cancelRename}
              placeholder={focused?.title ?? "Enter new session name"}
              columns={Math.max(1, columns - 4)}
              cursorOffset={renameCursorOffset}
              onChangeCursorOffset={setRenameCursorOffset}
              showCursor
              focus
            />
          </Box>
          {renameError ? <Text color="error">{renameError}</Text> : null}
          <Text dimColor italic>
            <Byline>
              <KeyboardShortcutHint shortcut="Enter" action="save" />
              <KeyboardShortcutHint shortcut="Esc" action="cancel" />
            </Byline>
          </Text>
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" height={Math.max(1, rows - 1)}>
      {!insideModal && (
        <Box flexShrink={0}>
          <Divider color="suggestion" />
        </Box>
      )}
      <Box flexShrink={0}>
        <Text> </Text>
      </Box>
      {tags.length > 1 ? (
        <ClaudeTagTabs tabs={tags} selectedIndex={selectedTagIndex} availableWidth={columns} />
      ) : (
        <Box flexShrink={0}>
          <Text bold color="suggestion">
            Resume Session
            {viewMode === "list" && filtered.length > visibleCount ? (
              <Text dimColor>
                {" "}
                ({focusedIndex} of {filtered.length})
              </Text>
            ) : null}
          </Text>
        </Box>
      )}
      <ClaudeSearchBox query={query} isFocused={viewMode === "search"} cursorOffset={cursorOffset} />
      {restoreError ? (
        <Text color="error" wrap="truncate-end">
          {restoreError}
        </Text>
      ) : null}
      {page.error ? (
        <Text color="error" wrap="truncate-end">
          {page.error}
        </Text>
      ) : null}
      <Box flexShrink={0}>
        <Text> </Text>
      </Box>
      {filtered.length === 0 && !page.next && !page.error ? (
        <Box paddingLeft={1}>
          <Text dimColor italic>
            No matching sessions found.
          </Text>
        </Box>
      ) : (
        <Select
          key={`${selectedTag}:${query}`}
          options={[
            ...filtered.map((log) => ({
              value: log.session.id,
              label: truncateToWidth(log.title.replace(/\s+/g, " ").trim(), Math.max(30, columns - 4)),
              description: `${relativeTime(log.session.time.updated)}${log.session.fileSize === undefined ? "" : ` · ${formatFileSize(log.session.fileSize)}`}${log.messageCount === undefined ? "" : ` · ${log.messageCount} messages`}${log.tag ? ` · #${log.tag}` : ""}`,
              dimDescription: true,
            })),
            ...(loadSessions && (page.next || page.error)
              ? [
                  {
                    value: "resume:more",
                    label: page.loading
                      ? "Loading conversations…"
                      : page.error
                        ? "Retry loading conversations"
                        : "Load more conversations",
                    description: "",
                    dimDescription: true,
                  },
                ]
              : []),
          ]}
          onChange={(sessionID) => {
            if (sessionID === "resume:more") {
              if (!page.loading) requestPage(page.error ? retryPosition.current : page.next)
              return
            }
            if (restoringRef.current) return
            const controller = new AbortController()
            restoringRef.current = controller
            setRestoreError(undefined)
            setRestoring(sessionID)
            void Promise.resolve()
              .then(() => onSelect(sessionID, controller.signal))
              .catch((error: unknown) => {
                if (controller.signal.aborted) return
                setRestoreError(error instanceof Error ? error.message : String(error))
              })
              .finally(() => {
                restoringRef.current = undefined
                setRestoring(undefined)
              })
          }}
          onFocus={setFocusedSessionID}
          onCancel={
            viewMode === "search"
              ? () => {
                  setQuery("")
                  setCursorOffset(0)
                  setViewMode("list")
                }
              : () => onDone("Resume cancelled")
          }
          defaultFocusValue={focusedSessionID}
          visibleOptionCount={visibleCount}
          layout="expanded"
        />
      )}
      <Box paddingLeft={2}>
        <Text dimColor>
          <Byline>
            {viewMode === "search" ? <Text>Type to Search</Text> : null}
            <KeyboardShortcutHint shortcut="Enter" action="select" />
            {viewMode === "list" ? <KeyboardShortcutHint shortcut="Ctrl+R" action="rename" /> : null}
            <KeyboardShortcutHint shortcut="Esc" action={viewMode === "search" ? "clear" : "cancel"} />
          </Byline>
        </Text>
      </Box>
    </Box>
  )
}

function relativeTime(updated: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - updated) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`
  if (seconds < 604_800) return `${Math.floor(seconds / 86_400)}d ago`
  return new Intl.RelativeTimeFormat("en", { numeric: "always" }).format(-Math.floor(seconds / 604_800), "week")
}
