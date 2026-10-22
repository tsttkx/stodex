import { Box, NoSelect, Text, useTerminalSize } from "@anthropic/ink"
import type { PermissionRequest } from "@stodex-ai/sdk/v2"
import { parsePatch } from "diff"
import { basename, relative } from "node:path"
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Select } from "./claude/CustomSelect/select"
import type { OptionWithDescription } from "./claude/CustomSelect/select"
import { Markdown } from "./markdown"
import { useNotifyAfterTimeout } from "./permission-notification"
import type { PermissionMode } from "./permission-mode"
import { useAppActions, useAppState } from "./state"
import { StructuredDiff } from "./structured-diff"

export { QuestionDialog } from "./question/QuestionDialog"

type Reply = "once" | "always" | "reject"
type ToolInput = Record<string, unknown>

export function PermissionDialog({
  request,
  notifications,
  setStickyFooter,
}: {
  request: PermissionRequest
  notifications: boolean
  setStickyFooter?: (node: React.ReactNode | null) => void
}) {
  const actions = useAppActions()
  const session = useAppState((state) => state.sessions.find((item) => item.id === request.sessionID))
  const part = useAppState((state) => {
    if (!request.tool) return
    return state.messages[request.sessionID]
      ?.find((message) => message.info.id === request.tool?.messageID)
      ?.parts.find((item) => item.type === "tool" && item.callID === request.tool?.callID)
  })
  const input = part?.type === "tool" ? part.state.input : {}
  const tool = part?.type === "tool" ? normalizeTool(part.tool) : normalizeTool(request.permission)
  const worker = session?.parentID ? session.title : undefined
  const notification = permissionNotification(request, tool)
  useNotifyAfterTimeout(notification, notifications)

  const onReply = (reply: Reply, message?: string, permissionMode?: PermissionMode) =>
    void actions.replyPermission(request, reply, message, permissionMode)
  const common = { request, input, worker, onReply, setStickyFooter }

  if (request.permission === "workflow.start" && request.metadata.dynamicWorkflow === true) {
    return <WorkflowPermission {...common} />
  }
  if (request.permission === "plan_exit" || request.permission === "plan.exit" || tool === "planexit") {
    return <ExitPlanPermission {...common} />
  }
  if (request.permission === "bash" && (tool === "monitor" || request.metadata.monitor === true)) {
    return <MonitorPermission {...common} />
  }
  if (tool === "bash" || tool === "shell" || request.permission === "bash") {
    return <ShellPermission {...common} />
  }
  if (request.permission === "edit" && (tool === "edit" || tool === "write" || tool === "applypatch")) {
    return <FilePermission {...common} tool={tool} />
  }
  if (request.permission === "external_directory") {
    return <FilesystemPermission {...common} tool={tool} />
  }
  if (tool === "webfetch" || request.permission === "webfetch") {
    return <WebFetchPermission {...common} />
  }
  if (tool === "skill" || request.permission === "skill") {
    return <SkillPermission {...common} />
  }
  return <FallbackPermission {...common} tool={tool} toolName={part?.type === "tool" ? part.tool : request.permission} />
}

type PermissionProps = {
  request: PermissionRequest
  input: ToolInput
  worker?: string
  onReply: (reply: Reply, message?: string, permissionMode?: PermissionMode) => void
  setStickyFooter?: (node: React.ReactNode | null) => void
}

function PermissionFrame({
  title,
  subtitle,
  worker,
  children,
  innerPaddingX = 1,
  color = "permission",
}: {
  title: string
  subtitle?: React.ReactNode
  worker?: string
  children: React.ReactNode
  innerPaddingX?: number
  color?: "permission" | "planMode"
}) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={color}
      borderLeft={false}
      borderRight={false}
      borderBottom={false}
      marginTop={1}
    >
      <Box paddingX={1} flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text bold color={color}>{title}</Text>
          {worker ? <Text dimColor>· @{worker}</Text> : null}
        </Box>
        {typeof subtitle === "string" ? <Text dimColor wrap="truncate-start">{subtitle}</Text> : subtitle}
      </Box>
      <Box flexDirection="column" paddingX={innerPaddingX}>{children}</Box>
    </Box>
  )
}

