import { Ansi, Box, NoSelect, RawAnsi, Text, stringWidth, useTerminalSize, useTheme } from "@anthropic/ink"
import type { StructuredPatchHunk } from "diff"
import { parsePatch, structuredPatch } from "diff"
import { homedir } from "node:os"
import { isAbsolute, relative, resolve, sep } from "node:path"
import React, { useMemo } from "react"
import { ColorFile } from "./claude/color-diff"
import { ToolUseLoader } from "./claude/ToolUseLoader"
import { renderTruncatedContent } from "./claude/terminal"
import { Markdown } from "./markdown"
import { MessageResponse } from "./message-response"
import { useSelectedMessageBg } from "./message-actions"
import { ShellProgressMessage } from "./shell/ShellProgressMessage"
import { HookProgressMessage } from "./messages/HookProgressMessage"
import { InterruptedByUser, isInterruptedMessage } from "./messages/InterruptedByUser"
import type { MessageBundle, SessionHookActivity } from "./state"
import { StructuredDiff } from "./structured-diff"
import { normalizeWebSearchResult } from "../src-claude/stodex/web-search-result"
import { renderToolResultMessage } from "../src-claude/tools/WebSearchTool/UI"

type ToolPart = Extract<MessageBundle["parts"][number], { type: "tool" }>
type ToolState = ToolPart["state"]
type ToolInput = ToolState["input"]

type FileChange = {
  filePath: string
  additions?: number
  deletions?: number
  patch?: string
  before?: string
  after?: string
}

const maxCommandDisplayLines = 2
const maxCommandDisplayChars = 160
const maxWriteLines = 10
const maxMcpFlatJsonKeys = 12
const maxMcpFlatJsonChars = 5_000
const maxMcpJsonChars = 200_000
const mcpUnwrapMinStringLength = 200

export function ToolMessage({
  part,
  contentExpanded,
  hookActivities = [],
  isTranscriptMode = false,
  suppressExpandHint,
}: {
  part: ToolPart
  contentExpanded: boolean
  hookActivities?: SessionHookActivity[]
  isTranscriptMode?: boolean
  suppressExpandHint: boolean
}) {
  const selectedBackground = useSelectedMessageBg()
  const state = part.state
  const tool = normalizeTool(part.tool)
  if (["todowrite", "taskcreate", "taskget", "tasklist", "taskupdate"].includes(tool) && state.status !== "error") return null
  if (tool === "question" && state.status !== "error") {
    return state.status === "completed" ? <QuestionResult state={state} /> : null
  }
  if (tool === "question" && questionRejected(state)) return <QuestionRejected />
  if ((tool === "planexit" || tool === "exitplanmode") && state.status !== "error") {
    return state.status === "completed" ? <PlanExitResult state={state} /> : null
  }
  if ((tool === "planexit" || tool === "exitplanmode") && questionRejected(state)) return <PlanExitRejected />
  const presentation = toolPresentation(part, contentExpanded)
  const permissionDecision = state.status === "error" ? permissionFailure(state) : undefined
  return (
    <Box flexDirection="column" marginTop={1} width="100%" backgroundColor={selectedBackground}>
      <HookProgressMessage
        hookEvent="PreToolUse"
        activities={hookActivities}
        toolUseID={part.callID}
        isTranscriptMode={isTranscriptMode}
      />
      <Box flexDirection="row" flexWrap="nowrap" minWidth={stringWidth(presentation.name) + 2}>
        <NoSelect fromLeftEdge>
          <ToolUseLoader
            shouldAnimate={state.status === "pending" || state.status === "running"}
            isUnresolved={state.status === "pending" || state.status === "running"}
            isError={state.status === "error"}
          />
        </NoSelect>
        <Box flexShrink={0}>
          <Text bold wrap="truncate-end">
            {presentation.name}
          </Text>
        </Box>
        {presentation.summary ? (
          <Box flexWrap="nowrap">
            <Text>({presentation.summary})</Text>
          </Box>
        ) : null}
      </Box>
      {state.status === "pending" && isBash(part.tool) ? (
        <MessageResponse height={1}>
          <Text dimColor>Waiting…</Text>
        </MessageResponse>
      ) : null}
      {state.status === "running" ? <ToolProgress part={part} verbose={contentExpanded} /> : null}
      {state.status === "error" && permissionDecision ? (
        <MessageResponse height={1}>
          <Text dimColor>{permissionDecision === "rejected" ? "Tool use rejected" : "Tool use denied"}</Text>
        </MessageResponse>
      ) : state.status === "error" ? (
        isInterruptedMessage(state.error) ? (
          <MessageResponse height={1}><InterruptedByUser /></MessageResponse>
        ) : (
          <OutputLine
            content={state.error}
            contentExpanded={contentExpanded}
            suppressExpandHint={suppressExpandHint}
            error
          />
        )
      ) : null}
      {state.status === "completed" ? (
        <ToolResult
          part={part}
          contentExpanded={contentExpanded}
          suppressExpandHint={suppressExpandHint}
        />
      ) : null}
      {state.status === "completed" ? (
        <HookProgressMessage
          hookEvent="PostToolUse"
          activities={hookActivities}
          toolUseID={part.callID}
          isTranscriptMode={isTranscriptMode}
        />
      ) : null}
    </Box>
  )
}

