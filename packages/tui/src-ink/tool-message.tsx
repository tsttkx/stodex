import { Ansi, Box, NoSelect, RawAnsi, Text, stringWidth, useTerminalSize, useTheme } from "@anthropic/ink"
import type { StructuredPatchHunk } from "diff"
import { parsePatch, structuredPatch } from "diff"
import { homedir } from "node:os"
import { isAbsolute, relative, resolve, sep } from "node:path"
import React, { useMemo } from "react"
import { ColorFile } from "../src-ccb/_packages/color-diff-napi/src/index"
import { renderTruncatedContent } from "./ccb/terminal"
import { MessageResponse } from "./message-response"
import type { MessageBundle } from "./state"
import { StructuredDiff } from "./structured-diff"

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

export function ToolMessage({
  part,
  contentExpanded,
  suppressExpandHint,
}: {
  part: ToolPart
  contentExpanded: boolean
  suppressExpandHint: boolean
}) {
  const state = part.state
  const presentation = toolPresentation(part, contentExpanded)
  return (
    <Box flexDirection="column" marginTop={1} width="100%">
      <Box flexDirection="row" flexWrap="nowrap" minWidth={stringWidth(presentation.name) + 2}>
        <NoSelect fromLeftEdge minWidth={2}>
          <Text
            color={state.status === "error" ? "error" : state.status === "completed" ? "success" : undefined}
            dimColor={state.status === "pending" || state.status === "running"}
          >
            ●
          </Text>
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
      {state.status === "running" ? <ToolProgress tool={part.tool} /> : null}
      {state.status === "error" ? (
        <OutputLine
          content={state.error}
          contentExpanded={contentExpanded}
          suppressExpandHint={suppressExpandHint}
          error
        />
      ) : null}
      {state.status === "completed" ? (
        <ToolResult
          part={part}
          contentExpanded={contentExpanded}
          suppressExpandHint={suppressExpandHint}
        />
      ) : null}
    </Box>
  )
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
  if (tool === "webfetch") return { name: "WebFetch", summary: stringValue(input.url) }
  if (tool === "websearch") return { name: "WebSearch", summary: stringValue(input.query) ? `"${input.query}"` : undefined }
  if (tool === "task") {
    return {
      name: stringValue(input.subagent_type) ?? stringValue(input.subagentType) ?? "Agent",
      summary: stringValue(input.description),
    }
  }
  if (tool === "skill") return { name: "Skill", summary: stringValue(input.name) }
  if (tool === "question") return { name: "AskUserQuestion", summary: undefined }
  if (tool === "localmemoryrecall") {
    const action = stringValue(input.action) ?? "list_stores"
    const store = stringValue(input.store) ? ` ${input.store}` : ""
    const key = stringValue(input.key) ? `/${input.key}` : ""
    const full = action === "fetch" && input.preview_only === false ? " (full)" : ""
    return { name: "LocalMemoryRecall", summary: `${action}${store}${key}${full}` }
  }
  const title = "title" in part.state && part.state.title ? part.state.title : part.tool
  return { name: title, summary: undefined }
}

function ToolProgress({ tool }: { tool: string }) {
  if (isBash(tool)) {
    return (
      <MessageResponse height={1}>
        <Text dimColor>Running…</Text>
      </MessageResponse>
    )
  }
  if (normalizeTool(tool) === "webfetch") {
    return (
      <MessageResponse height={1}>
        <Text dimColor>Fetching…</Text>
      </MessageResponse>
    )
  }
  return null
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
  if (tool === "localmemoryrecall") {
    return (
      <LocalMemoryRecallResult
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

function numberValue(value: unknown) {
  return typeof value === "number" ? value : undefined
}