function PermissionOptions({
  request,
  alwaysLabel,
  onReply,
  question = "Do you want to proceed?",
  monitor = false,
}: {
  request: PermissionRequest
  alwaysLabel?: React.ReactNode
  onReply: PermissionProps["onReply"]
  question?: React.ReactNode
  monitor?: boolean
}) {
  const [acceptFeedback, setAcceptFeedback] = useState("")
  const [rejectFeedback, setRejectFeedback] = useState("")
  const [acceptInput, setAcceptInput] = useState(false)
  const [rejectInput, setRejectInput] = useState(false)
  const [focused, setFocused] = useState<Reply>("once")
  const options = useMemo(() => {
    const result: OptionWithDescription<Reply>[] = [
      acceptInput
        ? {
            type: "input",
            label: "Yes",
            value: "once",
            placeholder: "and tell Stodex what to do next",
            onChange: setAcceptFeedback,
            allowEmptySubmitToCancel: true,
          }
        : { label: "Yes", value: "once" },
    ]
    if (request.always.length > 0 && alwaysLabel) result.push({ label: alwaysLabel, value: "always" })
    result.push(
      rejectInput
        ? {
            type: "input",
            label: "No",
            value: "reject",
            placeholder: "and tell Stodex what to do differently",
            onChange: setRejectFeedback,
            allowEmptySubmitToCancel: true,
          }
        : { label: "No", value: "reject" },
    )
    return result
  }, [acceptInput, alwaysLabel, rejectInput, request.always.length])

  return (
    <Box flexDirection="column">
      {typeof question === "string" ? <Text>{question}</Text> : question}
      <Select
        options={options}
        inlineDescriptions
        onChange={(reply) => onReply(
          reply,
          reply === "once" ? acceptFeedback.trim() || undefined : reply === "reject" ? rejectFeedback.trim() || undefined : undefined,
        )}
        onCancel={() => onReply("reject")}
        onFocus={(value) => {
          setFocused(value)
          if (value !== "once" && !acceptFeedback.trim()) setAcceptInput(false)
          if (value !== "reject" && !rejectFeedback.trim()) setRejectInput(false)
        }}
        onInputModeToggle={(value) => {
          if (value === "once") setAcceptInput((current) => !current)
          if (value === "reject") setRejectInput((current) => !current)
        }}
      />
      <Box marginTop={1}>
        <Text dimColor>
          {monitor ? "Esc to cancel" : "Esc to reject"}{((focused === "once" && !acceptInput) || (focused === "reject" && !rejectInput)) ? monitor ? " · Tab to amend" : " · Tab to add feedback" : ""}
        </Text>
      </Box>
    </Box>
  )
}

function ExitPlanPermission(props: PermissionProps) {
  const feedback = useRef("")
  const onReply = useRef(props.onReply)
  onReply.current = props.onReply
  const plan = stringValue(props.request.metadata.plan) ?? ""
  const options = useMemo<OptionWithDescription<"auto" | "default" | "reject">[]>(
    () => [
      { label: "Yes, and use auto mode", value: "auto" },
      { label: "Yes, manually approve edits", value: "default" },
      {
        type: "input",
        label: "No, keep planning",
        value: "reject",
        placeholder: "Tell Stodex what to change",
        description: "shift+tab to approve with this feedback",
        onChange: (value) => {
          feedback.current = value
        },
      },
    ],
    [],
  )
  const handleResponse = useCallback((value: "auto" | "default" | "reject") => {
    if (value === "reject") {
      onReply.current("reject", feedback.current.trim() || undefined)
      return
    }
    onReply.current("once", undefined, value)
  }, [])
  const useStickyFooter = plan.length > 0 && props.setStickyFooter !== undefined
  useLayoutEffect(() => {
    if (!useStickyFooter) return
    props.setStickyFooter?.(
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="planMode"
        borderLeft={false}
        borderRight={false}
        borderBottom={false}
        paddingX={1}
      >
        <Text dimColor>Would you like to proceed?</Text>
        <Box marginTop={1}>
          <Select
            options={options}
            onChange={handleResponse}
            onCancel={() => onReply.current("reject")}
          />
        </Box>
      </Box>,
    )
    return () => props.setStickyFooter?.(null)
  }, [handleResponse, options, props.setStickyFooter, useStickyFooter])
  return (
    <PermissionFrame title="Ready to code?" worker={props.worker} innerPaddingX={0} color="planMode">
      <Box flexDirection="column" marginTop={1}>
        <Box paddingX={1} flexDirection="column">
          <Text>Here is Stodex&apos;s plan:</Text>
        </Box>
        <Box
          borderColor="subtle"
          borderStyle="dashed"
          flexDirection="column"
          borderLeft={false}
          borderRight={false}
          paddingX={1}
          marginBottom={1}
          overflow="hidden"
        >
          <Markdown>{plan}</Markdown>
        </Box>
        {!useStickyFooter ? (
          <Box flexDirection="column" paddingX={1}>
            <Text dimColor>Stodex has written up a plan and is ready to execute. Would you like to proceed?</Text>
            <Box marginTop={1}>
              <Select
                options={options}
                onChange={handleResponse}
                onCancel={() => onReply.current("reject")}
              />
            </Box>
          </Box>
        ) : null}
      </Box>
    </PermissionFrame>
  )
}

