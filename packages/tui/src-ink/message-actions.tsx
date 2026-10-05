import { Box, Text, useKeybindings } from "@anthropic/ink"
import figures from "figures"
import React, { useCallback, useMemo, useRef } from "react"
import type { RefObject } from "react"
import type { MessageBundle } from "./state"
export {
  InVirtualListContext,
  MessageActionsSelectedContext,
  useSelectedMessageBg,
} from "../src-claude/stodex/message-actions"
import {
  InVirtualListContext,
  MessageActionsSelectedContext,
  useSelectedMessageBg,
} from "../src-claude/stodex/message-actions"

const NAVIGABLE_TYPES = ["user", "assistant"] as const
export type NavigableType = (typeof NAVIGABLE_TYPES)[number]
export type NavigableMessage = MessageBundle

type PrimaryInput = {
  label: string
  extract: (input: Record<string, unknown>) => string | undefined
}

const stringInput = (...keys: string[]) => (input: Record<string, unknown>) =>
  keys.flatMap((key) => typeof input[key] === "string" ? [input[key]] : [])[0]

const PRIMARY_INPUT: Record<string, PrimaryInput> = {
  read: { label: "path", extract: stringInput("file_path", "filePath") },
  edit: { label: "path", extract: stringInput("file_path", "filePath") },
  write: { label: "path", extract: stringInput("file_path", "filePath") },
  notebookedit: { label: "path", extract: stringInput("notebook_path", "notebookPath") },
  bash: { label: "command", extract: stringInput("command") },
  grep: { label: "pattern", extract: stringInput("pattern") },
  glob: { label: "pattern", extract: stringInput("pattern") },
  webfetch: { label: "url", extract: stringInput("url") },
  websearch: { label: "query", extract: stringInput("query") },
  task: { label: "prompt", extract: stringInput("prompt") },
  agent: { label: "prompt", extract: stringInput("prompt") },
}

export function isNavigableMessage(message: NavigableMessage) {
  if (message.info.role === "user") return selectableUserMessage(message)
  if (message.info.role !== "assistant") return false
  if (message.info.error) return true
  return message.parts.some((part) => {
    if (part.type === "text") return !part.synthetic && !part.ignored && Boolean(part.text.trim())
    if (part.type === "reasoning") return Boolean(part.text.trim())
    return part.type === "tool" || part.type === "subtask" || part.type === "file" || part.type === "retry" ||
      part.type === "compaction" || part.type === "step-start" || part.type === "step-finish" || part.type === "snapshot" ||
      part.type === "patch" || part.type === "agent"
  })
}

export function selectableUserMessage(message: MessageBundle) {
  if (message.info.role !== "user") return false
  return message.parts.some((part) => {
    if (part.type !== "text" || part.synthetic || !part.text.trim()) return false
    if (part.metadata?.claudeType === "bash-output") return false
    return !part.text.startsWith("<local-command-stdout") &&
      !part.text.startsWith("<local-command-stderr") &&
      !part.text.includes("<task-notification>") &&
      !part.text.includes("<teammate-message") &&
      !part.text.includes("<mcp-resource-update") &&
      !part.text.includes("<mcp-polling-update")
  })
}

export function toolCallOf(message: NavigableMessage) {
  const part = message.parts.find((candidate) => candidate.type === "tool")
  if (!part || part.type !== "tool") return
  return { name: part.tool, input: part.state.input }
}

export function isExpandableMessage(message: NavigableMessage) {
  if (message.info.role !== "assistant") return false
  if (message.info.error) return true
  return message.parts.some((part) => part.type === "tool" || part.type === "reasoning" || part.type === "subtask" ||
    part.type === "file" || part.type === "retry" || part.type === "compaction" || part.type === "snapshot" ||
    part.type === "patch" || part.type === "agent" || (part.type === "text" && part.text.length > 500))
}

export type MessageActionCaps = {
  copy: (text: string) => void
  edit: (message: MessageBundle) => Promise<void>
}

type MessageAction = {
  key: string
  label: string | ((state: MessageActionsState) => string)
  types: readonly NavigableType[]
  applies?: (state: MessageActionsState) => boolean
  stays?: true
  run: (message: NavigableMessage, caps: MessageActionCaps) => void
}

export const MESSAGE_ACTIONS: readonly MessageAction[] = [
  {
    key: "enter",
    label: (state) => state.expanded ? "collapse" : "expand",
    types: ["assistant"],
    applies: (state) => state.expandable,
    stays: true,
    run: () => {},
  },
  {
    key: "enter",
    label: "edit",
    types: ["user"],
    run: (message, caps) => void caps.edit(message),
  },
  {
    key: "c",
    label: "copy",
    types: NAVIGABLE_TYPES,
    run: (message, caps) => caps.copy(copyTextOf(message)),
  },
  {
    key: "p",
    label: (state) => `copy ${primaryInput(state.toolName!)!.label}`,
    types: ["assistant"],
    applies: (state) => Boolean(state.toolName && primaryInput(state.toolName)),
    run: (message, caps) => {
      const call = toolCallOf(message)
      if (!call) return
      const value = primaryInput(call.name)?.extract(call.input)
      if (value) caps.copy(value)
    },
  },
]

function isApplicable(action: MessageAction, state: MessageActionsState) {
  if (!action.types.includes(state.msgType)) return false
  return !action.applies || action.applies(state)
}

