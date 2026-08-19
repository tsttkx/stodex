import { Box, NoSelect, Text, TextHoverColorContext, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import React from "react"
import type { RefObject } from "react"
import { useVirtualScroll } from "../src-ccb/hooks/useVirtualScroll"
import { OffscreenFreeze } from "./ccb/OffscreenFreeze"
import { renderTruncatedContent } from "./ccb/terminal"
import { Markdown } from "./markdown"
import { MessageResponse } from "./message-response"
import { UserAgentNotificationMessage } from "./messages/UserAgentNotificationMessage"
import { useAppState } from "./state"
import type { MessageBundle } from "./state"
import { isToolResultTruncated, ToolMessage } from "./tool-message"
import { Welcome } from "./welcome"

const emptyMessages: MessageBundle[] = []
const emptyLocalOutputs: TranscriptLocalOutput[] = []
const maxPromptChars = 10_000
const promptHeadChars = 2_500
const promptTailChars = 2_500
const noReasoningID = "no-thinking"

export type TranscriptLocalOutput = {
  id: number
  afterMessageID?: string
  content: React.ReactNode
}

export const Transcript = React.memo(function Transcript({
  expanded,
  sessionID,
  collapseLongMessages = false,
  scrollRef,
  hidePastReasoning = false,
  localOutputs = emptyLocalOutputs,
}: {
  expanded: boolean
  sessionID?: string
  collapseLongMessages?: boolean
  scrollRef?: RefObject<ScrollBoxHandle | null>
  hidePastReasoning?: boolean
  localOutputs?: TranscriptLocalOutput[]
}) {
  const messages = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    return target ? (state.messages[target] ?? emptyMessages) : emptyMessages
  })
  const isContentExpanded = React.useCallback(() => expanded, [expanded])
  if (messages.length === 0 && localOutputs.length === 0) return <Welcome />
  const latestUserIndex = messages.findLastIndex((message) => message.info.role === "user")
  const latestReasoningID = hidePastReasoning
    ? messages
        .slice(latestUserIndex + 1)
        .findLast((message) => message.parts.some((part) => part.type === "reasoning" && part.text))
        ?.parts.findLast((part) => part.type === "reasoning" && part.text)?.id ?? noReasoningID
    : undefined
  if (scrollRef) {
    return (
      <VirtualTranscript
        messages={messages}
        expanded={expanded}
        collapseLongMessages={collapseLongMessages}
        latestReasoningID={latestReasoningID}
        scrollRef={scrollRef}
        localOutputs={localOutputs}
      />
    )
  }
  return (
    <Box flexDirection="column" paddingY={1}>
      {messages.length === 0 ? <Welcome /> : null}
      {transcriptEntries(messages, localOutputs, expanded, latestReasoningID).map((entry) =>
        entry.type === "local" ? (
          <OffscreenFreeze key={`local:${entry.output.id}`}>
            <MessageResponse>
              <Box flexDirection="column" flexShrink={0}>{entry.output.content}</Box>
            </MessageResponse>
          </OffscreenFreeze>
        ) : (
          <OffscreenFreeze key={entry.message.info.id}>
            <MessageView
              message={entry.message}
              expanded={expanded}
              collapseLongMessages={collapseLongMessages}
              isContentExpanded={isContentExpanded}
              latestReasoningID={latestReasoningID}
            />
          </OffscreenFreeze>
        ),
      )}
    </Box>
  )
})

