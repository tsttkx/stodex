import {
  AlternateScreen,
  Box,
  Byline,
  KeyboardShortcutHint,
  ScrollBox,
  Spacer,
  Text,
  useInput,
  useSelection,
} from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { BusySpinner } from "./busy-spinner"
import { PermissionDialog, QuestionDialog } from "./dialogs"
import { isFullscreenEnvEnabled, isMouseTrackingEnabled } from "./fullscreen"
import { FullscreenLayout } from "./fullscreen-layout"
import { Picker } from "./picker"
import type { PickerItem } from "./picker"
import { permissionModes } from "./permission-mode"
import { PromptInput } from "./prompt"
import { SelectList } from "./select-list"
import { selectAgent, selectModel, selectSession, useAppActions, useAppState } from "./state"
import type { AppState } from "./state"
import { Transcript } from "./transcript"
import type { StodexCommand } from "./ccb-bridge"
import { useCopyOnSelect, useSelectionBgColor } from "./selection"
import type { TuiInput } from "./types"
import { WorkflowsPanel } from "./workflow/WorkflowsPanel"
import type { WorkflowPanelPage } from "./workflow/WorkflowsPanel"
import { AgentsPanel } from "./agents/AgentsPanel"

type Overlay = "models" | "agents" | "sessions" | "workflow" | "effort" | "help"

