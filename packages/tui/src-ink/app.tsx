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
  useTerminalSize,
} from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { BusySpinner } from "./busy-spinner"
import { ContextProgress } from "./context-progress"
import { PermissionDialog, QuestionDialog } from "./dialogs"
import { isMouseTrackingEnabled } from "./fullscreen"
import { Picker } from "./picker"
import type { PickerItem } from "./picker"
import { permissionModes } from "./permission-mode"
import { PromptInput } from "./prompt"
import { SelectList } from "./select-list"
import { selectAgent, selectModel, selectSession, useAppActions, useAppState } from "./state"
import type { AppState } from "./state"
import { Transcript } from "./transcript"
import type { TranscriptLocalOutput } from "./transcript"
import type { StodexCommand } from "./ccb-bridge"
import { useCopyOnSelect, useSelectionBgColor } from "./selection"
import type { TuiInput } from "./types"
import { WorkflowsPanel } from "./workflow/WorkflowsPanel"
import type { WorkflowPanelPage } from "./workflow/WorkflowsPanel"
import { AgentsPanel } from "./agents/AgentsPanel"
import { CoordinatorTaskPanel } from "./CoordinatorAgentStatus"
import { BackgroundTaskStatus } from "./tasks/BackgroundTaskStatus"
import { BackgroundTasksDialog } from "./tasks/BackgroundTasksDialog"
import { buildTaskViewModel } from "./tasks/model"
import type { BackgroundTask, LocalAgentTask, LocalDreamTask, LocalWorkflowTask } from "./tasks/types"
import { LocalMemoryPanel } from "./memory/LocalMemoryPanel"
import { MemoryPanel } from "./memory/MemoryPanel"
import { buildMergePrompt, SnapshotUpdateDialog } from "./memory/SnapshotUpdateDialog"
import { useAttentionNotifications } from "./attention-notifications"
import { ContextVisualization } from "./context/ContextVisualization"
import type { ContextSnapshot } from "./context/types"

type Overlay = "models" | "agents" | "sessions" | "workflow" | "effort" | "help" | "backgroundTasks" | "memory" | "localMemory"