function permissionFailure(state: Extract<ToolState, { status: "error" }>) {
  if (state.metadata?.permissionDecision === "rejected") return "rejected"
  if (state.metadata?.permissionDecision === "denied") return "denied"
  if (state.error.startsWith("The user rejected permission to use this specific tool call")) return "rejected"
  if (state.error.startsWith("The user has specified a rule which prevents you from using this specific tool call"))
    return "denied"
}

export function isToolResultTruncated(part: ToolPart) {
  if (part.state.status !== "completed" || normalizeTool(part.tool) !== "write") return undefined
  const content = stringValue(part.state.input.content) ?? ""
  let position = 0
  for (let index = 0; index < maxWriteLines; index++) {
    position = content.indexOf("\n", position)
    if (position === -1) return false
    position++
  }
  return position < content.length
}

export function toolPresentation(part: ToolPart, verbose = false) {
  const input = part.state.input
  const tool = normalizeTool(part.tool)
  if (tool === "bash" || tool === "shell") {
    return { name: "Bash", summary: bashCommand(input.command, verbose) }
  }
  if (tool === "edit") {
    return {
      name: input.oldString === "" || input.old_string === "" ? "Create" : "Update",
      summary: inputPath(input, verbose),
    }
  }
  if (tool === "write") return { name: "Write", summary: inputPath(input, verbose) }
  if (tool === "applypatch") {
    const changes = fileChanges(part.state)
    return {
      name: "Update",
      summary: changes.length === 1 ? (verbose ? changes[0]!.filePath : displayPath(changes[0]!.filePath)) : undefined,
    }
  }
  if (tool === "read" || tool === "list") return { name: "Read", summary: readSummary(input, verbose) }
  if (tool === "glob" || tool === "grep") return { name: "Search", summary: searchSummary(input, verbose) }
  if (tool === "webfetch") return { name: "Fetch", summary: stringValue(input.url) }
  if (tool === "websearch") return { name: "Web Search", summary: stringValue(input.query) ? `"${input.query}"` : undefined }
  if (tool === "task") {
    const type = stringValue(input.subagent_type) ?? stringValue(input.subagentType)
    return {
      name: !type || type === "worker" || type === "general-purpose" ? "Agent" : type,
      summary: stringValue(input.description),
    }
  }
  if (tool === "sendmessage") {
    const recipient = stringValue(input.recipient) ?? stringValue(input.to)
    return {
      name: "Send Message",
      summary:
        stringValue(input.summary) ??
        (recipient && !/^(?:ses_|session-ses_|task_msg_)/.test(recipient) ? recipient : undefined),
    }
  }
  if (tool === "taskoutput") {
    const metadata = "metadata" in part.state ? part.state.metadata : undefined
    const task = isRecord(metadata?.task) ? metadata.task : undefined
    return {
      name: "Task Output",
      summary:
        stringValue(metadata?.taskDescription) ??
        stringValue(task?.description),
    }
  }
  if (tool === "taskstop") return { name: "Task Stop", summary: undefined }
  if (tool === "skill") return { name: "Skill", summary: stringValue(input.name) }
  if (tool === "question") return { name: "AskUserQuestion", summary: undefined }
  if (tool === "lsp") return { name: "LSP", summary: lspSummary(input, verbose) }
  if (tool === "planexit") return { name: "ExitPlanMode", summary: undefined }
  if (tool === "workflow") {
    return {
      name: "Workflow",
      summary:
        stringValue(input.description) ??
        stringValue(input.title) ??
        stringValue(input.name) ??
        stringValue(input.scriptPath),
    }
  }
  if (tool === "execute") return { name: "Execute", summary: codeSummary(input.code, verbose) }
  if (tool.startsWith("coordinator")) {
    const title = "title" in part.state && part.state.title ? part.state.title : part.tool
    return { name: title, summary: coordinatorSummary(input) }
  }
  if (tool === "localmemoryrecall") {
    const action = stringValue(input.action) ?? "list_stores"
    const store = stringValue(input.store) ? ` ${input.store}` : ""
    const key = stringValue(input.key) ? `/${input.key}` : ""
    const full = action === "fetch" && input.preview_only === false ? " (full)" : ""
    return { name: "LocalMemoryRecall", summary: `${action}${store}${key}${full}` }
  }
  const title = "title" in part.state && part.state.title ? part.state.title : part.tool
  return { name: title, summary: mcpInputSummary(input, verbose) }
}