export function TuiApp({ input, onExit }: { input: TuiInput; onExit: () => void }) {
  const selection = useSelection()
  useCopyOnSelect(selection, true)
  useSelectionBgColor(selection)
  const actions = useAppActions()
  const loading = useAppState((state) => state.loading)
  const startupError = useAppState((state) => state.startupError)
  const error = useAppState((state) => state.error)
  const promptAppend = useAppState((state) => state.promptAppend)
  const commands = useAppState((state) => state.commands)
  const session = useAppState(selectSession)
  const busy = useAppState((state) => {
    const status = state.sessionID ? state.status[state.sessionID] : undefined
    return status?.type === "busy" || status?.type === "retry"
  })
  // ccb 的状态行按阶段换动画节奏与措辞：等首包 / 正在输出 / 工具执行中
  const spinnerMode = useAppState((state): "requesting" | "responding" | "tool-use" => {
    const messages = state.sessionID ? state.messages[state.sessionID] : undefined
    const last = messages?.findLast((message) => message.info.role === "assistant")
    if (!last) return "requesting"
    if (last.parts.some((part) => part.type === "tool" && part.state.status === "running")) return "tool-use"
    return last.parts.some((part) => (part.type === "text" || part.type === "reasoning") && part.text)
      ? "responding"
      : "requesting"
  })
  const permission = useAppState((state) =>
    state.permissions.find((request) => isRelatedSession(state, request.sessionID)),
  )
  const question = useAppState((state) => state.questions.find((request) => isRelatedSession(state, request.sessionID)))
  const hasTodos = useAppState((state) => (state.sessionID ? (state.todos[state.sessionID]?.length ?? 0) > 0 : false))
  const [prompt, setPrompt] = useState("")
  const [overlay, setOverlay] = useState<Overlay>()
  const [workflowPage, setWorkflowPage] = useState<WorkflowPanelPage>("list")
  const [selectedWorkflow, setSelectedWorkflow] = useState(0)
  const [selectedWorkflowAgent, setSelectedWorkflowAgent] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [showTodos, setShowTodos] = useState(true)
  const transcriptRef = useRef<ScrollBoxHandle>(null)
  const initialPromptSent = useRef(false)
  const loadingStartTimeRef = useRef(0)
  const timedSessionRef = useRef<string | undefined>(undefined)
  const wasBusyRef = useRef(false)
  const dialogOpen = Boolean(permission || question || overlay)
  const fullscreen = isFullscreenEnvEnabled()
  if (busy && (!wasBusyRef.current || timedSessionRef.current !== session?.id)) {
    loadingStartTimeRef.current = Date.now()
    timedSessionRef.current = session?.id
  }
  if (!busy) timedSessionRef.current = undefined
  wasBusyRef.current = busy
  const promptCommands = useMemo<StodexCommand[]>(
    () => [
      { name: "new", description: "Start a new session", run: actions.newSession },
      { name: "models", description: "Choose a model", run: () => setOverlay("models") },
      { name: "agents", description: "Manage agents", run: () => setOverlay("agents") },
      { name: "sessions", description: "Open a session", run: () => setOverlay("sessions") },
      {
        name: "workflow",
        description: "Open Static and Dynamic Workflows",
        run: () => {
          setWorkflowPage("list")
          setSelectedWorkflow(0)
          setSelectedWorkflowAgent(0)
          setOverlay("workflow")
        },
      },
      { name: "effort", description: "Set model effort", run: () => setOverlay("effort") },
      { name: "help", description: "Show commands", run: () => setOverlay("help") },
      { name: "exit", description: "Exit Stodex", run: onExit },
      ...commands.map((command) => ({ name: command.name, description: command.description })),
    ],
    [actions.newSession, commands, onExit],
  )

  useEffect(() => {
    if (!promptAppend) return
    setPrompt((value) => value + promptAppend.text)
  }, [promptAppend])
  useEffect(() => {
    if (loading || initialPromptSent.current || !input.args.prompt) return
    initialPromptSent.current = true
    void actions.send(input.args.prompt)
  }, [actions, input.args.prompt, loading])
  useInput(
    (character, key, event) => {
      if (key.ctrl && character === "o") {
        event.stopImmediatePropagation()
        setExpanded((value) => !value)
        return
      }
      if (key.ctrl && character === "t" && busy && hasTodos) {
        event.stopImmediatePropagation()
        setShowTodos((value) => !value)
        return
      }
      if (expanded && (key.escape || character === "q")) {
        event.stopImmediatePropagation()
        setExpanded(false)
        return
      }
      if (
        (expanded || fullscreen) &&
        (key.wheelUp ||
          key.wheelDown ||
          key.pageUp ||
          key.pageDown ||
          (key.ctrl && (character === "u" || character === "d")) ||
          (expanded && (key.upArrow || key.downArrow)))
      ) {
        event.stopImmediatePropagation()
        const target = transcriptRef.current
        const amount =
          key.pageUp || (key.ctrl && character === "u")
            ? -12
            : key.pageDown || (key.ctrl && character === "d")
              ? 12
              : key.upArrow
                ? -1
                : key.downArrow
                  ? 1
                  : key.wheelUp
                    ? -3
                    : 3
        target?.scrollBy(amount)
        return
      }
      if (expanded) return
      if (key.ctrl && character === "m") {
        event.stopImmediatePropagation()
        setOverlay("models")
        return
      }
      if (key.ctrl && character === "s") {
        event.stopImmediatePropagation()
        setOverlay("sessions")
        return
      }
      if (key.leftArrow && !prompt && session?.parentID) {
        event.stopImmediatePropagation()
        void actions.openSession(session.parentID)
      }
    },
    { isActive: !dialogOpen },
  )

  if (startupError) {
    return (
      <Box padding={1} flexDirection="column">
        <Text color="error">Stodex failed</Text>
        <Text>{startupError}</Text>
      </Box>
    )
  }

  if (expanded && !dialogOpen) {
    return (
      <AlternateScreen mouseTracking={isMouseTrackingEnabled()}>
        <ScrollBox ref={transcriptRef} flexGrow={1} flexShrink={1} flexDirection="column" stickyScroll>
          <Transcript expanded scrollRef={transcriptRef} hidePastReasoning />
        </ScrollBox>
        <Box
          flexShrink={0}
          paddingX={2}
          borderStyle="single"
          borderBottom={false}
          borderLeft={false}
          borderRight={false}
        >
          <Text dimColor>Showing detailed transcript · Ctrl+O to toggle · ↑/↓ scroll</Text>
        </Box>
      </AlternateScreen>
    )
  }

  const approval = permission ? (
    <PermissionDialog request={permission} />
  ) : question ? (
    <QuestionDialog key={question.id} request={question} />
  ) : undefined
  const closeOverlay = () => {
    setOverlay(undefined)
    setWorkflowPage("list")
  }
  const overlayView = overlay ? (
    <OverlayView
      overlay={overlay}
      close={closeOverlay}
      setPrompt={setPrompt}
      workflowPage={workflowPage}
      setWorkflowPage={setWorkflowPage}
      selectedWorkflow={selectedWorkflow}
      setSelectedWorkflow={setSelectedWorkflow}
      selectedWorkflowAgent={selectedWorkflowAgent}
      setSelectedWorkflowAgent={setSelectedWorkflowAgent}
    />
  ) : undefined
  const modal = !approval ? overlayView : undefined
  const workflowFullscreen = overlay === "workflow" && workflowPage !== "list"

  if (workflowFullscreen && !approval) {
    return (
      <AlternateScreen mouseTracking={isMouseTrackingEnabled()}>
        <Box width="100%" height="100%" paddingX={2} paddingY={1} flexDirection="column" overflow="hidden">
          {overlayView}
        </Box>
      </AlternateScreen>
    )
  }

  const main = (
    <FullscreenLayout
      scrollRef={transcriptRef}
      scrollable={<Transcript expanded={false} />}
      overlay={approval}
      modal={modal}
      bottom={
        approval || modal ? null : (
          <>
            {error ? (
              <Box paddingX={2} height={1} overflow="hidden">
                <Text color="error" wrap="truncate-end">
                  {displayError(error)}
                </Text>
              </Box>
            ) : null}
            {busy ? (
              <Box paddingX={2}>
                <BusySpinner mode={spinnerMode} showTodos={showTodos} loadingStartTimeRef={loadingStartTimeRef} />
              </Box>
            ) : null}
            <PromptInput
              value={prompt}
              active
              busy={busy}
              commands={promptCommands}
              footer={<StatusLine />}
              searchFiles={actions.searchFiles}
              onChange={setPrompt}
              onSubmit={(value) => {
                if (loading) return
                setPrompt("")
                void actions.send(value)
              }}
              onExit={() => {
                if (busy) {
                  void actions.abort()
                  return
                }
                onExit()
              }}
              onInterrupt={() => void actions.abort()}
              onCyclePermissionMode={actions.cyclePermissionMode}
            />
          </>
        )
      }
    />
  )
  if (fullscreen) {
    return <AlternateScreen mouseTracking={isMouseTrackingEnabled()}>{main}</AlternateScreen>
  }
  return main
}

