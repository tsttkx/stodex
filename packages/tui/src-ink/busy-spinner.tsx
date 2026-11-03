import { Box, Text, useTerminalSize } from "@anthropic/ink"
import React, { useEffect, useRef, useState } from "react"
import { MessageResponse } from "./message-response"
import { SpinnerAnimationRow } from "./spinner/SpinnerAnimationRow"
import { TeammateSpinnerTree } from "./spinner/TeammateSpinnerTree"
import type { AppState, CompactionCompletion, SpinnerMode } from "./state"
import { useAppState } from "./state"
import { TodoList } from "./TaskListV2"
import type { LocalAgentTask } from "./tasks/types"
import { getSpinnerVerbs } from "../src-claude/constants/spinnerVerbs"
import { useSettings } from "../src-claude/stodex/ui-settings"
import { CompactTip } from "./compact-tip"

const emptyTodos: AppState["todos"][string] = []

export function BusySpinner({
  mode,
  showTodos,
  loadingStartTimeRef,
  sessionID,
  verbose = true,
  teammateTasks = [],
  teammateSelectedIndex,
  teammateSelectionMode = false,
  viewingAgentTaskID,
  showTeammateTree = false,
  completion,
  onCompactComplete,
}: {
  mode: SpinnerMode
  showTodos: boolean
  loadingStartTimeRef: React.RefObject<number>
  sessionID?: string
  verbose?: boolean
  teammateTasks?: LocalAgentTask[]
  teammateSelectedIndex?: number
  teammateSelectionMode?: boolean
  viewingAgentTaskID?: string
  showTeammateTree?: boolean
  completion?: CompactionCompletion
  onCompactComplete?: () => void
}) {
  const settings = useSettings()
  const fallbackResponseLength = useRef(0)
  const target = useAppState((state) => sessionID ?? state.sessionID)
  const compaction = useAppState((state) => target ? state.compactionProgress?.[target] : undefined)
  const completed = useAppState((state) => target ? state.compactionCompletion?.[target] : undefined)
  const compactPresentation = Boolean(compaction || completion)
  const compactStartRef = useRef(0)
  if (completion) compactStartRef.current = completion.startedAt
  if (compaction) compactStartRef.current = compaction.startedAt
  const leaderTarget = useAppState((state) => state.sessionID)
  const live = useAppState((state) => target ? state.liveActivity?.[target] : undefined)
  const leaderLive = useAppState((state) => leaderTarget ? state.liveActivity?.[leaderTarget] : undefined)
  const responseLengthRef = completion?.responseLengthRef ?? compaction?.responseLengthRef ?? live?.responseLengthRef ?? fallbackResponseLength
  const messages = useAppState((state) => target ? state.messages[target] : undefined)
  const leaderMessages = useAppState((state) => leaderTarget ? state.messages[leaderTarget] : undefined)
  const leaderStatus = useAppState((state) => leaderTarget ? state.status[leaderTarget] : undefined)
  if (!live) fallbackResponseLength.current = selectResponseLength(messages)
  const todos = useAppState((state) => target ? state.todos[target] ?? emptyTodos : emptyTodos)
  const nativeTasks = useAppState((state) => target ? state.taskLists?.[target]?.tasks : undefined)
  const leaderTodos = useAppState((state) => leaderTarget ? state.todos[leaderTarget] ?? emptyTodos : emptyTodos)
  const { columns } = useTerminalSize()
  const hasActiveTools = live?.activeTools.size ? live.activeTools.size > 0 : selectHasActiveTools(messages)
  const runningTeammates = teammateTasks.filter((task) => task.status === "running")
  const foregroundedTeammate = viewingAgentTaskID
    ? runningTeammates.find((task) => task.id === viewingAgentTaskID)
    : undefined
  const teammateTokens = runningTeammates.reduce((total, task) => total + (task.tokenCount ?? 0), 0)
  const earliestTeammateStart = runningTeammates
    .map((task) => finiteTime(task.startTime))
    .filter((value): value is number => value !== undefined)
    .sort((left, right) => left - right)
    .at(0)
  const leaderIsIdle = !compactPresentation && runningTeammates.length > 0 && !leaderLive && leaderStatus?.type !== "busy" && leaderStatus?.type !== "retry"
  const activeTodo = todos.find((todo) => todo.status === "in_progress")
  const activeTask = nativeTasks?.find((task) => task.status === "in_progress")
  const [verb] = useState(() => {
    const verbs = getSpinnerVerbs()
    return verbs[Math.floor(Math.random() * verbs.length)] ?? "Working"
  })
  const [now, setNow] = useState(Date.now)
  const retry = compaction ? compaction.retry : live?.retry
  const retryDeadline = retry ? retry.startedAt + retry.delayMs : undefined
  useEffect(() => {
    if (retryDeadline === undefined || !Number.isFinite(retryDeadline)) return
    setNow(Date.now())
    if (retryDeadline <= Date.now()) return
    const timer = setInterval(() => {
      const timestamp = Date.now()
      setNow(timestamp)
      if (timestamp >= retryDeadline) clearInterval(timer)
    }, 250)
    return () => clearInterval(timer)
  }, [retryDeadline])
  const retrySeconds = retryDeadline !== undefined && Number.isFinite(retryDeadline)
    ? Math.ceil(Math.max(0, retryDeadline - now) / 1_000)
    : undefined
  const fullMessage = compaction && compaction.phase !== "compact"
    ? `Running ${compaction.phase} hooks…`
    : completion ? "Conversation compacted"
    : retry
    ? `${retrySeconds === undefined || retrySeconds === 0 ? "Retrying…" : `Retrying in ${retrySeconds} ${retrySeconds === 1 ? "second" : "seconds"}…`} (attempt ${retry.attempt}/${retry.maxRetries})`
    : compaction ? "Compacting conversation…"
    : live?.mode === "tool-input"
    ? `Preparing ${live.latestTool?.trim() || "tool call"}…`
    : `${activeTask?.activeForm ?? activeTask?.subject ?? activeTodo?.content ?? verb}…`
  const message = compactPresentation && fullMessage.length > Math.max(1, columns - 7)
    ? `${fullMessage.slice(0, Math.max(0, columns - 8))}…`
    : fullMessage
  const leaderActiveTodo = leaderTodos.find((todo) => todo.status === "in_progress")
  const leaderVerb = leaderIsIdle
    ? undefined
    : leaderActiveTodo?.content ?? verb
  const leaderTokenCount = Math.round((leaderLive?.responseLengthRef.current ?? selectResponseLength(leaderMessages)) / 4)
  const [thinkingStatus, setThinkingStatus] = useState<"thinking" | number | null>(null)
  const thinkingStartRef = useRef<number | null>(null)
  const thinking = mode === "thinking"

  useEffect(() => {
    thinkingStartRef.current = null
    setThinkingStatus(null)
  }, [target])

  useEffect(() => {
    let showDurationTimer: ReturnType<typeof setTimeout> | undefined
    let clearStatusTimer: ReturnType<typeof setTimeout> | undefined
    if (thinking && thinkingStartRef.current === null) {
      thinkingStartRef.current = Date.now()
      setThinkingStatus("thinking")
    }
    if (!thinking && thinkingStartRef.current !== null) {
      const duration = Date.now() - thinkingStartRef.current
      thinkingStartRef.current = null
      const showDuration = () => {
        setThinkingStatus(duration)
        clearStatusTimer = setTimeout(setThinkingStatus, 2_000, null)
      }
      const remaining = Math.max(0, 2_000 - duration)
      showDurationTimer = remaining > 0 ? setTimeout(showDuration, remaining) : undefined
      if (remaining === 0) showDuration()
    }
    return () => {
      if (showDurationTimer) clearTimeout(showDurationTimer)
      if (clearStatusTimer) clearTimeout(clearStatusTimer)
    }
  }, [thinking, target])

  // A slow post-summary history refresh must not restart the compact animation.
  if (!completion && completed && compaction?.phase === "compact" && compaction.messageID === completed.messageID) return null

  if (leaderIsIdle && !foregroundedTeammate) {
    return (
      <Box flexDirection="column" width="100%" alignItems="flex-start">
        <Box flexDirection="row" flexWrap="wrap" marginTop={1} width="100%">
          <Text dimColor>✻ Waiting for {runningTeammates.length} background {runningTeammates.length === 1 ? "agent" : "agents"} to finish</Text>
        </Box>
        {showTeammateTree ? (
          <TeammateSpinnerTree
            tasks={runningTeammates}
            selectedIndex={teammateSelectedIndex}
            isInSelectionMode={teammateSelectionMode}
            viewingAgentTaskID={viewingAgentTaskID}
            leaderTokenCount={leaderTokenCount}
            leaderIdleText="Idle"
          />
        ) : null}
      </Box>
    )
  }

  return (
    <Box flexDirection="column" width="100%" alignItems="flex-start">
      <SpinnerAnimationRow
        mode={mode}
        hasActiveTools={hasActiveTools}
        responseLengthRef={responseLengthRef}
        message={message}
        loadingStartTimeRef={compactPresentation ? compactStartRef : loadingStartTimeRef}
        overrideColor={compactPresentation ? "claudeBlue_FOR_SYSTEM_SPINNER" : undefined}
        overrideShimmerColor={compactPresentation ? "claudeBlueShimmer_FOR_SYSTEM_SPINNER" : undefined}
        compactProgressActive={Boolean(completion) || (!completed && (compaction?.phase === "compact" || compaction?.responding === true))}
        compactComplete={Boolean(completion)}
        onCompactComplete={onCompactComplete}
        isCompacting={compactPresentation}
        verbose={verbose}
        columns={columns}
        hasRunningTeammates={!compactPresentation && runningTeammates.length > 0}
        teammateTokens={compactPresentation ? 0 : teammateTokens}
        foregroundedTeammate={compactPresentation ? undefined : foregroundedTeammate}
        earliestTeammateStart={compactPresentation ? undefined : earliestTeammateStart}
        leaderIsIdle={false}
        thinkingStatus={compactPresentation ? null : thinkingStatus}
      />
      {compaction && settings.spinnerTipsEnabled ? (
        <Box width="100%" flexDirection="column">
          <MessageResponse>
            <CompactTip seed={compaction.messageID ?? target ?? "compact"} rotate />
          </MessageResponse>
        </Box>
      ) : null}
      {showTeammateTree && runningTeammates.length > 0 ? (
        <TeammateSpinnerTree
          tasks={runningTeammates}
          selectedIndex={teammateSelectedIndex}
          isInSelectionMode={teammateSelectionMode}
          viewingAgentTaskID={viewingAgentTaskID}
          leaderVerb={leaderVerb}
          leaderTokenCount={leaderTokenCount}
        />
      ) : showTodos && (todos.length > 0 || nativeTasks?.length) ? (
        <Box width="100%" flexDirection="column">
          <MessageResponse><TodoList key={target} tasks={todos} nativeTasks={nativeTasks} /></MessageResponse>
        </Box>
      ) : null}
    </Box>
  )
}

function selectHasActiveTools(messages: AppState["messages"][string] | undefined) {
  const last = messages?.findLast((message) => message.info.role === "assistant")
  return last?.parts.some((part) => part.type === "tool" && part.state.status === "running") ?? false
}

function selectResponseLength(messages: AppState["messages"][string] | undefined) {
  if (!messages) return 0
  return messages
    .slice(messages.findLastIndex((message) => message.info.role === "user") + 1)
    .flatMap((message) => message.info.role === "assistant" ? message.parts : [])
    .reduce((total, part) => {
      if (part.type === "text" || part.type === "reasoning") return total + (part.text?.length ?? 0)
      if (part.type === "tool") return total + (JSON.stringify(part.state.input)?.length ?? 0)
      return total
    }, 0)
}

function finiteTime(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined
}