function ToolProgress({ part, verbose }: { part: ToolPart; verbose: boolean }) {
  const tool = normalizeTool(part.tool)
  if (isBash(tool)) {
    const progress = "metadata" in part.state ? part.state.metadata : undefined
    if (progress?.type !== "bash_progress") return <ProgressLine>Running…</ProgressLine>
    return (
      <ShellProgressMessage
        output={stringValue(progress.output) ?? ""}
        fullOutput={stringValue(progress.fullOutput) ?? ""}
        elapsedTimeSeconds={finiteNumber(progress.elapsedTimeSeconds)}
        totalLines={finiteNumber(progress.totalLines)}
        totalBytes={finiteNumber(progress.totalBytes)}
        timeoutMs={finiteNumber(progress.timeoutMs)}
        verbose={verbose}
      />
    )
  }
  if (tool === "webfetch") {
    return (
      <MessageResponse height={1}>
        <Text dimColor>Fetching…</Text>
      </MessageResponse>
    )
  }
  if (tool === "websearch") return <ProgressLine>Searching…</ProgressLine>
  if (tool === "taskoutput") {
    const progress = "metadata" in part.state ? part.state.metadata : undefined
    if (progress?.type !== "waiting_for_task") return <ProgressLine>Waiting for task</ProgressLine>
    return (
      <Box flexDirection="column">
        {stringValue(progress.taskDescription) ? <Text>  {stringValue(progress.taskDescription)}</Text> : null}
        <Text>     Waiting for task <Text dimColor>(esc to give additional instructions)</Text></Text>
      </Box>
    )
  }
  if (tool === "task" || tool === "skill") return <ProgressLine>Initializing…</ProgressLine>
  if (tool === "workflow") return <ProgressLine>Launching…</ProgressLine>
  if (tool === "execute") {
    const calls = toolCalls("metadata" in part.state ? part.state.metadata : undefined)
    const latest = calls.at(-1)
    return <ProgressLine>{latest ? `${latest.tool} · ${latest.status}` : "Running…"}</ProgressLine>
  }
  if (tool === "lsp" || tool.startsWith("coordinator")) return <ProgressLine>Running…</ProgressLine>
  if (isMcpTool(part.tool)) return <ProgressLine>Running…</ProgressLine>
  return null
}

function ProgressLine({ children }: { children: React.ReactNode }) {
  return (
    <MessageResponse height={1}>
      <Text dimColor>{children}</Text>
    </MessageResponse>
  )
}