function WorkflowPermission(props: PermissionProps) {
  const description = stringValue(props.request.metadata.description) ?? "Dynamic Workflow"
  return (
    <PermissionFrame title="Run workflow?" worker={props.worker}>
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold color="permission">{description}</Text>
          <Text dimColor>Dynamic workflow · model-generated</Text>
        </Box>
        <Box flexDirection="column">
          <Text>This workflow will run sub-agents in the background.</Text>
          <Text>Sub-agents may edit files automatically.</Text>
          <Text>Shell, Web and MCP tools outside the allowlist may still require approval.</Text>
        </Box>
        <PermissionOptions
          request={props.request}
          onReply={props.onReply}
          alwaysLabel="Yes, and don't ask again this session"
        />
      </Box>
    </PermissionFrame>
  )
}

function ShellPermission(props: PermissionProps) {
  const command = stringValue(props.request.metadata.command) ?? stringValue(props.input.command) ?? props.request.patterns.join(" && ")
  const title = process.platform === "win32" ? "PowerShell command" : "Bash command"
  return (
    <PermissionFrame title={title} worker={props.worker}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text dimColor>{command || "(No command provided)"}</Text>
      </Box>
      <PermissionOptions
        request={props.request}
        onReply={props.onReply}
        alwaysLabel={shellAlwaysLabel(props.request)}
      />
    </PermissionFrame>
  )
}

/** Layout verified against the user's official npm Monitor permission screenshot. */
export function MonitorPermission(props: PermissionProps) {
  const command = stringValue(props.request.metadata.command) ?? stringValue(props.input.command) ?? ""
  const description = stringValue(props.request.metadata.description) ?? stringValue(props.input.description)
  const reason = stringValue(props.request.metadata.reason)
  return (
    <PermissionFrame title="Monitor" worker={props.worker}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box borderStyle="single" borderColor="subtle" borderTop={false} borderRight={false} borderBottom={false} paddingLeft={1}>
          <Text>{command}</Text>
        </Box>
        {description ? <Text dimColor>{description}</Text> : null}
      </Box>
      {reason ? <Box marginBottom={1}><Text>{reason}</Text></Box> : null}
      <PermissionOptions request={props.request} onReply={props.onReply} monitor
        alwaysLabel={props.request.metadata.securityCheck === true ? undefined : shellAlwaysLabel(props.request)} />
    </PermissionFrame>
  )
}

function FilePermission(props: PermissionProps & { tool: string }) {
  const filepath = stringValue(props.request.metadata.filepath) ?? inputPath(props.input) ?? ""
  const diff = stringValue(props.request.metadata.diff)
  const creating = props.tool === "edit" && (props.input.oldString === "" || props.input.old_string === "")
  const title = creating ? "Create file" : props.tool === "write" ? "Write file" : "Edit file"
  const verb = creating ? "create" : props.tool === "write" ? "write" : "make this edit to"
  return (
    <PermissionFrame title={title} subtitle={displayPath(filepath)} worker={props.worker} innerPaddingX={0}>
      {diff ? <PermissionDiff diff={diff} filepath={filepath} /> : null}
      <Box flexDirection="column" paddingX={1}>
        <PermissionOptions
          request={props.request}
          onReply={props.onReply}
          alwaysLabel="Yes, allow all edits during this session"
          question={<Text>Do you want to {verb} <Text bold>{basename(filepath) || filepath}</Text>?</Text>}
        />
      </Box>
    </PermissionFrame>
  )
}

