import { Box, Text, useAnimationFrame } from "@anthropic/ink"
import React, { useEffect, useRef, useState } from "react"
import { MessageResponse } from "./message-response"
import { useAppState } from "./state"
import type { AppState } from "./state"

/** 当前用户请求以来的 assistant 输出字符数；CCB 同时累计正文、thinking 和工具输入 JSON。 */
function selectResponseLength(state: AppState) {
  const messages = state.sessionID ? state.messages[state.sessionID] : undefined
  if (!messages) return 0
  return messages
    .slice(messages.findLastIndex((message) => message.info.role === "user") + 1)
    .flatMap((message) => (message.info.role === "assistant" ? message.parts : []))
    .reduce((total, part) => {
      if (part.type === "text" || part.type === "reasoning") return total + (part.text?.length ?? 0)
      if (part.type === "tool") return total + (JSON.stringify(part.state.input)?.length ?? 0)
      return total
    }, 0)
}

/** 有工具正在跑时 ccb 会换一套动画节奏。 */
function selectHasActiveTools(state: AppState) {
  const messages = state.sessionID ? state.messages[state.sessionID] : undefined
  const last = messages?.findLast((message) => message.info.role === "assistant")
  return last?.parts.some((part) => part.type === "tool" && part.state.status === "running") ?? false
}

const emptyTodos: AppState["todos"][string] = []

function selectLatestTool(state: AppState) {
  const messages = state.sessionID ? state.messages[state.sessionID] : undefined
  const last = messages?.findLast((message) => message.info.role === "assistant")
  const part = last?.parts.findLast((candidate) => candidate.type === "tool")
  if (part?.type !== "tool") return
  return part
}

export function BusySpinner({ mode, showTodos, loadingStartTimeRef }: {
  mode: "requesting" | "responding" | "tool-use"
  showTodos: boolean
  loadingStartTimeRef: React.RefObject<number>
}) {
  const responseLength = useAppState(selectResponseLength)
  const hasActiveTools = useAppState(selectHasActiveTools)
  const latestTool = useAppState(selectLatestTool)
  const todos = useAppState((state) => state.sessionID ? state.todos[state.sessionID] ?? emptyTodos : emptyTodos)
  const [ref, time] = useAnimationFrame(80)
  const lastProgress = useRef(Date.now())
  const previousLength = useRef(responseLength)
  const [verb] = useState(() => verbs[Math.floor(Math.random() * verbs.length)]!)

  useEffect(() => {
    if (responseLength === previousLength.current) return
    previousLength.current = responseLength
    lastProgress.current = Date.now()
  }, [responseLength])

  const frame = frames[Math.floor(time / 80) % frames.length]
  const elapsed = Date.now() - loadingStartTimeRef.current
  const stalled = mode === "responding" && Date.now() - lastProgress.current > 3_000
  const activeTool = latestTool?.state.status === "running" || (
    latestTool?.tool === "todowrite" &&
    latestTool.state.status === "completed" &&
    Date.now() - latestTool.state.time.end < 2_000
  ) ? latestTool.tool : undefined
  const activeTodo = todos.find((todo) => todo.status === "in_progress")
  const message = activeTodo?.content ?? (hasActiveTools || mode === "tool-use" ? "Working" : mode === "responding" ? "Responding" : verb)
  const tokens = Math.round(responseLength / 4)

  return (
    <Box ref={ref} flexDirection="column" width="100%">
      <Box flexDirection="row">
        <Text color={stalled ? "error" : "suggestion"}>{frame} </Text>
        <Text color={stalled ? "error" : undefined}>{message}…</Text>
        <Text dimColor>
          {` (${formatDuration(elapsed)}`}
          {activeTool ? ` · ${toolActivity(activeTool)}` : ""}
          {tokens > 0 ? ` · ↓ ${formatTokens(tokens)} tokens` : ""}
          {todos.length > 0 ? ` · ctrl+t to ${showTodos ? "hide" : "show"} todos` : ""}
          {` · esc to interrupt`}
          {`)`}
        </Text>
      </Box>
      {showTodos && todos.length > 0 ? (
        <MessageResponse>
          <Box flexDirection="column">
            {todos.slice(0, 10).map((todo, index) => (
              <Text
                key={`${todo.content}-${index}`}
                bold={todo.status === "in_progress"}
                dimColor={todo.status === "completed" || todo.status === "cancelled"}
                color={todo.status === "in_progress" ? "suggestion" : undefined}
              >
                {todo.status === "completed" || todo.status === "cancelled" ? "☒" : "☐"} {todo.content}
              </Text>
            ))}
            {todos.length > 10 ? <Text dimColor>… +{todos.length - 10} more</Text> : null}
          </Box>
        </MessageResponse>
      ) : null}
    </Box>
  )
}

const frames = ["·", "✢", "✱", "✶", "✻", "✽", "✻", "✶", "✱", "✢"]
const verbs = ["Accomplishing", "Architecting", "Brewing", "Calculating", "Composing", "Crafting", "Deciphering", "Thinking"]

function formatDuration(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function formatTokens(value: number) {
  if (value < 1_000) return String(value)
  return `${(value / 1_000).toFixed(1)}k`
}

function toolActivity(tool: string) {
  if (tool === "todowrite") return "writing TaskUpdate"
  if (tool === "write" || tool === "edit" || tool === "apply_patch") return `writing ${tool}`
  if (tool === "read" || tool === "grep" || tool === "glob") return `reading ${tool}`
  return `using ${tool}`
}