function StatusLineInner() {
  const model = useAppState(selectModel)
  const session = useAppState(selectSession)
  const permissionMode = useAppState((state) => state.permissionMode)
  const variant = useAppState((state) => {
    const value = state.variant ?? selectSession(state)?.model?.variant ?? selectAgent(state)?.variant
    return value === "default" ? undefined : value
  })
  const used = useAppState((state) => {
    const messages = state.sessionID ? (state.messages[state.sessionID] ?? []) : []
    const last = messages.findLast(
      (message) => message.info.role === "assistant" && message.info.tokens.input + message.info.tokens.cache.read > 0,
    )
    return last?.info.role === "assistant" ? last.info.tokens.input + last.info.tokens.cache.read : 0
  })
  const child = Boolean(session?.parentID)
  const mode = permissionModes[permissionMode]
  return (
    <Box flexDirection="column" flexShrink={0} paddingX={2}>
      <Box flexDirection="row" flexShrink={0} justifyContent="space-between" gap={1} height={1} overflow="hidden">
        <Box flexDirection="row" flexShrink={1}>
          {child ? (
            <>
              <Text bold>@{roleFromTitle(session?.title ?? "")}</Text>
              <Text dimColor> · </Text>
            </>
          ) : null}
          <Text>{model?.model.name ?? "No model"}</Text>
          {variant ? <Text dimColor> · {variant}</Text> : null}
        </Box>
        <Spacer />
        <Text color={contextColor(used, model?.model.limit.context ?? 0)}>◌ {formatTokens(used)}</Text>
      </Box>
      <Box height={1} overflow="hidden">
        <Text dimColor wrap="truncate">
          <Byline>
            {child ? <KeyboardShortcutHint shortcut="←" action="return" /> : null}
            <Text color={mode.color} dimColor={false}>
              {mode.symbol ? `${mode.symbol} ` : ""}
              {mode.title} on <Text dimColor>(shift+tab to cycle)</Text>
            </Text>
            <KeyboardShortcutHint shortcut="Ctrl+O" action="details" />
            <KeyboardShortcutHint shortcut="/help" action="commands" />
          </Byline>
        </Text>
      </Box>
    </Box>
  )
}

export const StatusLine = React.memo(StatusLineInner)

