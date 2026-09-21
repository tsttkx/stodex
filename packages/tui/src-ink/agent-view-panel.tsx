import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Box, ScrollBox, Text, useAnimationFrame, useDoublePress, useInput, useTerminalSize } from "@anthropic/ink"
import type { Key, ScrollBoxHandle } from "@anthropic/ink"
import type { AgentViewInfo, AgentViewPeek } from "@opencode-ai/sdk/v2"
import TextInput from "./claude/TextInput"
import { selectModel, useAppActions, useAppState } from "./state"
import { StodexLogo } from "./stodex-logo"
import packageInfo from "../package.json"
import { Identifier } from "./id"
import { AgentViewRequest } from "./agent-view-request"
import { ScrollKeybindingHandler } from "../src-claude/components/ScrollKeybindingHandler"

const groups = [
  { label: "Pinned", matches: (item: AgentViewInfo) => item.pinned },
  { label: "Needs input", matches: (item: AgentViewInfo) => !item.pinned && ["needs_input", "idle"].includes(item.status) },
  { label: "Working", matches: (item: AgentViewInfo) => !item.pinned && item.status === "working" },
  {
    label: "Completed",
    matches: (item: AgentViewInfo) => !item.pinned && item.status === "completed",
  },
  { label: "Failed / Stopped", matches: (item: AgentViewInfo) => !item.pinned && ["failed", "stopped"].includes(item.status) },
]