export type MessageActionsState = {
  uuid: string
  msgType: NavigableType
  expanded: boolean
  expandable: boolean
  toolName?: string
}

export type MessageActionsNav = {
  enterCursor: () => void
  navigatePrev: () => void
  navigateNext: () => void
  navigatePrevUser: () => void
  navigateNextUser: () => void
  navigateTop: () => void
  navigateBottom: () => void
  getSelected: () => NavigableMessage | null
}

export function useMessageActions(
  cursor: MessageActionsState | null,
  setCursor: React.Dispatch<React.SetStateAction<MessageActionsState | null>>,
  navRef: RefObject<MessageActionsNav | null>,
  caps: MessageActionCaps,
) {
  const cursorRef = useRef(cursor)
  cursorRef.current = cursor
  const capsRef = useRef(caps)
  capsRef.current = caps

  const handlers = useMemo(() => {
    const result: Record<string, () => void> = {
      "messageActions:prev": () => navRef.current?.navigatePrev(),
      "messageActions:next": () => navRef.current?.navigateNext(),
      "messageActions:prevUser": () => navRef.current?.navigatePrevUser(),
      "messageActions:nextUser": () => navRef.current?.navigateNextUser(),
      "messageActions:top": () => navRef.current?.navigateTop(),
      "messageActions:bottom": () => navRef.current?.navigateBottom(),
      "messageActions:escape": () => setCursor((current) => current?.expanded ? { ...current, expanded: false } : null),
      "messageActions:ctrlc": () => setCursor(null),
    }
    new Set(MESSAGE_ACTIONS.map((action) => action.key)).forEach((key) => {
      result[`messageActions:${key}`] = () => {
        const state = cursorRef.current
        if (!state) return
        const action = MESSAGE_ACTIONS.find((candidate) => candidate.key === key && isApplicable(candidate, state))
        if (!action) return
        if (action.stays) {
          setCursor((current) => current ? { ...current, expanded: !current.expanded } : null)
          return
        }
        const message = navRef.current?.getSelected()
        if (!message) return
        action.run(message, capsRef.current)
        setCursor(null)
      }
    })
    return result
  }, [navRef, setCursor])

  return {
    enter: useCallback(() => navRef.current?.enterCursor(), [navRef]),
    handlers,
  }
}

export function MessageActionsKeybindings({ handlers, isActive }: { handlers: Record<string, () => void>; isActive: boolean }) {
  useKeybindings(handlers, { context: "MessageActions", isActive })
  return null
}

export function MessageActionsBar({ cursor }: { cursor: MessageActionsState }) {
  const applicable = MESSAGE_ACTIONS.filter((action) => isApplicable(action, cursor))
  return (
    <Box flexDirection="column" flexShrink={0} paddingY={1}>
      <Box borderStyle="single" borderTop borderBottom={false} borderLeft={false} borderRight={false} borderDimColor />
      <Box paddingX={2} paddingY={1}>
        {applicable.map((action, index) => (
          <React.Fragment key={`${action.key}:${typeof action.label === "string" ? action.label : index}`}>
            {index > 0 ? <Text dimColor> · </Text> : null}
            <Text bold dimColor={false}>{action.key}</Text>
            <Text dimColor> {typeof action.label === "function" ? action.label(cursor) : action.label}</Text>
          </React.Fragment>
        ))}
        <Text dimColor> · </Text>
        <Text bold dimColor={false}>{figures.arrowUp}{figures.arrowDown}</Text>
        <Text dimColor> navigate · </Text>
        <Text bold dimColor={false}>esc</Text>
        <Text dimColor> back</Text>
      </Box>
    </Box>
  )
}

export function stripSystemReminders(text: string) {
  const close = "</system-reminder>"
  let value = text.trimStart()
  while (value.startsWith("<system-reminder>")) {
    const end = value.indexOf(close)
    if (end < 0) break
    value = value.slice(end + close.length).trimStart()
  }
  return value
}

export function userTextOf(message: MessageBundle) {
  return message.parts
    .flatMap((part) => part.type === "text" && !part.synthetic ? [stripSystemReminders(part.text)] : [])
    .filter(Boolean)
    .join("\n\n")
}

export function copyTextOf(message: NavigableMessage) {
  if (message.info.role === "user") return userTextOf(message)
  const content = message.parts.flatMap((part) => {
    if (part.type === "text" || part.type === "reasoning") return part.text ? [part.text] : []
    if (part.type === "subtask") return [`${part.agent} · ${part.description}`]
    if (part.type === "file") return [part.filename]
    if (part.type !== "tool") return []
    if (part.state.status === "completed") return part.state.output ? [part.state.output] : []
    if (part.state.status === "error") return part.state.error ? [part.state.error] : []
    return []
  })
  if (message.info.error) content.push(message.info.error.name)
  if (content.length > 0) return content.join("\n\n")
  const call = toolCallOf(message)
  if (!call) return ""
  return primaryInput(call.name)?.extract(call.input) ?? ""
}

function primaryInput(name: string) {
  const key = normalizeToolName(name)
  return Object.hasOwn(PRIMARY_INPUT, key) ? PRIMARY_INPUT[key] : undefined
}

function normalizeToolName(name: string) {
  return name.toLowerCase().replaceAll("_", "").replaceAll("-", "")
}