function PermissionDiff({ diff, filepath }: { diff: string; filepath: string }) {
  const { columns } = useTerminalSize()
  const files = useMemo(() => {
    try {
      return parsePatch(diff)
    } catch {
      return []
    }
  }, [diff])
  if (files.length === 0) {
    return (
      <Box borderStyle="dashed" borderColor="subtle" borderLeft={false} borderRight={false} paddingX={1}>
        <Text>{diff}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="column" borderStyle="dashed" borderColor="subtle" borderLeft={false} borderRight={false} paddingX={1}>
      {files.flatMap((file, fileIndex) => file.hunks.map((hunk, hunkIndex) => (
        <React.Fragment key={`${fileIndex}:${hunkIndex}:${hunk.newStart}`}>
          {fileIndex + hunkIndex > 0 ? <NoSelect fromLeftEdge><Text dimColor>...</Text></NoSelect> : null}
          <StructuredDiff
            patch={hunk}
            dim={false}
            filePath={filepath || file.newFileName || file.oldFileName}
            firstLine={null}
            width={Math.max(1, columns - 2)}
          />
        </React.Fragment>
      )))}
    </Box>
  )
}

function FilesystemPermission(props: PermissionProps & { tool: string }) {
  const filepath = stringValue(props.request.metadata.filepath) ?? inputPath(props.input)
  const parent = stringValue(props.request.metadata.parentDir)
  const command = stringValue(props.request.metadata.command)
  const title = command ? (process.platform === "win32" ? "PowerShell command" : "Bash command") : "Access directory"
  return (
    <PermissionFrame title={title} subtitle={filepath ? displayPath(filepath) : parent ? displayPath(parent) : undefined} worker={props.worker}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        {command ? <Text dimColor>{command}</Text> : null}
        <Text>{parent ? `Access files in ${parent}` : filepath ? `Access ${filepath}` : props.request.patterns.join("\n")}</Text>
      </Box>
      <PermissionOptions
        request={props.request}
        onReply={props.onReply}
        alwaysLabel={parent ? <Text>Yes, allow access to <Text bold>{basename(parent) || parent}/</Text> during this session</Text> : "Yes, during this session"}
      />
    </PermissionFrame>
  )
}

function WebFetchPermission(props: PermissionProps) {
  const url = stringValue(props.request.metadata.url) ?? stringValue(props.input.url) ?? props.request.patterns[0] ?? ""
  const always = props.request.always.includes("*")
    ? "Yes, and don't ask again for WebFetch requests"
    : <Text>Yes, and don't ask again for <Text bold>{props.request.always.join(", ")}</Text></Text>
  return (
    <PermissionFrame title="Fetch" worker={props.worker}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>{url}</Text>
      </Box>
      <PermissionOptions
        request={props.request}
        onReply={props.onReply}
        alwaysLabel={always}
        question="Do you want to allow Stodex to fetch this content?"
      />
    </PermissionFrame>
  )
}

function SkillPermission(props: PermissionProps) {
  const skill = stringValue(props.input.name) ?? props.request.patterns[0] ?? ""
  return (
    <PermissionFrame title={`Use skill "${skill}"?`} worker={props.worker}>
      <Text>Stodex may use instructions, code, or files from this Skill.</Text>
      <Box flexDirection="column" paddingX={2} paddingY={1} />
      <PermissionOptions
        request={props.request}
        onReply={props.onReply}
        alwaysLabel={<Text>Yes, and don't ask again for <Text bold>{skill}</Text></Text>}
      />
    </PermissionFrame>
  )
}

function FallbackPermission(props: PermissionProps & { tool: string; toolName: string }) {
  const input = Object.entries(props.input).map(([key, value]) => `${key}: ${JSON.stringify(value) ?? String(value)}`).join(", ")
  return (
    <PermissionFrame title="Tool use" worker={props.worker}>
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text>{props.toolName}({input || props.request.patterns.join(", ")})</Text>
      </Box>
      <PermissionOptions
        request={props.request}
        onReply={props.onReply}
        alwaysLabel={`Yes, and don't ask again for ${props.toolName} during this session`}
      />
    </PermissionFrame>
  )
}

function permissionNotification(request: PermissionRequest, tool: string) {
  if (request.permission === "workflow.start") return "Stodex needs your approval for the workflow"
  if (tool === "bash" || tool === "shell") return `Stodex needs your permission to use ${process.platform === "win32" ? "PowerShell" : "Bash"}`
  if (request.permission === "edit") return "Stodex needs your permission to edit a file"
  if (request.permission === "external_directory") return "Stodex needs your permission to access files"
  if (request.permission === "webfetch") return "Stodex needs your permission to fetch web content"
  if (request.permission === "skill") return "Stodex needs your permission to use a Skill"
  return `Stodex needs your permission to use ${tool || request.permission}`
}

function shellAlwaysLabel(request: PermissionRequest) {
  const rules = request.always.filter((pattern) => pattern !== "*")
  if (rules.length === 0) return "Yes, and don't ask again for shell commands"
  if (rules.some((rule) => /[\r\n]/.test(rule)) || rules.join(", ").length > 100)
    return "Yes, and don't ask again for this exact command"
  return <Text>Yes, and don't ask again for <Text bold>{rules.join(", ")}</Text></Text>
}

function inputPath(input: ToolInput) {
  return stringValue(input.filePath) ?? stringValue(input.file_path) ?? stringValue(input.path)
}

function displayPath(value: string) {
  if (!value) return value
  const shown = relative(process.cwd(), value)
  return shown && !shown.startsWith("..") ? shown : value
}

function normalizeTool(value: string) {
  return value.toLowerCase().replaceAll("_", "").replaceAll("-", "")
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : undefined
}
