import { Box, Text } from '@anthropic/ink'
import type { ScrollBoxHandle } from '@anthropic/ink'
import React, { type RefObject } from 'react'
import type { JumpHandle } from '../src-claude/components/VirtualMessageList.js'
import { computeUnseenDivider } from '../src-claude/components/FullscreenLayout.js'
import type { MessageActionsNav as ClaudeMessageActionsNav, MessageActionsState as ClaudeMessageActionsState } from '../src-claude/components/messageActions.js'
import type { AssistantMessage, Message } from '../src-claude/types/message.js'
import { Messages as ClaudeMessages } from '../src-claude/stodex/runtime.js'
import { adaptMessageBundles, liveTranscriptPrefixEnd, stablePrefix, stableUUID } from '../src-claude/stodex/message-adapter.js'
import { presentationToolsFor } from '../src-claude/stodex/presentation-tools.js'
import {
  isNavigableMessage,
  isExpandableMessage,
  selectableUserMessage,
  toolCallOf,
} from './message-actions.js'
import type { MessageActionsNav, MessageActionsState } from './message-actions.js'
import { useAppState, type MessageBundle, type SessionHookActivity } from './state.js'
import { Welcome } from './welcome.js'
import { visibleSessionMessages } from './session-revert.js'

const emptyMessages: MessageBundle[] = []
const emptyHookActivities: SessionHookActivity[] = []
const emptyLocalOutputs: TranscriptLocalOutput[] = []
// Claude's own call sites (screens/REPL.tsx) pass these as inline literals, but
// REPL.tsx is React Compiler output, so its whole <Messages> element sits in a
// `_c(...)` slot and the literal never changes identity. This host file is not
// compiled, so the same literals would allocate every render, and `Messages`
// compares props by identity to hit its own cache. Hoist them to keep the
// invariant Claude's compiled output actually relies on.
const emptyCommands: React.ComponentProps<typeof ClaudeMessages>['commands'] = []
const emptyToolUseConfirmQueue: React.ComponentProps<typeof ClaudeMessages>['toolUseConfirmQueue'] = []

export type TranscriptLocalOutput = {
  id: number
  recap?: boolean
  contextEstimate?: { providerID: string; modelID: string; limit: number; tokens: number }
  sessionID?: string
  afterMessageID?: string | null
  order?: number
  createdAt?: number
  content?: React.ReactNode
  messages?: Message[]
}

/**
 * Claude owns the transcript renderer. This helper remains exported for the
 * existing Stodex history tests and for the normal REPL compact-boundary
 * selection; it is no longer a second rendering pipeline.
 */
export function messagesAfterCompactionBoundary(messages: MessageBundle[]) {
  const boundaryIndex = messages.findLastIndex(message =>
    message.parts.some(part => part.type === 'compaction'),
  )
  return boundaryIndex < 0 ? messages : messages.slice(boundaryIndex)
}

export function messagesForAgentTranscript(messages: MessageBundle[], prompt?: string) {
  const trimmedPrompt = prompt?.trim()
  if (!trimmedPrompt) return messages
  const messageIndex = messages.findIndex(message => message.info.role === 'user')
  if (messageIndex < 0) return messages
  const message = messages[messageIndex]!
  const promptPartIndex = message.parts.findIndex(
    part => part.type === 'text' && !part.synthetic && part.text.trim() === trimmedPrompt,
  )
  if (promptPartIndex < 0) return messages
  const parts = message.parts.filter((_, index) => index !== promptPartIndex)
  if (parts.length === 0) return [...messages.slice(0, messageIndex), ...messages.slice(messageIndex + 1)]
  return messages.map((item, index) => index === messageIndex ? { ...item, parts } : item)
}