function OverlayView({
  overlay,
  close,
  setPrompt,
  workflowPage,
  setWorkflowPage,
  selectedWorkflow,
  setSelectedWorkflow,
  selectedWorkflowAgent,
  setSelectedWorkflowAgent,
}: {
  overlay: Overlay
  close: () => void
  setPrompt: (value: string) => void
  workflowPage: WorkflowPanelPage
  setWorkflowPage: (page: WorkflowPanelPage) => void
  selectedWorkflow: number
  setSelectedWorkflow: React.Dispatch<React.SetStateAction<number>>
  selectedWorkflowAgent: number
  setSelectedWorkflowAgent: React.Dispatch<React.SetStateAction<number>>
}) {
  const actions = useAppActions()
  const models = useAppState((state) => state.models)
  const sessions = useAppState((state) => state.sessions)
  const commands = useAppState((state) => state.commands)
  const model = useAppState(selectModel)
  const variant = useAppState(
    (state) => state.variant ?? selectSession(state)?.model?.variant ?? selectAgent(state)?.variant,
  )
  if (overlay === "models") {
    const items = models.map((model) => ({
      id: `${model.providerID}/${model.modelID}`,
      label: model.model.name,
      description: model.providerName,
      keywords: `${model.providerID} ${model.modelID}`,
    }))
    return (
      <Picker
        title="Select model"
        placeholder="Search models..."
        items={items}
        onCancel={close}
        onSelect={(item) => {
          const choice = models.find((model) => `${model.providerID}/${model.modelID}` === item.id)
          if (choice) actions.setModel(choice)
          close()
        }}
      />
    )
  }
  if (overlay === "agents") {
    return <AgentsPanel onDone={close} />
  }
  if (overlay === "sessions") {
    const items = sessions
      .filter((session) => !session.parentID)
      .map((session) => ({
        id: session.id,
        label: session.title,
        description: relativeTime(session.time.updated),
        keywords: session.directory,
      }))
    return (
      <Picker
        title="Resume session"
        placeholder="Search sessions..."
        items={items}
        onCancel={close}
        onSelect={(item) => {
          close()
          void actions.openSession(item.id)
        }}
      />
    )
  }
  if (overlay === "workflow") {
    return (
      <WorkflowsPanel
        page={workflowPage}
        setPage={setWorkflowPage}
        selectedWorkflow={selectedWorkflow}
        setSelectedWorkflow={setSelectedWorkflow}
        selectedAgent={selectedWorkflowAgent}
        setSelectedAgent={setSelectedWorkflowAgent}
        onDone={close}
        onNew={() => {
          setPrompt("/")
          close()
        }}
      />
    )
  }
  if (overlay === "effort") {
    const items = [
      {
        value: "__default",
        label: "Default",
        description: variant === "default" || !variant ? "Current" : "Use model default",
      },
      ...Object.entries(model?.model.variants ?? {})
        .filter(([, options]) => !("disabled" in options) || options.disabled !== true)
        .map(([value]) => ({
          value,
          label: label(value),
          description: variant === value ? "Current" : undefined,
        })),
    ]
    return (
      <Box flexDirection="column" marginTop={1} paddingX={1}>
        <Text bold>Set effort level</Text>
        <Box marginTop={1}>
          <SelectList
            items={items}
            onCancel={close}
            onSelect={(value) => {
              actions.setVariant(value === "__default" ? "default" : value)
              close()
            }}
          />
        </Box>
        <Box marginTop={1}>
          <Text dimColor>↑/↓ to navigate · Enter to select · Esc to cancel</Text>
        </Box>
      </Box>
    )
  }
  return (
    <Picker
      title="Commands"
      items={commandItems(commands)}
      onCancel={close}
      onSelect={(item) => {
        setPrompt(`/${item.id} `)
        close()
      }}
    />
  )
}

function commandItems(commands: AppState["commands"]): PickerItem[] {
  return [
    { id: "new", label: "new", description: "Start a new session" },
    { id: "models", label: "models", description: "Choose a model" },
    { id: "agents", label: "agents", description: "Manage agents" },
    { id: "sessions", label: "sessions", description: "Open a session" },
    { id: "workflow", label: "workflow", description: "Open Static and Dynamic Workflows" },
    { id: "effort", label: "effort", description: "Set model effort" },
    { id: "help", label: "help", description: "Show commands" },
    { id: "exit", label: "exit", description: "Exit Stodex" },
    ...commands.map((command) => ({ id: command.name, label: command.name, description: command.description })),
  ]
}

function isRelatedSession(state: AppState, sessionID: string, seen = new Set<string>()): boolean {
  if (sessionID === state.sessionID) return true
  if (seen.has(sessionID)) return false
  seen.add(sessionID)
  const parentID = state.sessions.find((session) => session.id === sessionID)?.parentID
  if (!parentID) return false
  return isRelatedSession(state, parentID, seen)
}

function label(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function formatTokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`
  return String(value)
}

function contextColor(used: number, limit: number) {
  const ratio = limit > 0 ? used / limit : 0
  if (ratio >= 0.9) return "error"
  if (ratio >= 0.7) return "warning"
  return "suggestion"
}

function relativeTime(timestamp: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000))
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function roleFromTitle(title: string) {
  return title.match(/@([\w-]+) subagent/)?.[1] ?? "agent"
}

function displayError(value: string) {
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.findLast((line) => /^error:/i.test(line)) ?? lines[0] ?? value
}