function VirtualTranscript({
  messages,
  expanded,
  collapseLongMessages,
  latestReasoningID,
  scrollRef,
  localOutputs,
}: {
  messages: MessageBundle[]
  expanded: boolean
  collapseLongMessages: boolean
  latestReasoningID?: string
  scrollRef: RefObject<ScrollBoxHandle | null>
  localOutputs: TranscriptLocalOutput[]
}) {
  const { columns } = useTerminalSize()
  const [expandedKeys, setExpandedKeys] = React.useState<ReadonlySet<string>>(() => new Set())
  const onContentToggle = React.useCallback((key: string) => {
    setExpandedKeys((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const isContentExpanded = React.useCallback(
    (key: string) => expandedKeys.size > 0 && expandedKeys.has(key),
    [expandedKeys],
  )
  const entries = React.useMemo(
    () => transcriptEntries(messages, localOutputs, expanded, latestReasoningID),
    [expanded, latestReasoningID, localOutputs, messages],
  )
  const keys = React.useMemo(
    () => entries.map((entry) => entry.type === "local" ? `local:${entry.output.id}` : entry.message.info.id),
    [entries],
  )
  const virtual = useVirtualScroll(scrollRef, keys, columns)
  const [start, end] = virtual.range
  return (
    <>
      <Box ref={virtual.spacerRef} height={virtual.topSpacer} flexShrink={0} />
      {entries.slice(start, end).map((entry, index) => {
        const key = keys[start + index]!
        return (
          <Box key={key} ref={virtual.measureRef(key)} flexDirection="column" flexShrink={0}>
            {entry.type === "local" ? (
              <MessageResponse>{entry.output.content}</MessageResponse>
            ) : (
              <MessageView
                message={entry.message}
                expanded={expanded}
                collapseLongMessages={collapseLongMessages}
                isContentExpanded={isContentExpanded}
                onContentToggle={onContentToggle}
                latestReasoningID={latestReasoningID}
              />
            )}
          </Box>
        )
      })}
      {virtual.bottomSpacer > 0 ? <Box height={virtual.bottomSpacer} flexShrink={0} /> : null}
    </>
  )
}

function transcriptEntries(
  messages: MessageBundle[],
  localOutputs: TranscriptLocalOutput[],
  expanded: boolean,
  latestReasoningID?: string,
) {
  const entries: Array<
    | { type: "message"; message: MessageBundle }
    | { type: "local"; output: TranscriptLocalOutput }
  > = []
  const inserted = new Set<number>()
  messages.forEach((message) => {
    if (isRenderableMessage(message, expanded, latestReasoningID)) entries.push({ type: "message", message })
    localOutputs.forEach((output) => {
      if (output.afterMessageID !== message.info.id) return
      entries.push({ type: "local", output })
      inserted.add(output.id)
    })
  })
  localOutputs.forEach((output) => {
    if (!inserted.has(output.id)) entries.push({ type: "local", output })
  })
  return entries
}

function isRenderableMessage(message: MessageBundle, expanded: boolean, latestReasoningID?: string) {
  if (message.info.role === "user") {
    return message.parts.some(
      (part) => part.type === "text" && (!part.synthetic || Boolean(parseProgrammaticOutput(part.text))),
    )
  }
  if (message.info.error) return true
  return message.parts.some((part) => {
    if (part.type === "text") {
      if (part.synthetic) return Boolean(parseProgrammaticOutput(part.text))
      return !part.ignored && Boolean(part.text) && !Array.isArray(part.metadata?.memorySavedPaths)
    }
    if (part.type === "reasoning") {
      return expanded && Boolean(part.text) && (!latestReasoningID || part.id === latestReasoningID)
    }
    if (part.type === "tool") return part.tool !== "todowrite"
    return part.type === "subtask" || part.type === "file" || part.type === "retry" || part.type === "compaction"
  })
}

const MessageView = React.memo(function MessageView({
  message,
  expanded,
  collapseLongMessages,
  isContentExpanded,
  onContentToggle,
  latestReasoningID,
}: {
  message: MessageBundle
  expanded: boolean
  collapseLongMessages: boolean
  isContentExpanded: (key: string) => boolean
  onContentToggle?: (key: string) => void
  latestReasoningID?: string
}) {
  const { columns } = useTerminalSize()
  if (message.info.role === "user") {
    return (
      <>
        {message.parts.map((part) => {
          if (part.type !== "text") return null
          const output = part.synthetic ? parseProgrammaticOutput(part.text) : undefined
          const contentExpanded = collapseLongMessages ? isContentExpanded(part.id) : expanded
          if (output)
            return (
              <ExpandablePart
                key={part.id}
                content={programmaticContent(output)}
                contentKey={part.id}
                enabled={collapseLongMessages}
                expanded={contentExpanded}
                onToggle={onContentToggle}
              >
                <ProgrammaticPart
                  output={output}
                  contentExpanded={contentExpanded}
                  suppressExpandHint={collapseLongMessages}
                />
              </ExpandablePart>
            )
          if (part.synthetic) return null
          return (
            <ExpandablePart
              key={part.id}
              content={part.text}
              contentKey={part.id}
              enabled={collapseLongMessages}
              expanded={contentExpanded}
              onToggle={onContentToggle}
            >
              <Box flexDirection="column" marginTop={1} backgroundColor="userMessageBackground" paddingRight={1}>
                <Text>
                  {collapseLongMessages
                    ? contentExpanded
                      ? part.text
                      : renderTruncatedContent(part.text, columns, true)
                    : displayPrompt(part.text, expanded)}
                </Text>
              </Box>
            </ExpandablePart>
          )
        })}
      </>
    )
  }
  return (
    <Box flexDirection="column" width="100%">
      {message.parts.map((part) => {
        if (part.type === "text") {
          if (Array.isArray(part.metadata?.memorySavedPaths)) return null
          const output = part.synthetic ? parseProgrammaticOutput(part.text) : undefined
          const contentExpanded = collapseLongMessages ? isContentExpanded(part.id) : expanded
          if (output)
            return (
              <ExpandablePart
                key={part.id}
                content={programmaticContent(output)}
                contentKey={part.id}
                enabled={collapseLongMessages}
                expanded={contentExpanded}
                onToggle={onContentToggle}
              >
                <ProgrammaticPart
                  output={output}
                  contentExpanded={contentExpanded}
                  suppressExpandHint={collapseLongMessages}
                />
              </ExpandablePart>
            )
          if (part.synthetic || part.ignored || !part.text) return null
          if (part.metadata?.memoryCommandOutput === true)
            return (
              <MessageResponse key={part.id}>
                <Markdown>{part.text}</Markdown>
              </MessageResponse>
            )
          return (
            <ExpandablePart
              key={part.id}
              content={part.text}
              contentKey={part.id}
              enabled={collapseLongMessages}
              expanded={contentExpanded}
              onToggle={onContentToggle}
            >
              <Box alignItems="flex-start" flexDirection="row" marginTop={1} width="100%">
                <NoSelect fromLeftEdge minWidth={2}>
                  <Text>●</Text>
                </NoSelect>
                <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                  <Markdown>
                    {collapseLongMessages && !contentExpanded
                      ? renderTruncatedContent(part.text, columns, true)
                      : part.text}
                  </Markdown>
                </Box>
              </Box>
            </ExpandablePart>
          )
        }
        if (part.type === "reasoning") {
          if (!expanded) return null
          if (latestReasoningID && part.id !== latestReasoningID) return null
          return part.text ? (
            <Box key={part.id} flexDirection="column" gap={1} marginTop={1} width="100%">
              <Text dimColor italic>
                ∴ Thinking…
              </Text>
              <Box paddingLeft={2}>
                <Markdown dimColor>{part.text}</Markdown>
              </Box>
            </Box>
          ) : null
        }
        if (part.type === "tool") {
          const contentExpanded = collapseLongMessages ? isContentExpanded(part.id) : expanded
          return (
            <ExpandablePart
              key={part.id}
              content={toolContent(part)}
              contentKey={part.id}
              enabled={collapseLongMessages}
              expanded={contentExpanded}
              truncated={isToolResultTruncated(part)}
              onToggle={onContentToggle}
            >
              <ToolView part={part} contentExpanded={contentExpanded} suppressExpandHint={collapseLongMessages} />
            </ExpandablePart>
          )
        }
        if (part.type === "subtask") {
          const content = `${part.agent} · ${part.description}`
          const contentExpanded = collapseLongMessages ? isContentExpanded(part.id) : expanded
          return (
            <ExpandablePart
              key={part.id}
              content={content}
              contentKey={part.id}
              enabled={collapseLongMessages}
              expanded={contentExpanded}
              onToggle={onContentToggle}
            >
              <AssistantText
                text={
                  collapseLongMessages && !contentExpanded ? renderTruncatedContent(content, columns, true) : content
                }
                color="suggestion"
              />
            </ExpandablePart>
          )
        }
        if (part.type === "file")
          return (
            <MessageResponse key={part.id}>
              <Text dimColor>{part.filename ?? part.url}</Text>
            </MessageResponse>
          )
        if (part.type === "retry")
          return (
            <MessageResponse key={part.id}>
              <Text color="warning">Retry {part.attempt}</Text>
            </MessageResponse>
          )
        if (part.type === "compaction")
          return (
            <MessageResponse key={part.id}>
              <Text dimColor>Context compacted</Text>
            </MessageResponse>
          )
        return null
      })}
      {message.info.error ? (
        <ExpandablePart
          content={messageError(message.info.error)}
          contentKey={`${message.info.id}:error`}
          enabled={collapseLongMessages}
          expanded={collapseLongMessages ? isContentExpanded(`${message.info.id}:error`) : expanded}
          onToggle={onContentToggle}
        >
          <MessageResponse>
            <Text color="error">
              {collapseLongMessages && !isContentExpanded(`${message.info.id}:error`)
                ? renderTruncatedContent(messageError(message.info.error), columns, true)
                : messageError(message.info.error)}
            </Text>
          </MessageResponse>
        </ExpandablePart>
      ) : null}
    </Box>
  )
})

/** Stodex 特有的 subtask 行（ccb 没有对应物），沿用 ccb 的 ●+缩进版式。 */
function AssistantText({ text, color }: { text: string; color?: "suggestion" | "error" }) {
  return (
    <Box alignItems="flex-start" flexDirection="row" marginTop={1} width="100%">
      <NoSelect fromLeftEdge minWidth={2}>
        <Text color={color ?? "text"}>●</Text>
      </NoSelect>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text color={color}>{text}</Text>
      </Box>
    </Box>
  )
}

function ToolView({
  part,
  contentExpanded,
  suppressExpandHint,
}: {
  part: Extract<MessageBundle["parts"][number], { type: "tool" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const { columns } = useTerminalSize()
  if (part.tool === "todowrite") return null
  const state = part.state
  const title = "title" in state && state.title ? state.title : part.tool
  const output =
    state.status === "completed" && part.tool.toLowerCase().replaceAll("_", "").replaceAll("-", "") !== "task"
      ? parseProgrammaticOutput(state.output)
      : undefined
  if (!output)
    return (
      <ToolMessage
        part={part}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  const status = output.kind === "task" ? output.state : output.status
  return (
    <Box flexDirection="column" marginTop={1} width="100%">
      <Box flexDirection="row" flexWrap="nowrap">
        <NoSelect fromLeftEdge minWidth={2}>
          <Text
            color={status === "error" || status === "failed" ? "error" : status === "completed" ? "success" : undefined}
            dimColor={status !== "error" && status !== "failed" && status !== "completed"}
          >
            ●
          </Text>
        </NoSelect>
        <Text bold wrap="truncate-end">
          {title}
        </Text>
      </Box>
      {state.status === "error" ? (
        <MessageResponse>
          <Text color="error">
            {contentExpanded ? state.error : renderTruncatedContent(state.error, columns, suppressExpandHint)}
          </Text>
        </MessageResponse>
      ) : null}
      {output ? (
        <ProgrammaticDetails
          output={output}
          contentExpanded={contentExpanded}
          includeSummary
          suppressExpandHint={suppressExpandHint}
        />
      ) : null}
      {!output && state.status === "completed" && state.output ? (
        <MessageResponse>
          <Text dimColor>
            {contentExpanded ? state.output : renderTruncatedContent(state.output, columns, suppressExpandHint)}
          </Text>
        </MessageResponse>
      ) : null}
    </Box>
  )
}

type ProgrammaticOutput =
  | {
      kind: "task"
      id: string
      state: string
      summary?: string
      body: string
      error: boolean
    }
  | {
      kind: "coordinator"
      execution: string
      status: string
      body: string
    }
  | {
      kind: "notification"
      id: string
      status: string
      summary: string
    }

export function parseProgrammaticOutput(value: string): ProgrammaticOutput | undefined {
  const text = value.trim()
  const notification = text.match(/^<task-notification>\r?\n([\s\S]*)\r?\n<\/task-notification>$/)
  if (notification) {
    const id = notification[1]!.match(/<task-id>([\s\S]*?)<\/task-id>/)?.[1]
    const status = notification[1]!.match(/<status>([\s\S]*?)<\/status>/)?.[1]
    const summary = notification[1]!.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
    if (!id || !status || !summary) return
    return { kind: "notification", id, status, summary }
  }
  const task = text.match(/^<task id="([^"]+)" state="([^"]+)">\r?\n([\s\S]*)\r?\n<\/task>$/)
  if (task) {
    const summary = task[3]!.match(/^<summary>([\s\S]*?)<\/summary>\r?\n/)
    const content = summary ? task[3]!.slice(summary[0].length) : task[3]!
    const result = content.match(/^<(task_result|task_error)>\r?\n?([\s\S]*?)\r?\n?<\/\1>$/)
    if (!result) return
    return {
      kind: "task",
      id: task[1]!,
      state: task[2]!,
      summary: summary?.[1],
      body: result[2]!.trim(),
      error: result[1] === "task_error",
    }
  }
  const coordinator = text.match(
    /^<coordinator-event execution="([^"]+)" status="([^"]+)">\r?\n?([\s\S]*?)\r?\n?<\/coordinator-event>$/,
  )
  if (!coordinator) return
  return {
    kind: "coordinator",
    execution: coordinator[1]!,
    status: coordinator[2]!,
    body: coordinator[3]!.trim(),
  }
}

function programmaticContent(output: ProgrammaticOutput) {
  if (output.kind === "notification") return output.summary
  return `${output.kind === "task" ? (output.summary ?? "") : ""}\n${output.body}`
}

function ProgrammaticPart({
  output,
  contentExpanded,
  suppressExpandHint,
}: {
  output: ProgrammaticOutput
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const { columns } = useTerminalSize()
  if (output.kind === "notification")
    return <UserAgentNotificationMessage addMargin summary={output.summary} status={output.status} />
  const error = output.kind === "task" ? output.error || output.state === "error" : output.status === "failed"
  const title = output.kind === "task" ? (output.summary ?? `Task ${output.state}`) : `Static Workflow ${output.status}`
  return (
    <Box flexDirection="column" width="100%">
      <AssistantText
        text={contentExpanded ? title : renderTruncatedContent(title, columns, suppressExpandHint)}
        color={error ? "error" : output.kind === "task" && output.state === "running" ? "suggestion" : undefined}
      />
      <ProgrammaticDetails output={output} contentExpanded={contentExpanded} suppressExpandHint={suppressExpandHint} />
    </Box>
  )
}

function ProgrammaticDetails({
  output,
  contentExpanded,
  includeSummary = false,
  suppressExpandHint,
}: {
  output: ProgrammaticOutput
  contentExpanded: boolean
  includeSummary?: boolean
  suppressExpandHint: boolean
}) {
  const { columns } = useTerminalSize()
  if (output.kind === "notification") return null
  const running = output.kind === "task" && output.state === "running"
  const error = output.kind === "task" ? output.error || output.state === "error" : output.status === "failed"
  const heading =
    output.kind === "task"
      ? `${includeSummary && output.summary ? `${output.summary} · ` : ""}${output.id} · ${output.state}`
      : `${output.execution} · ${output.status}`
  return (
    <MessageResponse>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Text color={error ? "error" : undefined} dimColor={!error}>
          {heading}
        </Text>
        {!running && output.body ? (
          <Box marginTop={1} flexDirection="column">
            <Markdown dimColor={!error}>
              {contentExpanded ? output.body : renderTruncatedContent(output.body, columns, suppressExpandHint)}
            </Markdown>
          </Box>
        ) : null}
      </Box>
    </MessageResponse>
  )
}

function ExpandablePart({
  content,
  contentKey,
  enabled,
  expanded,
  truncated,
  onToggle,
  children,
}: {
  content: string
  contentKey: string
  enabled: boolean
  expanded: boolean
  truncated?: boolean
  onToggle?: (key: string) => void
  children: React.ReactNode
}) {
  const { columns } = useTerminalSize()
  const [hovered, setHovered] = React.useState(false)
  const clickable = enabled && (truncated ?? renderTruncatedContent(content, columns, true).includes("… +"))
  return (
    <Box
      flexDirection="column"
      backgroundColor={expanded ? "userMessageBackgroundHover" : undefined}
      paddingBottom={expanded ? 1 : undefined}
      onClick={
        clickable
          ? (event) => {
              if (!event.cellIsBlank) onToggle?.(contentKey)
            }
          : undefined
      }
      onMouseEnter={clickable ? () => setHovered(true) : undefined}
      onMouseLeave={clickable ? () => setHovered(false) : undefined}
    >
      <TextHoverColorContext.Provider value={hovered && !expanded ? "text" : undefined}>
        {children}
      </TextHoverColorContext.Provider>
    </Box>
  )
}

function toolContent(part: Extract<MessageBundle["parts"][number], { type: "tool" }>) {
  if (part.state.status === "error") return part.state.error
  if (part.state.status !== "completed") return ""
  const output = parseProgrammaticOutput(part.state.output)
  if (!output) return part.state.output
  return output.kind === "notification" ? output.summary : output.body
}

function displayPrompt(value: string, expanded: boolean) {
  if (expanded) return value
  if (value.length <= maxPromptChars) return value
  const head = value.slice(0, promptHeadChars)
  const tail = value.slice(-promptTailChars)
  const hiddenLines = value.slice(promptHeadChars, -promptTailChars).split("\n").length - 1
  return `${head}\n… +${hiddenLines} lines …\n${tail}`
}

function messageError(error: { name: string; data: object }) {
  if ("message" in error.data && typeof error.data.message === "string") return error.data.message
  return error.name
}