export const Transcript = React.memo(function Transcript({
  expanded,
  screen,
  verbose,
  showAllInTranscript = false,
  sessionID,
  agentPrompt,
  scrollRef,
  hideLogo = true,
  version,
  directory,
  webUrl,
  localOutputs = emptyLocalOutputs,
  dividerIndex,
  onUnseenMessageCountChange,
  trackStickyPrompt,
  jumpRef,
  onSearchMatchesChange,
  scanElement,
  setPositions,
  disableRenderCap = false,
  cursor,
  setCursor,
  cursorNavRef,
}: {
  /** Legacy alias for callers that use the Claude prompt/transcript toggle. */
  expanded?: boolean
  /** Claude's screen state is independent from per-message verbosity. */
  screen?: 'prompt' | 'transcript'
  /** Claude keeps prompt verbosity and transcript mode as separate values. */
  verbose?: boolean
  /** Ctrl+E state; this is deliberately separate from Ctrl+O screen state. */
  showAllInTranscript?: boolean
  sessionID?: string
  agentPrompt?: string
  scrollRef?: RefObject<ScrollBoxHandle | null>
  hideLogo?: boolean
  version?: string
  directory?: string
  webUrl?: string
  localOutputs?: TranscriptLocalOutput[]
  dividerIndex?: number | null
  onUnseenMessageCountChange?: (count: number) => void
  trackStickyPrompt?: boolean
  jumpRef?: RefObject<JumpHandle | null>
  onSearchMatchesChange?: (current: number, count: number) => void
  scanElement?: React.ComponentProps<typeof ClaudeMessages>["scanElement"]
  setPositions?: React.ComponentProps<typeof ClaudeMessages>["setPositions"]
  disableRenderCap?: boolean
  cursor?: MessageActionsState | null
  setCursor?: React.Dispatch<React.SetStateAction<MessageActionsState | null>>
  cursorNavRef?: React.Ref<MessageActionsNav>
}) {
  const currentScreen = screen ?? (expanded ? 'transcript' : 'prompt')
  // CCB only enables detailed tool output in its transcript branch.
  const currentVerbose = currentScreen === 'transcript'
  const rawSessionMessages = useAppState(state => {
    const target = sessionID ?? state.sessionID
    return target ? (state.messages[target] ?? emptyMessages) : emptyMessages
  })
  const revert = useAppState(state => state.sessions.find(session => session.id === (sessionID ?? state.sessionID))?.revert)
  const missingSummary = useAppState(state => state.unconfirmedCompaction?.[sessionID ?? state.sessionID ?? ''])
  const sessionMessages = React.useMemo(() => {
    const visible = visibleSessionMessages(rawSessionMessages, revert)
    if (!missingSummary || revert) return visible
    const i = visible.findIndex(message => message.info.time.created > missingSummary.info.time.created)
    return i < 0 ? [...visible, missingSummary] : [...visible.slice(0, i), missingSummary, ...visible.slice(i)]
  }, [rawSessionMessages, revert, missingSummary])
  const messages = React.useMemo(
    () => messagesForAgentTranscript(sessionMessages, agentPrompt),
    [agentPrompt, sessionMessages],
  )
  const currentSessionID = useAppState(state => state.sessionID)
  const target = sessionID ?? currentSessionID
  const hookActivities = useAppState(state => target ? (state.hookActivities[target] ?? emptyHookActivities) : emptyHookActivities)
  const permissionMode = useAppState(state => state.permissionMode)
  const loading = useAppState(state => {
    const target = sessionID ?? state.sessionID
    const status = target ? state.status[target] : undefined
    return status?.type === 'busy' ||
      status?.type === 'retry' ||
      Boolean(target && state.liveActivity?.[target]) ||
      Boolean(target && state.pendingInputs[target]?.length)
  })
  const streamingParts = useAppState(state => target ? state.liveActivity?.[target]?.streamingParts : undefined)
  const liveMessageID = useAppState(state => target ? state.liveActivity?.[target]?.assistantMessageID : undefined)
  const liveBundle = React.useMemo(() => liveMessageID ? messages.findLast(m => m.info.id === liveMessageID) : undefined, [messages, liveMessageID])
  const prefix = React.useMemo(() => liveBundle?.parts.slice(0, liveTranscriptPrefixEnd(liveBundle) + 1)
    .filter(part => part.type === 'text' || part.type === 'reasoning') ?? [], [liveBundle])
  const prefixKeys = React.useMemo(() => new Set(prefix.map(part => `${part.type}:${part.id}`)), [prefix])
  const transcriptMessages = React.useMemo(() => {
    if (!liveBundle || !streamingParts || !prefix.length) return messages
    // A history fetch can lag an interleaved text delta. Keep the longer
    // verified prefix in its original position before the streamed tool.
    const updates = new Map(prefix.flatMap(part => {
      const live = streamingParts.get(`${part.type}:${part.id}`)
      if (part.type === 'reasoning' && part.text && (live?.redacted || live?.unverified)) return [[part.id, ''] as const]
      return live && !live.redacted && !live.unverified && live.text.length > part.text.length && live.text.startsWith(part.text)
        ? [[part.id, live.text] as const] : []
    }))
    if (updates.size === 0) return messages
    return messages.map(m => m !== liveBundle ? m : { ...m, parts: m.parts.map(part => {
      const text = updates.get(part.id)
      return text !== undefined && (part.type === 'text' || part.type === 'reasoning') ? { ...part, text } : part
    }) })
  }, [messages, liveBundle, streamingParts, prefix])
  const preview = React.useMemo(() => {
    const parts = [...(streamingParts ?? [])].filter(([key]) => !prefixKeys.has(key))
    if (currentScreen !== 'transcript') return { text: parts.filter(([key]) => key.startsWith('text:')).map(([, part]) => part.text).join('\n\n') }
    const rows = parts.flatMap(([key, part]): AssistantMessage[] => {
      if (!part.text || part.redacted || part.unverified) return []
      return [{ type: 'assistant', uuid: stableUUID(`preview:${target}:${liveMessageID}:${key}`),
        timestamp: new Date(liveBundle?.info.time.created ?? 0).toISOString(), liveTranscriptPart: true,
        message: { role: 'assistant', content: [key.startsWith('reasoning:')
          ? { type: 'thinking', thinking: part.text, signature: '' } : { type: 'text', text: part.text }] } }]
    })
    return { rows }
  }, [currentScreen, streamingParts, prefixKeys, target, liveMessageID, liveBundle])
  const claudeAppState = React.useMemo(
    () => ({
      isBriefOnly: false,
      tasks: {},
      toolPermissionContext: {
        mode: permissionMode,
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: true,
      },
    }),
    [permissionMode],
  )
  const adapted = React.useMemo(
    () => adaptMessageBundles(transcriptMessages, hookActivities, 'live'),
    [hookActivities, transcriptMessages],
  )
  const anchored = React.useMemo(() => {
    const rows = new Map<string | null | undefined, Message[]>()
    for (const output of localOutputs.toSorted((a, b) => (a.order ?? a.id) - (b.order ?? b.id))) {
      const group = rows.get(output.afterMessageID) ?? []
      group.push(...(output.messages ?? []))
      if (output.content !== undefined) group.push({
        type: 'system', subtype: 'local_ui', element: output.content,
        uuid: stableUUID(`local-ui:${output.order ?? output.id}:${output.id}`),
        timestamp: new Date(output.createdAt ?? output.id).toISOString(),
      })
      rows.set(output.afterMessageID, group)
    }
    return rows
  }, [localOutputs])
  const displayedMessages = React.useMemo(() => [
    ...(anchored.get(null) ?? []),
    ...adapted.messages.flatMap((message, index) => {
      const messageID = adapted.messageIDByUUIDPrefix.get(stablePrefix(message.uuid))
      if (!messageID) return [message]
      const next = adapted.messages[index + 1]
      const nextMessageID = next
        ? adapted.messageIDByUUIDPrefix.get(stablePrefix(next.uuid))
        : undefined
      if (nextMessageID === messageID) return [message]
      return [
        message,
        ...(anchored.get(messageID) ?? []),
      ]
    }),
    ...(anchored.get(undefined) ?? []),
  ], [adapted.messageIDByUUIDPrefix, adapted.messages, anchored])
  const unseenDivider = React.useMemo(() => {
    if (dividerIndex === undefined || dividerIndex === null) return undefined
    const messageIDs = new Set(messages.slice(dividerIndex).map(message => message.info.id))
    const adaptedIndex = adapted.messages.findIndex(message => {
      const messageID = adapted.messageIDByUUIDPrefix.get(stablePrefix(message.uuid))
      return messageID !== undefined && messageIDs.has(messageID)
    })
    if (adaptedIndex < 0) return undefined
    const displayedIndex = displayedMessages.findIndex(message => message.uuid === adapted.messages[adaptedIndex]?.uuid)
    return displayedIndex < 0 ? undefined : computeUnseenDivider(displayedMessages, displayedIndex)
  }, [adapted.messageIDByUUIDPrefix, adapted.messages, displayedMessages, dividerIndex, messages])
  const unseenMessageCount = unseenDivider?.count ?? 0
  React.useLayoutEffect(() => {
    onUnseenMessageCountChange?.(unseenMessageCount)
  }, [onUnseenMessageCountChange, unseenMessageCount])
  // `adaptMessageBundles` rebuilds `toolNames` on every adaptation, so keying
  // this memo on the array identity handed a fresh `tools` array to Claude's
  // `Messages` for every streamed part. `Messages` is React Compiler output
  // whose `_c(...)` slots compare props by identity, so an unstable `tools`
  // prop invalidated the entire message tree on every frame. Key on the
  // tool-name set instead, so the array is rebuilt only when the set changes.
  const toolNameKey = adapted.toolNames.join('\u0000')
  const transcriptTools = React.useMemo(
    () => presentationToolsFor(toolNameKey ? toolNameKey.split('\u0000') : []),
    [toolNameKey],
  )
  // Claude passes a stable `onSearchMatchesChange` reference. Our host prop
  // takes (current, count) while Claude's Messages emits (count, current), so
  // keep the swap but memoize it instead of allocating a closure per render.
  const handleSearchMatchesChange = React.useCallback(
    (count: number, current: number) => onSearchMatchesChange?.(current, count),
    [onSearchMatchesChange],
  )
  const innerNavRef = React.useRef<ClaudeMessageActionsNav>(null)
  const selectedClaudeCursor = React.useMemo<ClaudeMessageActionsState | null>(() => {
    if (!cursor) return null
    return {
      uuid: adapted.primaryUUIDByMessageID.get(cursor.uuid) ?? cursor.uuid,
      msgType: cursor.msgType,
      expanded: cursor.expanded,
    }
  }, [adapted.primaryUUIDByMessageID, cursor])

  // Claude's cursor navigator is owned by VirtualMessageList. The normal
  // Stodex prompt screen intentionally does not mount that list, but Claude's
  // message-actions contract is still available there (Shift+↑ is not
  // fullscreen-only in our host). Keep the same navigation semantics at this
  // data boundary so the copied action bar never becomes a dead shortcut when
  // the renderer is using its non-virtual path.
  const fallbackNav = React.useMemo<MessageActionsNav>(() => {
    const select = (message: MessageBundle) => {
      if (!setCursor) return
      setCursor({
        uuid: message.info.id,
        msgType: message.info.role === 'user' ? 'user' : 'assistant',
        expanded: false,
        expandable: isExpandableMessage(message),
        toolName: toolCallOf(message)?.name,
      })
    }
    const visible = (message: MessageBundle) => isNavigableMessage(message)
    const selectedIndex = cursor ? messages.findIndex(message => message.info.id === cursor.uuid) : -1
    const scan = (from: number, direction: 1 | -1, predicate: (message: MessageBundle) => boolean = visible) => {
      for (let index = from; index >= 0 && index < messages.length; index += direction) {
        const message = messages[index]
        if (message && predicate(message)) {
          select(message)
          return
        }
      }
    }
    const user = (message: MessageBundle) => selectableUserMessage(message)
    return {
      enterCursor: () => scan(messages.length - 1, -1, user),
      navigatePrev: () => scan(selectedIndex - 1, -1),
      navigateNext: () => {
        const next = messages.slice(selectedIndex + 1).find(visible)
        if (next) {
          select(next)
          return
        }
        setCursor?.(null)
      },
      navigatePrevUser: () => scan(selectedIndex - 1, -1, user),
      navigateNextUser: () => scan(selectedIndex + 1, 1, user),
      navigateTop: () => scan(0, 1),
      navigateBottom: () => scan(messages.length - 1, -1),
      getSelected: () => selectedIndex >= 0 ? messages[selectedIndex] ?? null : null,
    }
  }, [cursor, messages, setCursor])

  React.useImperativeHandle(cursorNavRef, () => ({
    enterCursor: () => (innerNavRef.current ?? fallbackNav).enterCursor(),
    navigatePrev: () => (innerNavRef.current ?? fallbackNav).navigatePrev(),
    navigateNext: () => (innerNavRef.current ?? fallbackNav).navigateNext(),
    navigatePrevUser: () => (innerNavRef.current ?? fallbackNav).navigatePrevUser(),
    navigateNextUser: () => (innerNavRef.current ?? fallbackNav).navigateNextUser(),
    navigateTop: () => (innerNavRef.current ?? fallbackNav).navigateTop(),
    navigateBottom: () => (innerNavRef.current ?? fallbackNav).navigateBottom(),
    getSelected: () => {
      const selected = innerNavRef.current?.getSelected()
      if (selected) {
        const rawID = adapted.messageIDByUUIDPrefix.get(stablePrefix(selected.uuid))
        return rawID ? messages.find(message => message.info.id === rawID) ?? null : null
      }
      return fallbackNav.getSelected()
    },
  }), [adapted.messageIDByUUIDPrefix, cursorNavRef, fallbackNav, messages])

  const setClaudeCursor = React.useCallback((next: ClaudeMessageActionsState | null) => {
    if (!setCursor) return
    if (!next) {
      setCursor(null)
      return
    }
    const rawID = adapted.messageIDByUUIDPrefix.get(stablePrefix(next.uuid)) ?? next.uuid
    const selected = messages.find(message => message.info.id === rawID)
    setCursor({
      uuid: rawID,
      msgType: next.msgType === 'user' ? 'user' : 'assistant',
      expanded: next.expanded,
      expandable: selected ? isExpandableMessage(selected) : false,
      toolName: selected ? toolCallOf(selected)?.name : undefined,
    })
  }, [adapted.messageIDByUUIDPrefix, messages, setCursor])

  return (
    <>
      {!hideLogo && <Welcome version={version} directory={directory} webUrl={webUrl} />}
      <ClaudeTranscriptBoundary>
        <ClaudeMessages
          messages={displayedMessages}
          tools={transcriptTools}
          commands={emptyCommands}
          verbose={currentVerbose}
          toolJSX={null}
          toolUseConfirmQueue={emptyToolUseConfirmQueue}
          inProgressToolUseIDs={adapted.inProgressToolUseIDs}
          isMessageSelectorVisible={false}
          conversationId={target ?? 'stodex'}
          screen={currentScreen}
          streamingToolUses={adapted.streamingToolUses}
          // A provider handoff is still part of the same running activity.
          // Its next message may not be projected yet; settling the group here
          // removes the hint row and moves the transcript on every tool turn.
          isLoading={loading}
          streamingText={loading ? preview.text : null}
          streamingTranscriptRows={loading ? preview.rows : undefined}
          showAllInTranscript={showAllInTranscript}
          unseenDivider={unseenDivider}
          scrollRef={scrollRef}
          trackStickyPrompt={trackStickyPrompt}
          jumpRef={jumpRef}
          cursor={selectedClaudeCursor}
          setCursor={setClaudeCursor}
          cursorNavRef={innerNavRef}
          onSearchMatchesChange={handleSearchMatchesChange}
          scanElement={scanElement}
          setPositions={setPositions}
          disableRenderCap={disableRenderCap}
        appState={claudeAppState}
        hideLogo
      />
      </ClaudeTranscriptBoundary>
    </>
  )
})

