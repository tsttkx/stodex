import React, { useCallback, useEffect, useRef, useState } from "react"
import { Box, ScrollBox, Text, useTerminalSize } from "@anthropic/ink"
import type { Key, ScrollBoxHandle } from "@anthropic/ink"
import type { AgentViewInfo, AgentViewPeek } from "@opencode-ai/sdk/v2"
import TextInput from "./claude/TextInput"
import { useAppActions } from "./state"
import { Identifier } from "./id"
import { AgentViewRequest } from "./agent-view-request"
import { ScrollKeybindingHandler } from "../src-claude/components/ScrollKeybindingHandler"

const groups = [
  { label: "Pinned", matches: (item: AgentViewInfo) => item.pinned },
  { label: "Needs input", matches: (item: AgentViewInfo) => !item.pinned && item.status === "needs_input" },
  { label: "Working", matches: (item: AgentViewInfo) => !item.pinned && item.status === "working" },
  {
    label: "Completed",
    matches: (item: AgentViewInfo) => !item.pinned && !["needs_input", "working"].includes(item.status),
  },
]

export function AgentViewPanel({
  onDone,
  onAttach,
  initialSessionID,
}: {
  onDone: () => void | Promise<void>
  onAttach: (session: AgentViewInfo) => Promise<void>
  initialSessionID?: string
}) {
  const actions = useAppActions()
  const { columns, rows } = useTerminalSize()
  const [items, setItems] = useState<AgentViewInfo[]>([])
  const [selected, setSelected] = useState(initialSessionID)
  const [text, setText] = useState("")
  const [cursorOffset, setCursorOffset] = useState(0)
  const [peek, setPeek] = useState<AgentViewPeek>()
  const [peeking, setPeeking] = useState<string>()
  const [renaming, setRenaming] = useState<string>()
  const [review, setReview] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [refreshError, setRefreshError] = useState<string>()
  const [remove, setRemove] = useState<{ sessionID: string; until: number }>()
  const live = useRef(true)
  const working = useRef(false)
  const refreshPending = useRef(false)
  const peekTarget = useRef<string | undefined>(undefined)
  const scroll = useRef<ScrollBoxHandle>(null)
  const submission = useRef<{ text: string; target?: string; sessionID: string; messageID: string } | undefined>(
    undefined,
  )
  const sections = groups
    .map((group) => ({ ...group, entries: items.filter(group.matches) }))
    .filter((group) => group.entries.length)
  const ordered = sections.flatMap((group) => group.entries)
  const index = Math.max(
    0,
    ordered.findIndex((item) => item.sessionID === selected),
  )
  const current = peeking ? (peek?.info ?? ordered.find((item) => item.sessionID === peeking)) : ordered[index]
  const refreshPeek = useCallback(
    async (sessionID: string) => {
      const updated = await actions.agentView.peek(sessionID)
      if (live.current && peekTarget.current === sessionID) setPeek(updated)
    },
    [actions.agentView],
  )
  const refresh = useCallback(async () => {
    if (refreshPending.current) return
    refreshPending.current = true
    await actions.agentView
      .list()
      .then(async (updated) => {
        if (!live.current) return
        setItems(updated)
        setRefreshError(undefined)
        if (peekTarget.current) await refreshPeek(peekTarget.current)
      })
      .catch((cause: unknown) => {
        if (live.current) setRefreshError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        refreshPending.current = false
      })
  }, [actions.agentView, refreshPeek])
  useEffect(() => {
    live.current = true
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, 2000)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [refresh])
  useEffect(() => {
    if (!remove) return
    const timer = setTimeout(() => setRemove(undefined), Math.max(0, remove.until - Date.now()))
    return () => clearTimeout(timer)
  }, [remove])
  const selectedRow = sections.reduce(
    (result, group) => {
      const offset = group.entries.findIndex((item) => item.sessionID === current?.sessionID)
      return result.found
        ? result
        : offset >= 0
          ? { row: result.row + offset + 1, found: true }
          : { row: result.row + group.entries.length + 1, found: false }
    },
    { row: 0, found: false },
  ).row
  useEffect(() => {
    if (peeking) return
    const timer = setTimeout(() => {
      const viewport = scroll.current
      if (!viewport) return
      if (selectedRow < viewport.getScrollTop()) viewport.scrollTo(selectedRow)
      if (selectedRow >= viewport.getScrollTop() + viewport.getViewportHeight())
        viewport.scrollTo(selectedRow - viewport.getViewportHeight() + 1)
    }, 0)
    return () => clearTimeout(timer)
  }, [selectedRow, rows, peeking])
  const run = (operation: () => Promise<unknown>, complete?: () => void) => {
    if (working.current) return
    working.current = true
    setBusy(true)
    setError(undefined)
    void operation()
      .then(() => refresh())
      .then(() => {
        if (live.current) complete?.()
      })
      .catch((cause: unknown) => {
        if (live.current) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        working.current = false
        if (live.current) setBusy(false)
      })
  }
  const openPeek = (sessionID?: string) => {
    peekTarget.current = sessionID
    setPeeking(sessionID)
    setPeek(undefined)
    setReview(undefined)
    scroll.current?.scrollTo(0)
    if (sessionID) run(() => refreshPeek(sessionID))
  }
  const onKeypress = (character: string, key: Key) => {
    if (key.escape) {
      if (remove) {
        setRemove(undefined)
        return true
      }
      if (renaming) {
        setRenaming(undefined)
        setText("")
        setCursorOffset(0)
        return true
      }
      if (peeking) {
        openPeek()
        setText("")
        setCursorOffset(0)
        return true
      }
      if (!working.current)
        run(async () => {
          await onDone()
        })
      return true
    }
    if (working.current) return true
    if (key.tab && peeking && peek?.requests) {
      setReview(peek.requests.permissions[0]?.id ?? peek.requests.questions[0]?.id)
      return true
    }
    if (key.pageUp || key.pageDown) {
      scroll.current?.scrollBy((key.pageUp ? -1 : 1) * Math.max(1, (scroll.current?.getViewportHeight() ?? 1) - 1))
      return true
    }
    if (text || renaming) return false
    if (key.upArrow || key.downArrow) {
      const next = ordered[Math.min(ordered.length - 1, Math.max(0, index + (key.upArrow ? -1 : 1)))]
      if (next) {
        setSelected(next.sessionID)
        setRemove(undefined)
        if (peeking) openPeek(next.sessionID)
      }
      return true
    }
    if (!current) return false
    if (character === " " && !peeking) {
      openPeek(current.sessionID)
      return true
    }
    if (key.return || key.rightArrow) {
      run(() => onAttach(current))
      return true
    }
    if (key.ctrl && character === "t") {
      run(() => actions.agentView.update(current.sessionID, { pinned: !current.pinned }))
      return true
    }
    if (key.ctrl && character === "r") {
      setRenaming(current.sessionID)
      setText(current.title)
      setCursorOffset(current.title.length)
      return true
    }
    if (key.ctrl && character === "x") {
      if (remove?.sessionID === current.sessionID && remove.until > Date.now()) {
        setRemove(undefined)
        run(async () => {
          await actions.agentView.update(current.sessionID, { removed: true })
          if (peekTarget.current === current.sessionID) openPeek()
        })
        return true
      }
      setRemove(undefined)
      run(
        () => actions.agentView.stop(current.sessionID),
        () => {
          setRemove({ sessionID: current.sessionID, until: Date.now() + 2000 })
        },
      )
      return true
    }
    return false
  }
  const submit = () => {
    if (!text.trim() || working.current) return
    const prompt = text
    if (renaming) {
      run(async () => {
        await actions.agentView.update(renaming, { title: prompt.trim() })
        if (live.current) {
          setRenaming(undefined)
          setText("")
          setCursorOffset(0)
        }
      })
      return
    }
    // A transport retry keeps its admission IDs; a successful new submission gets new IDs.
    if (submission.current?.text !== prompt || submission.current.target !== peeking)
      submission.current = {
        text: prompt,
        target: peeking,
        sessionID: Identifier.descending("session"),
        messageID: Identifier.ascending("message"),
      }
    const request = submission.current
    run(async () => {
      if (request.target) await actions.agentView.reply(request.target, prompt, request.messageID)
      else {
        const item = await actions.agentView.dispatch(prompt, request)
        if (live.current) setSelected(item.sessionID)
      }
      submission.current = undefined
      if (live.current) {
        setText("")
        setCursorOffset(0)
      }
    })
  }
  const notice = error ?? refreshError ?? (peeking ? peek?.info.error : current?.error)
  const request = review
    ? [...(peek?.requests?.permissions ?? []), ...(peek?.requests?.questions ?? [])].find((item) => item.id === review)
    : undefined
  return (
    <Box flexDirection="column" paddingX={1} height={rows} overflow="hidden">
      <Text bold color="claude">
        Agent View
      </Text>
      <Text dimColor wrap="truncate-end">
        Independent local sessions · {items.length} sessions
      </Text>
      <ScrollKeybindingHandler scrollRef={scroll} isActive />
      <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexShrink={1}>
        {request && peeking ? (
          <AgentViewRequest
            key={request.id}
            request={request}
            busy={busy}
            onBack={() => setReview(undefined)}
            onAnswer={(answer) =>
              run(async () => {
                await actions.agentView.answer(peeking, answer)
                if (live.current) setReview(undefined)
              })
            }
          />
        ) : peeking ? (
          <>
            <Text bold wrap="truncate-end">
              {peek?.info.title ?? current?.title} · {peek?.info.status.replaceAll("_", " ") ?? "Loading…"}
            </Text>
            {peek?.requests?.permissions.map((request) => (
              <Text key={request.id} color="warning">
                Permission: {request.action} · {request.resources.join(", ")}
              </Text>
            ))}
            {peek?.requests?.questions.flatMap((request) =>
              request.questions.map((question, index) => (
                <Text key={`${request.id}:${index}`} color="warning">
                  {question.question}
                </Text>
              )),
            )}
            {peek?.requests?.questions.length || peek?.requests?.permissions.length ? (
              <Text bold>Tab review pending requests</Text>
            ) : null}
            <Text wrap="wrap">{peek?.text || (peek ? "No output yet." : "Loading output…")}</Text>
          </>
        ) : (
          sections.map((group) => (
            <Box key={group.label} flexDirection="column" flexShrink={0}>
              <Text bold>{group.label}</Text>
              {group.entries.map((item) => (
                <Box key={item.sessionID} height={1} flexShrink={0}>
                  <Box flexGrow={1} flexShrink={1}>
                    <Text color={item.sessionID === current?.sessionID ? "claude" : undefined} wrap="truncate-end">
                      {item.sessionID === current?.sessionID ? "❯" : " "}{" "}
                      {item.status === "completed"
                        ? "✓"
                        : item.status === "working"
                          ? "◌"
                          : item.status === "needs_input"
                            ? "!"
                            : item.status === "failed"
                              ? "×"
                              : item.status === "stopped"
                                ? "■"
                                : "○"}{" "}
                      {item.pinned ? "★ " : ""}
                      {item.title}
                    </Text>
                  </Box>
                  <Text dimColor> {item.status.replaceAll("_", " ")}</Text>
                </Box>
              ))}
            </Box>
          ))
        )}
        {!peeking && items.length === 0 && (
          <Text dimColor>No background sessions. Enter a task below to start one.</Text>
        )}
      </ScrollBox>
      {notice && (
        <Text color="error" wrap="truncate-end">
          {notice}
        </Text>
      )}
      {remove && (
        <Text color="warning" wrap="truncate-end">
          Ctrl+X again to remove this session · Esc cancel
        </Text>
      )}
      {busy && <Text dimColor>Connecting…</Text>}
      {!request && (
        <Box borderStyle="single" borderLeft={false} borderRight={false} flexShrink={0}>
          <Text>{renaming ? "Name: " : "❯ "}</Text>
          <TextInput
            value={text}
            onChange={setText}
            onSubmit={submit}
            focus
            showCursor
            onKeypress={onKeypress}
            disableEscapeDoublePress
            disableCursorMovementForUpDownKeys={!text}
            columns={Math.max(1, columns - (renaming ? 8 : 4))}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            placeholder={
              peeking
                ? `Reply to ${peek?.info.title ?? current?.title ?? "session"}`
                : "Send a new task to the background"
            }
          />
        </Box>
      )}
      <Text dimColor wrap="truncate-end">
        {renaming
          ? "Enter rename · Esc cancel"
          : peeking
            ? "↑/↓ session · PgUp/PgDn scroll · Enter reply/attach · → attach · Esc back"
            : "↑/↓ select · Space peek · Enter attach · Ctrl+T pin · Ctrl+R rename · Ctrl+X stop · Esc close"}
      </Text>
    </Box>
  )
}