function ToolResult({
  part,
  contentExpanded,
  suppressExpandHint,
}: {
  part: ToolPart
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  if (part.state.status !== "completed") return null
  const tool = normalizeTool(part.tool)
  if (tool === "bash" || tool === "shell") {
    const output = stringValue(part.state.metadata.output) ?? part.state.output
    if (!output.trim() || output.trim().toLowerCase() === "(no output)") {
      return (
        <MessageResponse height={1}>
          <Text dimColor>(No output)</Text>
        </MessageResponse>
      )
    }
    return (
      <OutputLine
        content={output}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "edit" || tool === "applypatch") {
    return <FileEditResult state={part.state} contentExpanded={contentExpanded} />
  }
  if (tool === "write") {
    return (
      <FileWriteResult
        input={part.state.input}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "read" || tool === "list") return <ReadResult state={part.state} />
  if (tool === "glob" || tool === "grep") {
    return (
      <SearchResult
        state={part.state}
        tool={tool}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "webfetch") {
    return (
      <WebFetchResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "websearch") return renderToolResultMessage(normalizeWebSearchResult(part, parseJson(part.state.output)))
  if (tool === "skill") return <SkillResult />
  if (tool === "lsp") {
    return (
      <LspResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "task") {
    return (
      <TaskResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "taskoutput") return <TaskOutputResult state={part.state} contentExpanded={contentExpanded} />
  if (tool === "workflow") {
    return (
      <BackgroundWorkflowResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "execute") {
    return (
      <ExecuteResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool.startsWith("coordinator")) {
    return (
      <CoordinatorResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (tool === "localmemoryrecall") {
    return (
      <LocalMemoryRecallResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (isMcpTool(part.tool)) {
    return (
      <McpResult
        state={part.state}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  if (!part.state.output) return null
  return (
    <OutputLine
      content={part.state.output}
      contentExpanded={contentExpanded}
      suppressExpandHint={suppressExpandHint}
    />
  )
}

function McpResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const images = state.attachments?.filter((item) => item.mime.startsWith("image/")) ?? []
  if (!state.output && images.length === 0) {
    return (
      <MessageResponse height={1}>
        <Text dimColor>(No content)</Text>
      </MessageResponse>
    )
  }
  return (
    <Box flexDirection="column" width="100%">
      {images.map((item, index) => (
        <MessageResponse key={`${item.mime}:${index}`} height={1}>
          <Text>[Image]</Text>
        </MessageResponse>
      ))}
      {state.output ? (
        <McpTextOutput
          content={state.output}
          contentExpanded={contentExpanded}
          suppressExpandHint={suppressExpandHint}
        />
      ) : null}
    </Box>
  )
}

function McpTextOutput({
  content,
  contentExpanded,
  suppressExpandHint,
}: {
  content: string
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const unwrapped = unwrapMcpTextPayload(content)
  if (unwrapped) {
    return (
      <Box flexDirection="column">
        {unwrapped.extras.length > 0 ? (
          <MessageResponse height={1}>
            <Text dimColor>{unwrapped.extras.map(([key, value]) => `${key}: ${value}`).join(" · ")}</Text>
          </MessageResponse>
        ) : null}
        <OutputLine
          content={unwrapped.body}
          contentExpanded={contentExpanded}
          suppressExpandHint={suppressExpandHint}
        />
      </Box>
    )
  }
  const flat = flattenMcpJson(content)
  if (flat) {
    const width = Math.max(...flat.map(([key]) => stringWidth(key)))
    return (
      <MessageResponse>
        <Box flexDirection="column">
          {flat.map(([key, value], index) => (
            <Text key={`${key}:${index}`}>
              <Text dimColor>{key.padEnd(width)}: </Text>
              <Ansi>{value}</Ansi>
            </Text>
          ))}
        </Box>
      </MessageResponse>
    )
  }
  return <OutputLine content={content} contentExpanded={contentExpanded} suppressExpandHint={suppressExpandHint} />
}

function WebFetchResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const image = state.attachments?.some((item) => item.mime.startsWith("image/"))
  const summary = image ? "Received image" : `Received ${formatFileSize(Buffer.byteLength(state.output))}`
  return (
    <Box flexDirection="column">
      <MessageResponse height={1}>
        <Text>{summary}</Text>
      </MessageResponse>
      {contentExpanded && state.output ? (
        <OutputLine content={state.output} contentExpanded suppressExpandHint={suppressExpandHint} />
      ) : null}
    </Box>
  )
}

function SkillResult() {
  return (
    <MessageResponse height={1}>
      <Text>Successfully loaded skill</Text>
    </MessageResponse>
  )
}

function QuestionResult({ state }: { state: Extract<ToolState, { status: "completed" }> }) {
  const questions = Array.isArray(state.input.questions) ? state.input.questions : []
  const answers = Array.isArray(state.metadata.answers) ? state.metadata.answers : []
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        <NoSelect fromLeftEdge minWidth={2}><Text>●</Text></NoSelect>
        <Text>User answered Stodex&apos;s questions:</Text>
      </Box>
      <MessageResponse>
        <Box flexDirection="column">
          {questions.map((item, index) => {
            const question = isRecord(item) ? stringValue(item.question) : undefined
            const answer = Array.isArray(answers[index])
              ? answers[index].filter((value): value is string => typeof value === "string").join(", ")
              : stringValue(answers[index])
            return question ? <Text key={`${index}:${question}`} dimColor>· {question} → {answer || "Unanswered"}</Text> : null
          })}
        </Box>
      </MessageResponse>
    </Box>
  )
}

function QuestionRejected() {
  return (
    <Box flexDirection="row" marginTop={1}>
      <NoSelect fromLeftEdge minWidth={2}><Text>●</Text></NoSelect>
      <Text>User declined to answer questions</Text>
    </Box>
  )
}

function PlanExitResult({ state }: { state: Extract<ToolState, { status: "completed" }> }) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        <NoSelect fromLeftEdge minWidth={2}><Text color="planMode">●</Text></NoSelect>
        <Text>User approved Stodex&apos;s plan</Text>
      </Box>
      <MessageResponse height={1}><Text dimColor>{state.title}</Text></MessageResponse>
    </Box>
  )
}

function PlanExitRejected() {
  return (
    <Box flexDirection="row" marginTop={1}>
      <NoSelect fromLeftEdge minWidth={2}><Text color="planMode">●</Text></NoSelect>
      <Text>User declined to exit plan mode</Text>
    </Box>
  )
}

const lspLabels: Record<string, { singular: string; plural: string; special?: string }> = {
  goToDefinition: { singular: "definition", plural: "definitions" },
  findReferences: { singular: "reference", plural: "references" },
  documentSymbol: { singular: "symbol", plural: "symbols" },
  workspaceSymbol: { singular: "symbol", plural: "symbols" },
  hover: { singular: "hover info", plural: "hover info", special: "available" },
  goToImplementation: { singular: "implementation", plural: "implementations" },
  prepareCallHierarchy: { singular: "call item", plural: "call items" },
  incomingCalls: { singular: "caller", plural: "callers" },
  outgoingCalls: { singular: "callee", plural: "callees" },
}

function LspResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const operation = stringValue(state.input.operation) ?? "operation"
  const results = Array.isArray(state.metadata.result) ? state.metadata.result : undefined
  if (!results) {
    return <OutputLine content={state.output} contentExpanded suppressExpandHint={suppressExpandHint} />
  }
  const files = new Set(
    results.flatMap((item) => {
      if (!isRecord(item)) return []
      const uri = stringValue(item.uri) ?? stringValue(item.targetUri)
      return uri ? [uri] : []
    }),
  ).size
  const label = lspLabels[operation] ?? { singular: "result", plural: "results" }
  const noun = results.length === 1 ? label.singular : label.plural
  const summary = operation === "hover" && results.length > 0 && label.special
    ? `Hover info ${label.special}`
    : `Found ${results.length} ${noun}`
  return (
    <Box flexDirection="column">
      <MessageResponse height={contentExpanded ? undefined : 1}>
        <Box flexDirection="column">
          <Text>
            {summary}{files > 1 ? ` across ${files} files` : ""}
            {!contentExpanded && results.length > 0 && !suppressExpandHint ? " (ctrl+o to expand)" : ""}
          </Text>
          {contentExpanded ? <Ansi>{state.output}</Ansi> : null}
        </Box>
      </MessageResponse>
    </Box>
  )
}

function TaskResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const output = taskOutput(state.output)
  const background = state.metadata.background === true || output?.state === "running"
  const prompt = stringValue(state.input.prompt)
  if (background) {
    return (
      <Box flexDirection="column">
        <MessageResponse height={1}>
          <Text>
            Backgrounded agent
            {!contentExpanded && !suppressExpandHint ? <Text dimColor> (ctrl+o to expand)</Text> : null}
          </Text>
        </MessageResponse>
        {contentExpanded && prompt ? <MessageResponse><Markdown>{prompt}</Markdown></MessageResponse> : null}
      </Box>
    )
  }
  const duration = state.time.end - state.time.start
  return (
    <Box flexDirection="column">
      {contentExpanded && prompt ? <MessageResponse><Markdown>{prompt}</Markdown></MessageResponse> : null}
      {contentExpanded && output?.body ? (
        <OutputLine content={output.body} contentExpanded suppressExpandHint={suppressExpandHint} />
      ) : null}
      <MessageResponse height={1}><Text>Done ({formatDuration(duration)})</Text></MessageResponse>
      {!contentExpanded && !suppressExpandHint ? <Text dimColor>  (ctrl+o to expand)</Text> : null}
    </Box>
  )
}

function TaskOutputResult({
  state,
  contentExpanded,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
}) {
  const task = isRecord(state.metadata.task) ? state.metadata.task : undefined
  const retrieval = stringValue(state.metadata.retrieval_status)
  if (!task) {
    return <MessageResponse height={1}><Text dimColor>No task output available</Text></MessageResponse>
  }
  if (retrieval === "timeout" || retrieval === "not_ready" || task.status === "running") {
    return <MessageResponse height={1}><Text dimColor>Task is still running…</Text></MessageResponse>
  }
  if (!contentExpanded) {
    return <MessageResponse height={1}><Text dimColor>Read output (ctrl+o to expand)</Text></MessageResponse>
  }
  const prompt = stringValue(task.prompt)
  const result = stringValue(task.result) ?? stringValue(task.output)
  const error = stringValue(task.error)
  return (
    <Box flexDirection="column">
      <Text>{stringValue(task.description) ?? "Task output"}</Text>
      {prompt ? <MessageResponse><Markdown>{prompt}</Markdown></MessageResponse> : null}
      {result ? <MessageResponse><Markdown>{result}</Markdown></MessageResponse> : null}
      {error ? <MessageResponse><Text color="error">{error}</Text></MessageResponse> : null}
    </Box>
  )
}

function BackgroundWorkflowResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  return (
    <Box flexDirection="column">
      <MessageResponse height={1}>
        <Text>
          Backgrounded workflow
          {!contentExpanded && !suppressExpandHint ? <Text dimColor> (ctrl+o to expand)</Text> : null}
        </Text>
      </MessageResponse>
      {contentExpanded ? <OutputLine content={state.output} contentExpanded suppressExpandHint /> : null}
    </Box>
  )
}

function ExecuteResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const count = toolCalls(state.metadata).length
  const duration = formatDuration(state.time.end - state.time.start)
  return (
    <Box flexDirection="column">
      <MessageResponse height={1}>
        <Text>Done ({count} tool {count === 1 ? "use" : "uses"} · {duration})</Text>
      </MessageResponse>
      {contentExpanded && state.output ? <OutputLine content={state.output} contentExpanded suppressExpandHint /> : null}
      {!contentExpanded && state.output && !suppressExpandHint ? <Text dimColor>  (ctrl+o to expand)</Text> : null}
    </Box>
  )
}

function CoordinatorResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  if (contentExpanded) return <OutputLine content={state.output} contentExpanded suppressExpandHint />
  const summary = state.output.split(/\r?\n/, 1)[0]?.trim() || "Done"
  return (
    <MessageResponse height={1}>
      <Text>{summary}{!suppressExpandHint && state.output.includes("\n") ? " (ctrl+o to expand)" : ""}</Text>
    </MessageResponse>
  )
}

function LocalMemoryRecallResult({
  state,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const output = isRecord(state.metadata) && typeof state.metadata.action === "string"
    ? state.metadata
    : parseJson(state.output)
  if (!isRecord(output)) {
    return <OutputLine content={state.output} contentExpanded={contentExpanded} suppressExpandHint={suppressExpandHint} />
  }
  if (typeof output.error === "string") {
    return (
      <MessageResponse height={1}>
        <Text color="error">Error: {output.error}</Text>
      </MessageResponse>
    )
  }
  if (output.action === "list_stores") {
    const stores = Array.isArray(output.stores) ? output.stores.filter((item): item is string => typeof item === "string") : []
    return (
      <MessageResponse height={Math.max(1, Math.min(stores.length, 10))}>
        <Text dimColor={stores.length === 0}>{stores.length ? `Stores: ${stores.join(", ")}` : "(No stores)"}</Text>
      </MessageResponse>
    )
  }
  if (output.action === "list_entries") {
    const entries = Array.isArray(output.entries) ? output.entries.filter((item): item is string => typeof item === "string") : []
    return (
      <MessageResponse height={Math.max(1, Math.min(entries.length, 10))}>
        <Text dimColor={entries.length === 0}>
          {entries.length ? `${stringValue(output.store) ?? "?"}: ${entries.join(", ")}` : `(No entries in ${stringValue(output.store) ?? "?"})`}
        </Text>
      </MessageResponse>
    )
  }
  return (
    <OutputLine
      content={JSON.stringify(output, null, 2)}
      contentExpanded={contentExpanded}
      suppressExpandHint={suppressExpandHint}
    />
  )
}

function OutputLine({
  content,
  contentExpanded,
  suppressExpandHint,
  error = false,
}: {
  content: string
  contentExpanded: boolean
  suppressExpandHint: boolean
  error?: boolean
}) {
  const { columns } = useTerminalSize()
  const formatted = useMemo(() => tryJsonFormatContent(content), [content])
  return (
    <MessageResponse>
      <Text color={error ? "error" : undefined}>
        <Ansi>
          {contentExpanded ? formatted : renderTruncatedContent(formatted, columns, suppressExpandHint)}
        </Ansi>
      </Text>
    </MessageResponse>
  )
}

function FileEditResult({
  state,
  contentExpanded,
}: {
  state: Extract<ToolState, { status: "completed" }>
  contentExpanded: boolean
}) {
  const { columns } = useTerminalSize()
  const changes = fileChanges(state)
  if (!changes.length) {
    return (
      <MessageResponse height={1}>
        <Text>(No changes)</Text>
      </MessageResponse>
    )
  }
  return (
    <Box flexDirection="column">
      {changes.map((change) => {
        const hunks = changeHunks(change)
        const additions = hunks.reduce(
          (total, hunk) => total + hunk.lines.filter((line) => line.startsWith("+")).length,
          0,
        )
        const removals = hunks.reduce(
          (total, hunk) => total + hunk.lines.filter((line) => line.startsWith("-")).length,
          0,
        )
        return (
          <MessageResponse key={change.filePath}>
            <Box flexDirection="column">
              {changes.length > 1 ? (
                <Text dimColor>{contentExpanded ? change.filePath : displayPath(change.filePath)}</Text>
              ) : null}
              <Text>
                {additions > 0 ? (
                  <>
                    Added <Text bold>{additions}</Text> {additions === 1 ? "line" : "lines"}
                  </>
                ) : null}
                {additions > 0 && removals > 0 ? ", " : null}
                {removals > 0 ? (
                  <>
                    {additions === 0 ? "R" : "r"}emoved <Text bold>{removals}</Text>{" "}
                    {removals === 1 ? "line" : "lines"}
                  </>
                ) : null}
              </Text>
              {hunks.map((hunk, index) => (
                <React.Fragment key={`${hunk.newStart}-${index}`}>
                  {index > 0 ? <Text dimColor>...</Text> : null}
                  <StructuredDiff
                    patch={hunk}
                    dim={false}
                    width={Math.max(1, columns - 12)}
                    filePath={change.filePath}
                    firstLine={change.before?.split("\n")[0] ?? null}
                    fileContent={change.before}
                  />
                </React.Fragment>
              ))}
            </Box>
          </MessageResponse>
        )
      })}
    </Box>
  )
}

function FileWriteResult({
  input,
  contentExpanded,
  suppressExpandHint,
}: {
  input: ToolInput
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const { columns } = useTerminalSize()
  const path = inputPath(input, contentExpanded) ?? ""
  const content = stringValue(input.content) ?? ""
  const lines = content.split("\n")
  const count = content.endsWith("\n") ? lines.length - 1 : lines.length
  const visible = contentExpanded ? content || "(No content)" : lines.slice(0, maxWriteLines).join("\n") || "(No content)"
  const hidden = count - maxWriteLines
  return (
    <MessageResponse>
      <Box flexDirection="column">
        <Text>
          Wrote <Text bold>{count}</Text> lines to <Text bold>{path}</Text>
        </Text>
        <HighlightedCode code={visible} filePath={path} width={Math.max(1, columns - 12)} />
        {!contentExpanded && hidden > 0 ? (
          <Text dimColor>
            … +{hidden} {hidden === 1 ? "line" : "lines"}
            {suppressExpandHint ? "" : " (ctrl+o to expand)"}
          </Text>
        ) : null}
      </Box>
    </MessageResponse>
  )
}

function HighlightedCode({ code, filePath, width }: { code: string; filePath: string; width: number }) {
  const [theme] = useTheme()
  const lines = useMemo(
    () => new ColorFile(code, filePath).render(theme, width, false) ?? [],
    [code, filePath, theme, width],
  )
  return <RawAnsi lines={lines} width={width} />
}

function ReadResult({ state }: { state: Extract<ToolState, { status: "completed" }> }) {
  const metadata = state.metadata
  if (metadata.encoding === "base64") {
    return (
      <MessageResponse height={1}>
        <Text>Read image</Text>
      </MessageResponse>
    )
  }
  if (Array.isArray(metadata.entries)) {
    return (
      <MessageResponse height={1}>
        <Text>
          Read <Text bold>{metadata.entries.length}</Text> {metadata.entries.length === 1 ? "entry" : "entries"}
        </Text>
      </MessageResponse>
    )
  }
  const content = stringValue(metadata.content)
  if (content !== undefined) {
    const lines = content ? content.split("\n").length : 0
    return (
      <MessageResponse height={1}>
        <Text>
          Read <Text bold>{lines}</Text> {lines === 1 ? "line" : "lines"}
        </Text>
      </MessageResponse>
    )
  }
  return null
}

function SearchResult({
  state,
  tool,
  contentExpanded,
  suppressExpandHint,
}: {
  state: Extract<ToolState, { status: "completed" }>
  tool: "glob" | "grep"
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const output = parseJson(state.output)
  if (!Array.isArray(output)) {
    return (
      <OutputLine
        content={state.output}
        contentExpanded={contentExpanded}
        suppressExpandHint={suppressExpandHint}
      />
    )
  }
  const count = output.length
  const files = tool === "grep"
    ? new Set(output.flatMap((value) => {
        if (!isRecord(value) || !isRecord(value.entry)) return []
        const path = stringValue(value.entry.path)
        return path ? [path] : []
      })).size
    : undefined
  return (
    <MessageResponse height={1}>
      <Text>
        Found <Text bold>{count}</Text>{" "}
        {tool === "glob" ? (count === 1 ? "file" : "files") : count === 1 ? "match" : "matches"}
        {files !== undefined ? (
          <>
            {" "}across <Text bold>{files}</Text> {files === 1 ? "file" : "files"}
          </>
        ) : null}
      </Text>
    </MessageResponse>
  )
}

function fileChanges(state: ToolState) {
  if (state.status === "pending") return []
  const metadata = state.metadata ?? {}
  const values = Array.isArray(metadata.files)
    ? metadata.files
    : isRecord(metadata.filediff)
      ? [metadata.filediff]
      : []
  return values.flatMap((value): FileChange[] => {
    if (!isRecord(value)) return []
    const filePath =
      stringValue(value.file) ??
      stringValue(value.filePath) ??
      stringValue(value.relativePath) ??
      stringValue(value.path)
    if (!filePath) return []
    return [{
      filePath,
      additions: numberValue(value.additions),
      deletions: numberValue(value.deletions),
      patch: stringValue(value.patch) ?? (values.length === 1 ? stringValue(metadata.diff) : undefined),
      before: stringValue(value.before),
      after: stringValue(value.after),
    }]
  })
}

function changeHunks(change: FileChange): StructuredPatchHunk[] {
  if (change.patch) {
    const hunks = parsePatch(change.patch).flatMap((file) => file.hunks)
    if (hunks.length) return hunks
  }
  if (change.before !== undefined && change.after !== undefined) {
    return structuredPatch(change.filePath, change.filePath, change.before, change.after, undefined, undefined, {
      context: 3,
    }).hunks
  }
  return []
}

function readSummary(input: ToolInput, verbose: boolean) {
  const path = inputPath(input, verbose)
  if (!path) return undefined
  if (!verbose) return path
  const offset = numberValue(input.offset)
  const limit = numberValue(input.limit)
  if (!offset && !limit) return path
  const start = offset ?? 1
  return `${path} · ${limit ? `lines ${start}-${start + limit - 1}` : `from line ${start}`}`
}

function searchSummary(input: ToolInput, verbose: boolean) {
  const pattern = stringValue(input.pattern)
  if (!pattern) return undefined
  const path = inputPath(input, verbose)
  return path ? `pattern: "${pattern}", path: "${path}"` : `pattern: "${pattern}"`
}

function lspSummary(input: ToolInput, verbose: boolean) {
  const operation = stringValue(input.operation)
  if (!operation) return undefined
  const path = stringValue(input.filePath)
  if (!path) return `operation: "${operation}"`
  const shown = verbose ? path : displayPath(path)
  const line = numberValue(input.line)
  const character = numberValue(input.character)
  return line !== undefined && character !== undefined
    ? `operation: "${operation}", file: "${shown}", position: ${line}:${character}`
    : `operation: "${operation}", file: "${shown}"`
}

function codeSummary(value: unknown, verbose: boolean) {
  const code = stringValue(value)
  if (!code) return undefined
  if (verbose) return code
  const line = code.split(/\r?\n/, 1)[0] ?? code
  return line.length > 80 ? `${line.slice(0, 80).trimEnd()}…` : line
}

function coordinatorSummary(input: ToolInput) {
  const action = stringValue(input.action)
  const task = stringValue(input.task_id)
  const execution = stringValue(input.execution_id)
  return [action, task, execution].filter((value): value is string => Boolean(value)).join(" · ") || undefined
}

function mcpInputSummary(input: ToolInput, verbose: boolean) {
  const entries = Object.entries(input)
  if (entries.length === 0) return undefined
  return entries.map(([key, value]) => {
    const rendered = JSON.stringify(value) ?? String(value)
    return `${key}: ${!verbose && rendered.length > 80 ? `${rendered.slice(0, 80).trimEnd()}…` : rendered}`
  }).join(", ")
}

function flattenMcpJson(content: string): [string, string][] | undefined {
  const entries = mcpJsonEntries(content, maxMcpFlatJsonChars, maxMcpFlatJsonKeys)
  if (!entries) return
  const result: [string, string][] = []
  for (const [key, value] of entries) {
    if (typeof value === "string") {
      result.push([key, value])
      continue
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      result.push([key, String(value)])
      continue
    }
    if (typeof value !== "object") return
    const compact = JSON.stringify(value)
    if (compact.length > 120) return
    result.push([key, compact])
  }
  return result
}

function unwrapMcpTextPayload(content: string): { body: string; extras: [string, string][] } | undefined {
  const entries = mcpJsonEntries(content, maxMcpJsonChars, 4)
  if (!entries) return
  const dominant = entries.flatMap(([key, value]) => {
    if (typeof value !== "string") return []
    const text = value.trimEnd()
    return text.length > mcpUnwrapMinStringLength || (text.includes("\n") && text.length > 50)
      ? [[key, text] as const]
      : []
  })
  if (dominant.length !== 1) return
  const extras = entries.flatMap(([key, value]): [string, string][] => {
    if (key === dominant[0]![0]) return []
    if (typeof value === "string") {
      const text = value.trimEnd()
      return text.length <= 150 ? [[key, text.replace(/\s+/g, " ")]] : []
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") return [[key, String(value)]]
    return []
  })
  if (extras.length !== entries.length - 1) return
  return { body: dominant[0]![1], extras }
}

function mcpJsonEntries(content: string, maxChars: number, maxKeys: number) {
  const trimmed = content.trim()
  if (!trimmed || trimmed.length > maxChars || !trimmed.startsWith("{")) return
  const value = parseJson(trimmed)
  if (!isRecord(value)) return
  const entries = Object.entries(value)
  return entries.length > 0 && entries.length <= maxKeys ? entries : undefined
}

function taskOutput(value: string) {
  const task = value.trim().match(/^<task id="([^"]+)" state="([^"]+)">\r?\n([\s\S]*)\r?\n<\/task>$/)
  if (!task) return
  const summary = task[3]!.match(/^<summary>([\s\S]*?)<\/summary>\r?\n/)
  const content = summary ? task[3]!.slice(summary[0].length) : task[3]!
  const result = content.match(/^<(task_result|task_error)>\r?\n?([\s\S]*?)\r?\n?<\/\1>$/)
  if (!result) return
  return { state: task[2]!, body: result[2]!.trim() }
}

function questionRejected(state: ToolState) {
  return state.status === "error" && /reject|declin|cancel/i.test(state.error)
}

function toolCalls(metadata: Record<string, unknown> | undefined) {
  if (!Array.isArray(metadata?.toolCalls)) return []
  return metadata.toolCalls.filter(
    (item): item is { tool: string; status: string } =>
      isRecord(item) && typeof item.tool === "string" && typeof item.status === "string",
  )
}

function formatFileSize(bytes: number) {
  if (bytes < 1_000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(bytes < 10_000 ? 1 : 0)} KB`
  return `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`
}

function formatDuration(milliseconds: number) {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "0ms"
  if (milliseconds < 1_000) return `${Math.max(0, Math.round(milliseconds))}ms`
  if (milliseconds < 60_000) return `${Math.round(milliseconds / 1_000)}s`
  const minutes = Math.floor(milliseconds / 60_000)
  const seconds = Math.round((milliseconds % 60_000) / 1_000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function inputPath(input: ToolInput, verbose = false) {
  const value = stringValue(input.file_path) ?? stringValue(input.filePath) ?? stringValue(input.path)
  return value ? (verbose ? value : displayPath(value)) : undefined
}

function displayPath(value: string) {
  const absolute = isAbsolute(value) ? value : resolve(process.cwd(), value)
  const fromCwd = relative(process.cwd(), absolute)
  if (fromCwd && !fromCwd.startsWith("..")) return fromCwd
  const home = homedir()
  if (absolute.startsWith(home + sep)) return "~" + absolute.slice(home.length)
  return value
}

function bashCommand(value: unknown, verbose: boolean) {
  const command = stringValue(value)
  if (!command) return undefined
  if (verbose) return command
  const lines = command.split("\n")
  if (lines.length <= maxCommandDisplayLines && command.length <= maxCommandDisplayChars) return command
  return `${lines.slice(0, maxCommandDisplayLines).join("\n").slice(0, maxCommandDisplayChars).trim()}…`
}

function tryJsonFormatContent(content: string) {
  if (content.length > 10_000) return content
  return content.split("\n").map((line) => {
    const value = parseJson(line)
    if (value === undefined) return line
    const formatted = JSON.stringify(value, null, 2)
    if (!formatted) return line
    const original = line.replace(/\\\//g, "/").replace(/\s+/g, "")
    return formatted.replace(/\s+/g, "") === original ? formatted : line
  }).join("\n")
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function normalizeTool(tool: string) {
  return tool.toLowerCase().replaceAll("_", "").replaceAll("-", "")
}

function isMcpTool(tool: string) {
  return tool.includes("_") || tool.includes(":")
}

function isBash(tool: string) {
  const value = normalizeTool(tool)
  return value === "bash" || value === "shell"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" ? value : undefined
}