export function TuiApp({ input, onExit }: { input: TuiInput; onExit: () => void }) {
  const { columns } = useTerminalSize()
  const selection = useSelection()
  useCopyOnSelect(selection, true)
  useSelectionBgColor(selection)
  const actions = useAppActions()
  useAttentionNotifications(input.config.attention)
  const taskState = useAppState((state) => state)
  const [viewingAgentID, setViewingAgentID] = useState<string>()
  const [taskSelection, setTaskSelection] = useState<number>()
  const [taskNow, setTaskNow] = useState(Date.now)
  const [stoppedAgentIDs, setStoppedAgentIDs] = useState<ReadonlySet<string>>(() => new Set())
  const [dismissedAgentIDs, setDismissedAgentIDs] = useState<ReadonlySet<string>>(() => new Set())
  const taskView = useMemo(
    () => buildTaskViewModel(taskState, taskNow, stoppedAgentIDs, dismissedAgentIDs, viewingAgentID),
    [dismissedAgentIDs, stoppedAgentIDs, taskNow, taskState, viewingAgentID],
  )
  const backgroundDialogTasks = useMemo(
    () => taskView.dialogTasks.filter((task) => task.type !== "local_agent" || task.id !== viewingAgentID),
    [taskView.dialogTasks, viewingAgentID],
  )
  const minTaskSelection = backgroundDialogTasks.length > 0 ? -1 : 0
  const hasTaskSelection = taskView.agents.length > 0 || backgroundDialogTasks.length > 0
  const loading = useAppState((state) => state.loading)
  const startupError = useAppState((state) => state.startupError)
  const error = useAppState((state) => state.error)
  const promptAppend = useAppState((state) => state.promptAppend)
  const commands = useAppState((state) => state.commands)
  const session = useAppState(selectSession)
  const mainAgent = useAppState(selectAgent)
  const viewedSession = useAppState((state) =>
    viewingAgentID ? state.sessions.find((candidate) => candidate.id === viewingAgentID) : selectSession(state),
  )
  const busy = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    const status = target ? state.status[target] : undefined
    return status?.type === "busy" || status?.type === "retry"
  })
  // ccb 的状态行按阶段换动画节奏与措辞：等首包 / 正在输出 / 工具执行中
  const spinnerMode = useAppState((state): "requesting" | "responding" | "tool-use" => {
    const target = viewingAgentID ?? state.sessionID
    const messages = target ? state.messages[target] : undefined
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
  const hasTodos = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    return target ? (state.todos[target]?.length ?? 0) > 0 : false
  })
  const [prompt, setPromptState] = useState("")
  const [isPromptInputActive, setIsPromptInputActive] = useState(false)
  const promptRef = useRef("")
  const setPrompt = useCallback((value: string) => {
    promptRef.current = value
    setPromptState(value)
    setIsPromptInputActive(value.trim().length > 0)
  }, [])
  const [overlay, setOverlay] = useState<Overlay>()
  const [workflowPage, setWorkflowPage] = useState<WorkflowPanelPage>("list")
  const [selectedWorkflow, setSelectedWorkflow] = useState(0)
  const [selectedWorkflowAgent, setSelectedWorkflowAgent] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [showTodos, setShowTodos] = useState(true)
  const [handledSnapshots, setHandledSnapshots] = useState<ReadonlySet<string>>(() => new Set())
  const [snapshotPrompt, setSnapshotPrompt] = useState<string>()
  const [contextSnapshots, setContextSnapshots] = useState<ContextSnapshot[]>([])
  const nextContextSnapshotID = useRef(1)
  const transcriptRef = useRef<ScrollBoxHandle>(null)
  const initialPromptSent = useRef(false)
  const loadingStartTimeRef = useRef(0)
  const timedSessionRef = useRef<string | undefined>(undefined)
  const wasBusyRef = useRef(false)
  const snapshot = agentSnapshot(mainAgent)
  const snapshotKey = snapshot ? `${mainAgent?.name}:${snapshot.snapshotTimestamp}` : undefined
  const pendingSnapshot = snapshotKey && !handledSnapshots.has(snapshotKey) ? snapshot : undefined
  const focusedInputDialog = isPromptInputActive ? undefined : permission ? "permission" : question ? "question" : undefined
  const hasSuppressedDialogs = isPromptInputActive && Boolean(permission || question)
  const dialogOpen = Boolean(focusedInputDialog || overlay || pendingSnapshot)
  if (busy && (!wasBusyRef.current || timedSessionRef.current !== viewedSession?.id)) {
    loadingStartTimeRef.current = Date.now()
    timedSessionRef.current = viewedSession?.id
  }
  if (!busy) timedSessionRef.current = undefined
  wasBusyRef.current = busy
  const contextSessionID = viewingAgentID ?? taskState.sessionID
  const contextOutputs = useMemo<TranscriptLocalOutput[]>(
    () => contextSnapshots
      .filter((snapshot) => snapshot.sessionID === contextSessionID)
      .map((snapshot) => ({
        id: snapshot.id,
        afterMessageID: snapshot.afterMessageID,
        content: <ContextVisualization data={snapshot.data} detailed={snapshot.detailed} />,
      })),
    [contextSessionID, contextSnapshots],
  )
  const showContext = useCallback((args?: string) => {
    const sessionID = contextSessionID
    const afterMessageID = sessionID ? taskState.messages[sessionID]?.at(-1)?.info.id : undefined
    const id = nextContextSnapshotID.current++
    void actions.getContextData({ sessionID, terminalWidth: Math.max(0, columns - 5) }).then((data) => {
      setContextSnapshots((current) => [
        ...current,
        { id, sessionID, afterMessageID, detailed: args?.trim() === "all", data },
      ])
    })
  }, [actions, columns, contextSessionID, taskState.messages])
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
      {
        name: "context",
        description: "Visualize current context usage as a colored grid",
        argumentHint: "all",
        run: showContext,
      },
      {
        name: "memory",
        description: "View and manage Stodex memory",
        run: () => void actions.refreshMemoryPanelData().then(() => setOverlay("memory")),
      },
      { name: "local-memory", description: "Manage local memory stores for notes and context", run: () => setOverlay("localMemory") },
      { name: "lm", description: "Manage local memory stores for notes and context", run: () => setOverlay("localMemory") },
      { name: "help", description: "Show commands", run: () => setOverlay("help") },
      { name: "exit", description: "Exit Stodex", run: onExit },
      ...commands
        .filter((command) => !["context", "memory", "local-memory", "lm"].includes(command.name))
        .map((command) => ({ name: command.name, description: command.description })),
    ],
    [actions.newSession, actions.refreshMemoryPanelData, commands, onExit, showContext],
  )

  useEffect(() => {
    if (!hasTaskSelection) return
    const interval = setInterval(() => setTaskNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [hasTaskSelection])
  useEffect(() => {
    if (!prompt.trim()) return
    const timer = setTimeout(() => setIsPromptInputActive(false), 1_500)
    return () => clearTimeout(timer)
  }, [prompt])
  useEffect(() => {
    if (taskSelection === undefined) return
    if (!hasTaskSelection) {
      setTaskSelection(undefined)
      return
    }
    if (taskSelection < minTaskSelection) {
      setTaskSelection(minTaskSelection)
      return
    }
    if (taskSelection > taskView.agents.length) setTaskSelection(taskView.agents.length)
  }, [hasTaskSelection, minTaskSelection, taskSelection, taskView.agents.length])

  const viewMain = useCallback(() => setViewingAgentID(undefined), [])
  const viewAgent = useCallback(
    (sessionID: string) => {
      setViewingAgentID(sessionID)
      void actions.loadSession(sessionID)
    },
    [actions],
  )
  const stopAgent = useCallback(
    (task: LocalAgentTask) => {
      if (task.status !== "running") {
        setDismissedAgentIDs((current) => new Set(current).add(task.id))
        if (viewingAgentID === task.id) setViewingAgentID(undefined)
        return
      }
      setStoppedAgentIDs((current) => new Set(current).add(task.id))
      void actions.abortSession(task.id)
    },
    [actions, viewingAgentID],
  )
  const stopWorkflow = useCallback(
    (task: LocalWorkflowTask) => {
      if (task.workflowKind === "static") {
        void actions.coordinatorControl({ action: "cancel_execution", executionID: task.id })
        return
      }
      void actions.dynamicWorkflowControl({ action: "kill", runId: task.id })
    },
    [actions],
  )
  const stopDream = useCallback((task: LocalDreamTask) => {
    void actions.abortSession(task.id)
  }, [actions])

  useEffect(() => {
    if (!promptAppend) return
    setPrompt(promptRef.current + promptAppend.text)
  }, [promptAppend, setPrompt])
  useEffect(() => {
    if (loading || initialPromptSent.current || pendingSnapshot) return
    const initialPrompt = [snapshotPrompt, input.args.prompt].filter((value): value is string => Boolean(value)).join("\n\n")
    if (!initialPrompt) return
    initialPromptSent.current = true
    void actions.send(initialPrompt)
  }, [actions, input.args.prompt, loading, pendingSnapshot, snapshotPrompt])
  useInput(
    (character, key, event) => {
      if (taskSelection !== undefined) {
        if (key.upArrow) {
          event.stopImmediatePropagation()
          if (taskSelection <= minTaskSelection) {
            setTaskSelection(undefined)
            return
          }
          setTaskSelection((value) => (value ?? minTaskSelection) - 1)
          return
        }
        if (key.downArrow) {
          event.stopImmediatePropagation()
          setTaskSelection((value) => Math.min(taskView.agents.length, (value ?? minTaskSelection) + 1))
          return
        }
        if (key.return) {
          event.stopImmediatePropagation()
          if (taskSelection === -1) {
            setTaskSelection(undefined)
            setOverlay("backgroundTasks")
            return
          }
          if (taskSelection === 0) {
            viewMain()
            return
          }
          const task = taskView.agents[taskSelection - 1]
          if (task) viewAgent(task.id)
          return
        }
        if (key.escape) {
          event.stopImmediatePropagation()
          setTaskSelection(undefined)
          return
        }
        if (character === "x" && taskSelection >= 1) {
          event.stopImmediatePropagation()
          const task = taskView.agents[taskSelection - 1]
          if (!task) return
          if (task.id === viewingAgentID) {
            setPrompt("x")
            setTaskSelection(undefined)
            return
          }
          stopAgent(task)
          return
        }
      }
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
        expanded &&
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
      if (key.leftArrow && !prompt && viewingAgentID) {
        event.stopImmediatePropagation()
        viewMain()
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
          <Transcript
            expanded
            sessionID={viewingAgentID}
            collapseLongMessages
            scrollRef={transcriptRef}
            hidePastReasoning
            localOutputs={contextOutputs}
          />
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

  const approval = focusedInputDialog === "permission" && permission ? (
    <PermissionDialog
      key={permission.id}
      request={permission}
      notifications={input.config.attention.enabled && input.config.attention.notifications}
    />
  ) : focusedInputDialog === "question" && question ? (
    <QuestionDialog
      key={question.id}
      request={question}
      notifications={input.config.attention.enabled && input.config.attention.notifications}
    />
  ) : undefined
  const closeOverlay = () => {
    setOverlay(undefined)
    setWorkflowPage("list")
  }
  const overlayView =
    overlay === "backgroundTasks" ? (
      <BackgroundTasksDialog
        tasks={backgroundDialogTasks}
        onDone={closeOverlay}
        onLoadAgent={(sessionID) => void actions.loadSession(sessionID)}
        onStopAgent={stopAgent}
        onStopWorkflow={stopWorkflow}
        onStopDream={stopDream}
        onOpenWorkflow={(task) => {
          const index = taskView.workflows.findIndex((workflow) => workflow.id === task.id)
          setSelectedWorkflow(Math.max(0, index))
          setSelectedWorkflowAgent(0)
          setWorkflowPage("detail")
          setOverlay("workflow")
        }}
      />
    ) : overlay ? (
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
  const snapshotView = pendingSnapshot && mainAgent?.memory ? (
    <SnapshotUpdateDialog
      agentType={mainAgent.name}
      scope={mainAgent.memory}
      snapshotTimestamp={pendingSnapshot.snapshotTimestamp}
      onCancel={() => {
        if (snapshotKey) setHandledSnapshots((current) => new Set(current).add(snapshotKey))
      }}
      onComplete={(choice) => {
        if (choice === "merge") setSnapshotPrompt(buildMergePrompt(mainAgent.name, mainAgent.memory!))
        if (snapshotKey) setHandledSnapshots((current) => new Set(current).add(snapshotKey))
      }}
    />
  ) : undefined
  const modal = !approval ? snapshotView ?? overlayView : undefined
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

  return (
    <>
      <Transcript expanded={false} sessionID={viewingAgentID} localOutputs={contextOutputs} />
      {approval}
      {modal}
      {approval || modal ? null : (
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
              active={taskSelection === undefined}
              busy={busy}
              commands={promptCommands}
              footer={
                <>
                  <StatusLine
                    sessionID={viewingAgentID}
                    backgroundTasks={backgroundDialogTasks}
                    tasksSelected={taskSelection === -1}
                    onOpenTasks={() => {
                      setTaskSelection(undefined)
                      setOverlay("backgroundTasks")
                    }}
                  />
                  <CoordinatorTaskPanel
                    tasks={taskView.agents}
                    selectedIndex={taskSelection !== undefined && taskSelection >= 0 ? taskSelection : undefined}
                    viewingAgentTaskID={viewingAgentID}
                    onViewMain={viewMain}
                    onViewAgent={viewAgent}
                  />
                </>
              }
              searchFiles={actions.searchFiles}
              onChange={(value) => {
                setPrompt(value)
                setTaskSelection(undefined)
              }}
              onSubmit={(value) => {
                if (loading) return
                setPrompt("")
                void actions.send(value, viewingAgentID)
              }}
              onExit={() => {
                if (busy) {
                  if (viewingAgentID) void actions.abortSession(viewingAgentID)
                  else void actions.abort()
                  return
                }
                onExit()
              }}
              onInterrupt={() => {
                if (viewingAgentID) void actions.abortSession(viewingAgentID)
                else void actions.abort()
              }}
              onCyclePermissionMode={actions.cyclePermissionMode}
              onDownFromEmpty={() => {
                if (hasTaskSelection) setTaskSelection(minTaskSelection)
              }}
              hasSuppressedDialogs={hasSuppressedDialogs}
            />
        </>
      )}
    </>
  )
}

function StatusLineInner({
  sessionID,
  backgroundTasks = [],
  tasksSelected = false,
  onOpenTasks = () => {},
}: {
  sessionID?: string
  backgroundTasks?: BackgroundTask[]
  tasksSelected?: boolean
  onOpenTasks?: () => void
}) {
  const { columns } = useTerminalSize()
  const session = useAppState((state) =>
    sessionID ? state.sessions.find((candidate) => candidate.id === sessionID) : selectSession(state),
  )
  const model = useAppState((state) => {
    if (!sessionID) return selectModel(state)
    const target = state.sessions.find((candidate) => candidate.id === sessionID)
    if (!target?.model) return selectModel(state)
    return (
      state.models.find(
        (candidate) => candidate.providerID === target.model?.providerID && candidate.modelID === target.model.id,
      ) ?? selectModel(state)
    )
  })
  const permissionMode = useAppState((state) => state.permissionMode)
  const variant = useAppState((state) => {
    const value = sessionID
      ? state.sessions.find((candidate) => candidate.id === sessionID)?.model?.variant
      : (state.variant ?? selectSession(state)?.model?.variant ?? selectAgent(state)?.variant)
    return value === "default" ? undefined : value
  })
  const used = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    const messages = target ? (state.messages[target] ?? []) : []
    const last = messages.findLast(
      (message) => message.info.role === "assistant" && message.info.tokens.input + message.info.tokens.cache.read > 0,
    )
    return last?.info.role === "assistant" ? last.info.tokens.input + last.info.tokens.cache.read : 0
  })
  const child = Boolean(sessionID || session?.parentID)
  const mode = permissionModes[permissionMode]
  return (
    <Box flexDirection="column" flexShrink={0} width={columns}>
      <Box
        flexDirection="row"
        flexShrink={0}
        justifyContent="space-between"
        gap={1}
        height={1}
        overflow="hidden"
        paddingLeft={2}
        width={columns}
      >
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
        <ContextProgress used={used} limit={model?.model.limit.context ?? 0} />
      </Box>
      <Box height={1} overflow="hidden" paddingX={2}>
        {child ? (
          <Box flexShrink={0}>
            <Text dimColor>
              <KeyboardShortcutHint shortcut="←" action="return" />
            </Text>
            <Text dimColor> · </Text>
          </Box>
        ) : null}
        <Box flexShrink={0}>
          <Text color={mode.color} dimColor={false}>
            {mode.symbol ? `${mode.symbol} ` : ""}
            {mode.title} on <Text dimColor>(shift+tab to cycle)</Text>
          </Text>
          {backgroundTasks.length > 0 ? (
            <>
              <Text dimColor> · </Text>
              <BackgroundTaskStatus tasks={backgroundTasks} selected={tasksSelected} onOpenDialog={onOpenTasks} />
              <Text dimColor>{tasksSelected ? " · Enter to view tasks" : " · ↓ to manage"}</Text>
            </>
          ) : null}
        </Box>
        <Text dimColor wrap="truncate">
          {" · "}
          <Byline>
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
    return <React.Suspense fallback={null}><AgentsPanel onDone={close} /></React.Suspense>
  }
  if (overlay === "memory") {
    return <React.Suspense fallback={null}><MemoryPanel onDone={close} /></React.Suspense>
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
  if (overlay === "localMemory") {
    return <LocalMemoryPanel onDone={close} onRun={(command) => void actions.send(command)} />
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
    { id: "context", label: "context", description: "Visualize current context usage as a colored grid" },
    { id: "memory", label: "memory", description: "View and manage Stodex memory" },
    { id: "local-memory", label: "local-memory", description: "Manage local memory stores for notes and context" },
    { id: "lm", label: "lm", description: "Manage local memory stores for notes and context" },
    { id: "help", label: "help", description: "Show commands" },
    { id: "exit", label: "exit", description: "Exit Stodex" },
    ...commands
      .filter((command) => !["context", "memory", "local-memory", "lm"].includes(command.name))
      .map((command) => ({ id: command.name, label: command.name, description: command.description })),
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

function agentSnapshot(agent: ReturnType<typeof selectAgent>) {
  if (!agent || agent.native === true || agent.memory !== "user" || !("pendingSnapshotUpdate" in agent)) return
  const pending = agent.pendingSnapshotUpdate
  if (typeof pending !== "object" || pending === null || !("snapshotTimestamp" in pending)) return
  if (typeof pending.snapshotTimestamp !== "string" || !pending.snapshotTimestamp) return
  return { snapshotTimestamp: pending.snapshotTimestamp }
}