export function AgentViewPanel({
  onDone,
  onAttach,
  onQuit,
  initialSessionID,
  returnToSession,
}: {
  onDone: () => void | Promise<void>
  onAttach: (session: AgentViewInfo) => Promise<void>
  onQuit: () => void
  initialSessionID?: string
  returnToSession?: boolean
}) {
  const actions = useAppActions()
  const model = useAppState(selectModel)
  const { columns, rows } = useTerminalSize()
  const [items, setItems] = useState<AgentViewInfo[]>([])
  const [selected, setSelected] = useState(initialSessionID)
  const [selectedGroup, setSelectedGroup] = useState<string>()
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [shortcuts, setShortcuts] = useState(false)
  const [quitPending, setQuitPending] = useState(false)
  const quit = useDoublePress(setQuitPending, onQuit)
  const [text, setText] = useState("")
  const [cursorOffset, setCursorOffset] = useState(0)
  const [peek, setPeek] = useState<AgentViewPeek>()
  const [peeking, setPeeking] = useState<string>()
  const [renaming, setRenaming] = useState<string>()
  const [review, setReview] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [refreshError, setRefreshError] = useState<string>()
  const [remove, setRemove] = useState<{ sessionID: string; until: number; targets?: string[] }>()
  const live = useRef(true)
  const working = useRef(false)
  const refreshPending = useRef(false)
  const peekTarget = useRef<string | undefined>(undefined)
  const scroll = useRef<ScrollBoxHandle>(null)
  const peekScroll = useRef<ScrollBoxHandle>(null)
  const submission = useRef<{ text: string; target?: string; sessionID: string; messageID: string } | undefined>(
    undefined,
  )
  const sections = groups
    .map((group) => ({ ...group, entries: items.filter(group.matches) }))
    .filter((group) => group.entries.length)
  const ordered = sections.flatMap((group) => group.entries)
  const navigation = sections.flatMap(group => [
    { group: group.label, sessionID: undefined },
    ...(collapsed.includes(group.label) ? [] : group.entries.map(item => ({ group: undefined, sessionID: item.sessionID }))),
  ])
  const index = Math.max(
    0,
    ordered.findIndex((item) => item.sessionID === selected),
  )
  const current = peeking ? (peek?.info ?? ordered.find((item) => item.sessionID === peeking)) : ordered[index]
  useLayoutEffect(() => {
    if (selectedGroup) {
      if (!sections.some(group => group.label === selectedGroup)) {
        setSelectedGroup(sections[0]?.label)
        setSelected(undefined)
      }
      return
    }
    const target = ordered.find(item => item.sessionID === selected) ?? ordered[0]
    if (!target) return
    if (selected !== target.sessionID) setSelected(target.sessionID)
    const group = sections.find(group => group.entries.some(item => item.sessionID === target.sessionID))
    if (group && collapsed.includes(group.label))
      setCollapsed(value => value.filter(label => label !== group.label))
  }, [items, selected, selectedGroup, collapsed])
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
      const offset = selectedGroup || collapsed.includes(group.label) ? -1 : group.entries.findIndex((item) => item.sessionID === current?.sessionID)
      return result.found
        ? result
        : selectedGroup === group.label
          ? { row: result.row, found: true }
        : offset >= 0
          ? { row: result.row + offset + 1, found: true }
          : { row: result.row + (collapsed.includes(group.label) ? 0 : group.entries.length) + 2, found: false }
    },
    { row: 0, found: false },
  ).row
  useEffect(() => {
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
    peekScroll.current?.scrollTo(0)
    if (sessionID) run(() => refreshPeek(sessionID))
  }
  const onKeypress = (character: string, key: Key) => {
    if (key.escape) {
      if (shortcuts) {
        setShortcuts(false)
        return true
      }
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
      const viewport = peeking ? peekScroll.current : scroll.current
      viewport?.scrollBy((key.pageUp ? -1 : 1) * Math.max(1, (viewport.getViewportHeight() ?? 1) - 1))
      return true
    }
    if (text || renaming) return false
    if (character === "?") {
      setShortcuts(!shortcuts)
      return true
    }
    if (key.upArrow || key.downArrow) {
      const position = navigation.findIndex(item => selectedGroup ? item.group === selectedGroup : item.sessionID === current?.sessionID)
      const next = navigation[Math.min(navigation.length - 1, Math.max(0, position + (key.upArrow ? -1 : 1)))]
      if (next) {
        setSelected(next.sessionID)
        setSelectedGroup(next.group)
        setRemove(undefined)
        if (peeking) openPeek(next.sessionID)
      }
      return true
    }
    if (key.ctrl && character === "x" && remove?.targets && remove.until > Date.now()) {
      const targets = remove.targets
      setRemove(undefined)
      run(
        () => Promise.all(targets.map(sessionID => actions.agentView.update(sessionID, { removed: true }))),
        () => setSelectedGroup(undefined),
      )
      return true
    }
    if (selectedGroup) {
      if (key.return) {
        setCollapsed(value => value.includes(selectedGroup) ? value.filter(label => label !== selectedGroup) : [...value, selectedGroup])
        return true
      }
      if (key.ctrl && character === "x") {
        const targets = sections.find(group => group.label === selectedGroup)?.entries.map(item => item.sessionID) ?? []
        if (targets.length) run(
          () => Promise.all(targets.map(sessionID => actions.agentView.stop(sessionID))),
          () => setRemove({ sessionID: selectedGroup, targets, until: Date.now() + 2000 }),
        )
        return true
      }
      if (character === " " || key.rightArrow) return true
      if (key.ctrl && (character === "t" || character === "r")) return true
    }
    if (!current) return false
    if (character === " ") {
      openPeek(peeking ? undefined : current.sessionID)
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
        if (live.current) {
          setSelected(item.sessionID)
          setSelectedGroup(undefined)
          setCollapsed(value => value.filter(label => !groups.find(group => group.label === label)?.matches(item)))
        }
      }
      submission.current = undefined
      if (live.current) {
        setText("")
        setCursorOffset(0)
      }
    })
  }
  const notice = error ?? refreshError ?? (peeking ? peek?.info.error : selectedGroup ? undefined : current?.error)
  const request = review
    ? [...(peek?.requests?.permissions ?? []), ...(peek?.requests?.questions ?? [])].find((item) => item.id === review)
    : undefined
  return (
    <Box flexDirection="column" paddingX={1} paddingTop={rows >= 20 ? 1 : 0} height={rows} overflow="hidden">
      <AgentViewExit onInterrupt={quit} />
      <Box flexShrink={0} gap={2} marginBottom={rows >= 20 ? 1 : 0}>
        {rows >= 20 && columns >= 60 ? <StodexLogo /> : null}
        <Box flexDirection="column" flexGrow={1} minWidth={0}>
          <Text bold color="rgb(35,184,153)">Stodex v{packageInfo.version}</Text>
          {rows >= 20 ? <Text dimColor wrap="truncate-end">{model?.model.name ?? ""} · {current?.sourceDirectory ?? ""}</Text> : null}
        <Text dimColor wrap="truncate-end">{items.filter(item => ["needs_input", "idle"].includes(item.status)).length} awaiting input · {items.filter(item => item.status === "working").length} working · {items.filter(item => item.status === "completed").length} completed</Text>
        </Box>
      </Box>
      {returnToSession && rows >= 20 && (
        <Box flexShrink={0} marginBottom={1}>
          <Text dimColor wrap="wrap">Your conversation moved to the background – enter opens it · esc returns to it · ctrl+c twice quits</Text>
        </Box>
      )}
      <ScrollKeybindingHandler scrollRef={peeking ? peekScroll : scroll} isActive />
      <ScrollBox ref={scroll} flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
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
        ) : (
          sections.map((group, groupIndex) => (
            <Box key={group.label} flexDirection="column" flexShrink={0} marginTop={groupIndex ? 1 : 0}>
              <Text bold={selectedGroup === group.label} dimColor={selectedGroup !== group.label}>{group.label}</Text>
              {!collapsed.includes(group.label) && group.entries.map((item) => (
                <Box key={item.sessionID} height={1} flexShrink={0} width="100%" overflow="hidden" backgroundColor={!selectedGroup && item.sessionID === current?.sessionID ? "rgb(58,58,58)" : undefined}>
                  <Box width={columns >= 70 ? Math.floor((columns - 2) * 0.32) : Math.max(8, columns - 20)} flexShrink={0} overflow="hidden">
                    <Box width={1} flexShrink={0} />
                    <AgentViewIndicator status={item.status} connected={item.connected} />
                    <Text bold={!selectedGroup && item.sessionID === current?.sessionID} dimColor={!!selectedGroup || item.sessionID !== current?.sessionID} wrap="truncate-end">
                      {item.pinned ? "★ " : ""}
                      {item.title}
                    </Text>
                  </Box>
                  <Box flexGrow={1} minWidth={0} overflow="hidden">
                    <Text color={item.status === "failed" ? "error" : undefined} dimColor={item.status !== "failed"} wrap="truncate-end">
                      {item.error ?? item.preview ?? ""}
                    </Text>
                  </Box>
                  {columns >= 70 ? <Box width={9} flexShrink={0} justifyContent="flex-end"><Text dimColor>{sessionDuration(item)}</Text></Box> : null}
                </Box>
              ))}
            </Box>
          ))
        )}
        {!peeking && items.length === 0 && (
          <Text dimColor>No background sessions</Text>
        )}
      </ScrollBox>
      {shortcuts && <Box flexDirection="column" flexShrink={0}>
        <Text>↑/↓ select · enter open / collapse · space reply</Text>
        <Text>ctrl+x delete · ctrl+t pin · ctrl+r rename · esc back</Text>
      </Box>}
      {notice && (
        <Text color="error" wrap="truncate-end">
          {notice}
        </Text>
      )}
      {remove && (
        <Text color="warning" wrap="truncate-end">
          press ctrl+x again to delete · esc to cancel
        </Text>
      )}
      {busy && <Text dimColor>Working…</Text>}
      {!request && (
        <Box borderStyle={peeking ? "round" : "single"} borderColor="rgb(104,104,104)" borderLeft={!!peeking} borderRight={!!peeking} paddingX={peeking ? 1 : 0} flexDirection="column" flexShrink={0}>
          {peeking && (
            <ScrollBox ref={peekScroll} flexDirection="column" marginBottom={1} maxHeight={Math.max(1, Math.min(6, Math.floor(rows / 3) - 2))} flexShrink={1}>
              {peek?.requests?.permissions.map((request) => (
                <Text key={request.id} color="warning">Permission required: {request.action} · {request.resources.join(", ")}</Text>
              ))}
              {peek?.requests?.questions.flatMap((request) => request.questions.map((question, index) => (
                <Text key={`${request.id}:${index}`} color="warning">{question.question}</Text>
              )))}
              {peek?.requests?.questions.length || peek?.requests?.permissions.length ? <Text bold>tab to review pending requests</Text> : null}
              <Text wrap="wrap">{peek?.text ?? "Loading output…"}</Text>
            </ScrollBox>
          )}
          <Box flexShrink={0}>
          <Text>{renaming ? "Name: " : "❯ "}</Text>
          <TextInput
            value={text}
            onChange={setText}
            onSubmit={submit}
            onExit={onQuit}
            focus
            showCursor
            onKeypress={onKeypress}
            disableEscapeDoublePress
            disableCursorMovementForUpDownKeys={!text}
            columns={Math.max(1, columns - (renaming ? 8 : 4) - (peeking ? 4 : 0))}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            placeholder={
              peeking
                ? "reply"
                : "describe a task for a new session"
            }
          />
          </Box>
        </Box>
      )}
      <Box height={1} paddingLeft={2} flexShrink={0}><Text dimColor wrap="truncate-end">
        {quitPending
          ? "press ctrl+c again to quit"
          : renaming
          ? "enter to rename · esc to cancel"
          : peeking
            ? "enter to open · space to close · ctrl+x to delete"
            : selectedGroup
              ? `enter to ${collapsed.includes(selectedGroup) ? "expand" : "collapse"} · ctrl+x to delete all · ? for shortcuts`
            : "enter to open · space to reply · ctrl+x to delete"}
      </Text></Box>
    </Box>
  )
}

// Mount before inputs so neither reply fields nor approval controls consume Ctrl+C first.
function AgentViewExit({ onInterrupt }: { onInterrupt: () => void }) {
  useInput((character, key, event) => {
    if (!key.ctrl || character !== "c") return
    event.stopImmediatePropagation()
    onInterrupt()
  })
  return null
}

function AgentViewIndicator({ status, connected }: Pick<AgentViewInfo, "status" | "connected">) {
  const [ref, time] = useAnimationFrame(connected && status === "working" ? 120 : null)
  return (
    <Box ref={ref} width={2} height={1} flexShrink={0}>
      <Text
        color={status === "failed" ? "error" : status === "needs_input" ? "warning" : status === "completed" ? "success" : status === "stopped" ? "subtle" : "text"}
        dimColor={status === "idle"}
      >
        {!connected ? "∙" : status === "working" && Math.floor(time / 120) % 2 ? "✽" : "✻"}
      </Text>
    </Box>
  )
}

function sessionDuration(item: AgentViewInfo) {
  const seconds = Math.max(0, Math.floor(((item.status === "working" ? Date.now() : Number(item.updatedAt)) - Number(item.createdAt)) / 1000))
  if (!Number.isFinite(seconds)) return ""
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`
  return `${seconds}s`
}