class ClaudeTranscriptBoundary extends React.Component<
  React.PropsWithChildren,
  { error?: Error }
> {
  override state: { error?: Error } = {}

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  override componentDidCatch(error: Error) {
    console.error('[stodex] transcript render failed', error)
  }

  override render() {
    if (this.state.error) {
      return (
        <Box flexDirection="column" paddingY={1}>
          <Text color="error">Stodex transcript failed to render</Text>
          <Text color="error">{this.state.error.message}</Text>
        </Box>
      )
    }
    return this.props.children
  }
}

type ProgrammaticOutput =
  | { kind: 'task'; id: string; state: string; summary?: string; body: string; error: boolean }
  | { kind: 'coordinator'; execution: string; status: string; body: string }
  | { kind: 'notification'; id: string; status: string; summary: string }

/** Parse the existing Stodex/CCB background-task envelopes for workflow panels. */
export function parseProgrammaticOutput(value: string): ProgrammaticOutput | undefined {
  const text = value.trim()
  const notification = text.match(/^<task-notification>\r?\n([\s\S]*)\r?\n<\/task-notification>$/)
  if (notification) {
    const id = notification[1]?.match(/<task-id>([\s\S]*?)<\/task-id>/)?.[1]
    const status = notification[1]?.match(/<status>([\s\S]*?)<\/status>/)?.[1]
    const summary = notification[1]?.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
    if (!id || !status || !summary) return undefined
    return { kind: 'notification', id, status, summary }
  }
  const task = text.match(/^<task id="([^"]+)" state="([^"]+)">\r?\n([\s\S]*)\r?\n<\/task>$/)
  if (task) {
    const summary = task[3]?.match(/^<summary>([\s\S]*?)<\/summary>\r?\n/)
    const content = summary ? task[3]!.slice(summary[0].length) : task[3]!
    const result = content.match(/^<(task_result|task_error)>\r?\n?([\s\S]*?)\r?\n?<\/\1>$/)
    if (!result) return undefined
    return {
      kind: 'task',
      id: task[1]!,
      state: task[2]!,
      summary: summary?.[1],
      body: result[2]!.trim(),
      error: result[1] === 'task_error',
    }
  }
  const coordinator = text.match(
    /^<coordinator-event execution="([^"]+)" status="([^"]+)">\r?\n?([\s\S]*?)\r?\n?<\/coordinator-event>$/,
  )
  if (!coordinator) return undefined
  return {
    kind: 'coordinator',
    execution: coordinator[1]!,
    status: coordinator[2]!,
    body: coordinator[3]!.trim(),
  }
}
