import { useIsModalOverlayActive } from "../src-claude/context/overlayContext"
import { useTurnRecap } from "./turn-recap"
import { updateTurnTiming, type TurnTiming } from "./turn-timing"
import {
  Ansi,
  Box,
  Byline,
  Dialog,
  KeyboardShortcutHint,
  ModalContext,
  Spacer,
  Text,
  setClipboard,
  useInput,
  useSearchHighlight,
  useTerminalSize,
} from "@anthropic/ink"
import type { KeybindingWarning, ScrollBoxHandle } from "@anthropic/ink"
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import figures from "figures"
import path from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { BusySpinner } from "./busy-spinner"
import { AnimatedTerminalTitle } from "./terminal-title"
import { ClaudeSpinner } from "./claude-spinner"
import { SessionScreen } from "./session-screen"
import { GoalCommand, GoalStatus } from "./goal"
import { buildPrompt, USAGE_MESSAGE } from "@stodex-ai/schema/loop"
import { buildContinuationPrompt } from "@stodex-ai/schema/goal-prompts"
import { TodoList, useExpandedTaskView, useTaskListLifecycle } from "./TaskListV2"
import { ContextProgress, contextUsageMessage } from "./context-progress"
import { estimateContextMessages } from "./context/data"
import { PermissionDialog, QuestionDialog } from "./dialogs"
import { isFullscreenEnvEnabled, isMouseTrackingEnabled } from "./fullscreen"
import { Picker } from "./picker"
import type { PickerItem } from "./picker"
import { Select } from "./claude/CustomSelect"
import { permissionModeDisplay, permissionModes } from "./permission-mode"
import { PromptInput } from "./prompt"
import { Identifier } from "./id"
import { SelectList } from "./select-list"
import { selectAgent, selectModel, selectSession, selectSessionPermissionMode, selectSessionModel, selectVariant, selectVisibleCompaction, useAppActions, useAppState, useAppStateStore } from "./state"
import { captureTransientError, clearTransientError, footerError, setTransientErrorView } from "./transient-error"
import type { AppState, MessageBundle } from "./state"
import { Transcript, messagesForAgentTranscript } from "./transcript"
import { visibleSessionMessages } from "./session-revert"
import type { TranscriptLocalOutput } from "./transcript"
import { webUrl } from "./web-url"
import { WebConnectionStatus } from "./web-connection-status"
import type { JumpHandle } from "../src-claude/components/VirtualMessageList"
import {
  FullscreenLayout,
  useUnseenDivider,
} from "../src-claude/components/FullscreenLayout"
import { ScrollKeybindingHandler } from "../src-claude/components/ScrollKeybindingHandler"
import { GlobalKeybindingHandlers } from "../src-claude/hooks/useGlobalKeybindings"
import { useSearchInput } from "../src-claude/hooks/useSearchInput"
import { useShortcutDisplay } from "../src-claude/keybindings/useShortcutDisplay"
import { useKeybinding } from "../src-claude/keybindings/useKeybinding"
import { getExternalEditor, openFileInExternalEditor } from "../src-claude/utils/editor"
import type { LocalJSXCommandOnDone } from "../src-claude/types/command"
import type { StodexCommand, StodexCommandHandler } from "./ccb-bridge"
import { createClaudeCommandCatalog } from "./claude-command-catalog"
import type { PendingPrompt, TuiInput } from "./types"
import { WorkflowNavigationContext } from "../src-ccb/workflow/panel/navigation"
import { WorkflowStatusRows } from "./workflow/WorkflowStatusRows"
import { useWorkflowUsage } from "./workflow/usage"
import { retainWorkflowRows } from "./workflow/retention"
import type { WorkflowNavigation } from "../src-ccb/workflow/panel/navigation"
import { CoordinatorTaskPanel } from "./CoordinatorAgentStatus"
import { BackgroundTaskStatus } from "./tasks/BackgroundTaskStatus"
import { BackgroundTasksDialog } from "./tasks/BackgroundTasksDialog"
import { useBackgroundShells } from "./tasks/useBackgroundShells"
import { buildTaskViewModel } from "./tasks/model"
import type { BackgroundTask, LocalAgentTask, LocalDreamTask, LocalShellTask, LocalWorkflowTask } from "./tasks/types"
import { TeammateViewHeader } from "./TeammateViewHeader"
import { buildMergePrompt, SnapshotUpdateDialog } from "./memory/SnapshotUpdateDialog"
import { useAttentionNotifications } from "./attention-notifications"
import { ContextVisualization } from "./context/ContextVisualization"
import { SystemTextMessage } from "./messages/SystemTextMessage"
import { isInterruptedMessage } from "./messages/InterruptedByUser"
import { ERROR_MESSAGE_USER_ABORT } from "../src-claude/stodex/ui-boundary"
import type { ClaudePermissionData } from "./claude-permissions-panel"
import type { ConfigData } from "./claude-config-panel"
import { ClaudeTeamsPanel, normalizeTeams } from "./claude-teams-panel"
import { defaultClaudeExportFilename, exportPathForDirectory, renderClaudeMessagesToPlainText } from "./claude-export"
import { formatClaudeSessionCost } from "./claude-cost"
import { copyClaudeContent, extractClaudeCodeBlocks, selectClaudeCopyText } from "./claude-copy"
import { openClaudeKeybindings } from "./claude-keybindings"
import { isEnvTruthy } from "../src-claude/utils/envUtils"
import { CLAUDE_PROMPT_COLORS, normalizeClaudeTag, promptColorArgument, sessionPromptColor, sessionTag, withoutSessionPromptColor, withoutSessionTag } from "./claude-tag"
import { setupClaudeTerminal } from "./claude-terminal-setup"
import { MessageSelector } from "./MessageSelector"
import {
  MessageActionsBar,
  MessageActionsKeybindings,
  useMessageActions,
  userTextOf,
} from "./message-actions"
import type { MessageActionCaps, MessageActionsNav, MessageActionsState } from "./message-actions"
import { displayedEffort, effortCapabilityMessage, modelEffortLevels, panelEffortLevels, ultracodeEffort, ultracodeEffortMessage } from "./effort-display"
import { PromptInputNotifications, useNotifications } from "./notifications"
import { claudeSessionDisplayTitle, claudeFirstPromptTitle, resumePromptText } from "./claude-resume"
import { getStodexConfigDirectory } from "./stodex-paths"
import { UserTextMessage } from "../src-claude/components/messages/UserTextMessage"

type LocalInterruption = {
  messageIDs: Set<string>
  userMessageID: string | null
  assistantMessageID?: string
  confirmedAt: number
}

function isInterruptedAssistant(message: MessageBundle) {
  if (message.info.role !== "assistant" || !message.info.error) return false
  return message.info.error.name === "MessageAbortedError" ||
    ("message" in message.info.error.data && isInterruptedMessage(String(message.info.error.data.message)))
}

function hasMatchingInterruption(messages: MessageBundle[], interruption: LocalInterruption) {
  let userMessageID: string | null = null
  return messages.some(message => {
    if (message.info.role === "user") userMessageID = message.info.id
    return userMessageID === interruption.userMessageID && isInterruptedAssistant(message) &&
      (message.info.id === interruption.assistantMessageID || !interruption.messageIDs.has(message.info.id)) &&
      message.info.time.created <= interruption.confirmedAt
  })
}

const WorkflowPanel = React.lazy(() => import("./workflow/WorkflowsPanel").then(module => ({ default: module.WorkflowPanel })))
const AgentsPanel = React.lazy(() => import("./agents/AgentsPanel").then(module => ({ default: module.AgentsPanel })))
const AgentViewPanel = React.lazy(() =>
  import("./agent-view-panel").then((module) => ({ default: module.AgentViewPanel })),
)
const LocalMemoryPanel = React.lazy(() => import("./memory/LocalMemoryPanel").then(module => ({ default: module.LocalMemoryPanel })))
const MemoryPanel = React.lazy(() => import("./memory/MemoryPanel").then(module => ({ default: module.MemoryPanel })))
const ThemePicker = React.lazy(() => import("./theme-picker").then(module => ({ default: module.ThemePicker })))
const SkillsPanel = React.lazy(() => import("./skills-panel").then(module => ({ default: module.SkillsPanel })))
const ClaudeHooksPanel = React.lazy(() => import("./claude-hooks-panel").then(module => ({ default: module.ClaudeHooksPanel })))
const ClaudePermissionsPanel = React.lazy(() => import("./claude-permissions-panel").then(module => ({ default: module.ClaudePermissionsPanel })))
const ClaudeConfigPanel = React.lazy(() => import("./claude-config-panel").then(module => ({ default: module.ClaudeConfigPanel })))
const ClaudeStatusPanel = React.lazy(() => import("./claude-status-panel").then(module => ({ default: module.ClaudeStatusPanel })))
const ClaudePluginPanel = React.lazy(() => import("./claude-plugin-panel").then(module => ({ default: module.ClaudePluginPanel })))
const ClaudeDiffPanel = React.lazy(() => import("./claude-diff-panel").then(module => ({ default: module.ClaudeDiffPanel })))
const ClaudeStatsPanel = React.lazy(() => import("./claude-stats-panel").then(module => ({ default: module.ClaudeStatsPanel })))
const ClaudeExportPanel = React.lazy(() => import("./claude-export-panel").then(module => ({ default: module.ClaudeExportPanel })))
const ClaudeAddDirPanel = React.lazy(() => import("./claude-add-dir-panel").then(module => ({ default: module.ClaudeAddDirPanel })))
const ClaudeCopyPanel = React.lazy(() => import("./claude-copy-panel").then(module => ({ default: module.ClaudeCopyPanel })))
const ClaudeBtwPanel = React.lazy(() => import("./claude-btw-panel").then(module => ({ default: module.ClaudeBtwPanel })))
const ClaudeDoctorPanel = React.lazy(() => import("./claude-doctor-panel").then(module => ({ default: module.ClaudeDoctorPanel })))
const ClaudeIdePanel = React.lazy(() => import("./claude-ide-panel").then(module => ({ default: module.ClaudeIdePanel })))
const ClaudeHelpPanel = React.lazy(() => import("./claude-help-panel").then(module => ({ default: module.ClaudeHelpPanel })))
const ClaudeModelPanel = React.lazy(() => import("./claude-model-panel").then(module => ({ default: module.ClaudeModelPanel })))
const EffortPanel = React.lazy(() => import("../src-claude/components/EffortPanel/EffortPanel").then(module => ({ default: module.EffortPanel })))
const ClaudeResumePanel = React.lazy(() => import("./claude-resume-panel").then(module => ({ default: module.ClaudeResumePanel })))

type CommandPosition = {
  owner: { sessionID?: string }
  order: number
  createdAt: number
  afterMessageID: string | null
}
type LocalOutputSetter = React.Dispatch<React.SetStateAction<TranscriptLocalOutput[]>>
type PromptCommandHandler = Omit<StodexCommandHandler, "run"> & {
  run?: (args: string | undefined, write: LocalOutputSetter) => void
}

type Overlay =
  | "models"
  | "agents"
  | "agentView"
  | "sessions"
  | "workflow"
  | "permissionMode"
  | "help"
  | "backgroundTasks"
  | "memory"
  | "localMemory"
  | "theme"
  | "skills"
  | "hooks"
  | "permissions"
  | "config"
  | "mcp"
  | "status"
  | "doctor"
  | "ide"
  | "plugin"
  | "teams"
  | "diff"
  | "stats"
  | "rewind"
  | "export"
  | "addDir"
  | "copy"
  | "tag-confirm"
  | "btw"
  | "effort"
type Screen = "prompt" | "transcript"
// Window after a user-initiated scroll during which type-into-empty does NOT
// repin to bottom. The user is actively reading, not lost.
const RECENT_SCROLL_REPIN_WINDOW_MS = 3_000

type TuiAppProps = {
  input: TuiInput
  keybindingWarnings?: KeybindingWarning[]
  onExit: () => void
  onStartupCancel?: () => void
  onScreenModeChange?: (active: boolean) => void
  recapAttempts?: Map<string, Set<string>>
}

export function TuiApp(props: TuiAppProps) {
  // Keep the committed screen visible while a Workflow navigation loads its
  // panel. The boundary must outlive both the task dialog and fullscreen view.
  return <React.Suspense fallback={<Box><ClaudeSpinner /><Text> Loading conversation...</Text></Box>}><TuiAppView {...props} /></React.Suspense>
}

function TuiAppView({
  input,
  keybindingWarnings = [],
  onExit,
  onStartupCancel,
  onScreenModeChange,
  recapAttempts,
}: TuiAppProps) {
  const { columns, rows } = useTerminalSize()
  const titleDisabled = useMemo(() => isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE), [])
  const { setQuery: setHighlight, scanElement, setPositions } = useSearchHighlight()
  const actions = useAppActions()
  const configDirectory = getStodexConfigDirectory(input.configDirectory)
  const store = useAppStateStore()
  const exiting = useRef(false)
  const exit = useCallback(() => {
    if (input.args.fromAgentView) {
      // The board still uses this host as its control API. Navigation or actual
      // terminal exit releases the lease; opening the board must keep it alive.
      setOverlay("agentView")
      return
    }
    if (exiting.current) return
    exiting.current = true
    clearTransientError(store)
    if (store.getState().startupPending) {
      actions.cancelStartup()
      onStartupCancel?.()
    }
    void actions
      .closeRuntime()
      .then(onExit)
      .catch((error: unknown) => {
        exiting.current = false
        captureTransientError(store).set(error, "Failed to close agent runtime: ")
      })
  }, [actions.closeRuntime, actions.cancelStartup, input.args.fromAgentView, input.host, onExit, onStartupCancel, store])
  const { addNotification } = useNotifications()
  const notifySelectionCopied = useCallback((text: string) => {
    addNotification({ key: "selection-copied", text: `copied ${text.length} chars to clipboard`, color: "suggestion", priority: "immediate", timeoutMs: 2000 })
  }, [addNotification])
  useAttentionNotifications(input.config.attention)
  const model = useAppState(selectModel)
  const sessionID = useAppState((state) => state.sessionID)
  const taskSessions = useAppState((state) => state.sessions)
  const taskMembers = useAppState((state) => state.agentMembers)
  const taskMessages = useAppState((state) => state.messages)
  const taskDreamSessions = useAppState((state) => state.dreamSessions)
  const taskStatus = useAppState((state) => state.status)
  const taskInactiveSessions = useAppState((state) => state.inactiveSessions)
  const taskPendingInputs = useAppState((state) => state.pendingInputs)
  const taskPermissions = useAppState((state) => state.permissions)
  const taskCoordinator = useAppState((state) => state.coordinator)
  const taskDynamicWorkflow = useAppState((state) => state.dynamicWorkflow)
  const shellError = useCallback(() => captureTransientError(store), [store])
  const shellTasks = useBackgroundShells(sessionID, actions.listShells, actions.stopShell, shellError)
  const shells = shellTasks.shells
  const stopShell = useCallback((task: LocalShellTask) => {
    clearTransientError(store)
    shellTasks.stopShell(task)
  }, [shellTasks.stopShell, store])
  const editorMode = useAppState((state) => state.editorMode)
  const [viewingAgentID, setViewingAgentID] = useState<string>()
  const [teams, setTeams] = useState<import("./state").TeamInfo[]>()
  const [teamsError, setTeamsError] = useState<string>()
  const [expandedIdleTeammates, setExpandedIdleTeammates] = useState(false)
  const [taskSelection, setTaskSelection] = useState<number>()
  const [footerAgentID, setFooterAgentID] = useState<string>()
  const [footerWorkflowID, setFooterWorkflowID] = useState<string>()
  const [viewedWorkflowID, setViewedWorkflowID] = useState<string>()
  const [taskNow, setTaskNow] = useState(Date.now)
  const [stoppedAgentIDs, setStoppedAgentIDs] = useState<ReadonlySet<string>>(() => new Set())
  const [dismissedAgentIDs, setDismissedAgentIDs] = useState<ReadonlySet<string>>(() => new Set())
  const [localCommandOutputs, setAllLocalCommandOutputs] = useState<TranscriptLocalOutput[]>([])
  const interruptingSessions = useRef(new Set<string>())
  const localInterruptions = useRef(new Map<number, LocalInterruption>())
  const localOutputSessionRef = useRef(sessionID)
  const draftOutputOwner = useRef<{ sessionID?: string }>({})
  const [userInputOnProcessing, setUserInputOnProcessing] = useState<{ text: string; baseline: number }>()
  const [exportData, setExportData] = useState<{ content: string; defaultFilename: string }>()
  const [copyData, setCopyData] = useState<{ text: string; age: number }>()
  const [pendingTagRemoval, setPendingTagRemoval] = useState<string>()
  const [btwQuestion, setBtwQuestion] = useState<string>()
  const [addDirPath, setAddDirPath] = useState<string>()
  const getTaskView = useCallback(
    (now: number) => buildTaskViewModel(
      store.getState(),
      now,
      stoppedAgentIDs,
      dismissedAgentIDs,
      viewingAgentID ?? footerAgentID,
      teams,
    ),
    [store, stoppedAgentIDs, dismissedAgentIDs, viewingAgentID, footerAgentID, teams],
  )
  const taskView = useMemo(
    () => getTaskView(taskNow),
    [
      getTaskView,
      sessionID,
      taskCoordinator,
      taskDreamSessions,
      taskDynamicWorkflow,
      taskMessages,
      taskNow,
      taskPendingInputs,
      taskPermissions,
      taskSessions,
      taskMembers,
      taskStatus,
      taskInactiveSessions,
    ],
  )
  const backgroundDialogTasks = useMemo(
    () => [...shells.filter((task) => task.status === "running"), ...taskView.dialogTasks],
    [shells, taskView.dialogTasks],
  )
  const idleTeammates = new Set(
    teams?.flatMap((team) =>
      team.members.flatMap((member) => (member.status === "idle" && member.sessionID ? [member.sessionID] : [])),
    ) ?? [],
  )
  const collapsedTeammates = new Set(
    expandedIdleTeammates
      ? []
      : taskView.agents
          .filter((task) => idleTeammates.has(task.id) && task.status === "completed" && task.id !== viewingAgentID)
          .slice(3)
          .map((task) => task.id),
  )
  const collapsedTeammateIndex = taskView.agents.findIndex((task) => collapsedTeammates.has(task.id)) + 1
  const statusTasks = useMemo(
    () => [...backgroundDialogTasks, ...taskView.agents.filter((task) => !task.isBackgrounded)],
    [backgroundDialogTasks, taskView.agents],
  )
  const observedWorkflows = useRef({ sessionID, deadlines: new Map<string, number>() })
  const retainedWorkflows = retainWorkflowRows(
    taskView.workflows,
    taskView.workflowHistory,
    observedWorkflows.current.sessionID === sessionID ? observedWorkflows.current.deadlines : new Map(),
    Date.now(),
    [footerWorkflowID, viewedWorkflowID],
  )
  useLayoutEffect(() => {
    observedWorkflows.current = { sessionID, deadlines: retainedWorkflows.deadlines }
  })
  const visibleWorkflows = retainedWorkflows.rows
  const workflowUsage = useWorkflowUsage(visibleWorkflows.flatMap((task) =>
    (task.sessionIDs ?? []).map((sessionId) => ({ sessionId, status: task.status, tokenCount: task.tokenCount })),
  ))
  const workflowRows = visibleWorkflows.map((task) => task.sessionIDs?.length && task.sessionIDs.every((id) => workflowUsage[id])
    ? { ...task, tokenCount: task.sessionIDs.reduce((total, id) => total + workflowUsage[id]!.tokenCount, 0) }
    : task)
  const viewedAgentTask = viewingAgentID
    ? taskView.agents.find((task) => task.id === viewingAgentID)
    : undefined
  const minTaskSelection = backgroundDialogTasks.length > 0 ? -1 : taskView.agents.length > 0 ? 0 : 1
  const maxTaskSelection = taskView.agents.length + workflowRows.length
  const hasTaskSelection = taskView.agents.length > 0 || backgroundDialogTasks.length > 0 || workflowRows.length > 0
  const [selectedWorkflowID, setSelectedWorkflowID] = useState<string>()
  const loading = useAppState((state) => state.loading)
  const startupPending = useAppState((state) => state.startupPending)
  const startupError = useAppState((state) => state.startupError)
  const error = useAppState((state) => exiting.current ? undefined : footerError(state.error, state.messages[viewingAgentID ?? state.sessionID ?? ""]))
  const promptAppend = useAppState((state) => state.promptAppend)
  const rootHistorySessionIDs = useMemo(
    () => sessionID ? [sessionID] : [],
    [sessionID],
  )
  useLayoutEffect(() => {
    // Startup already owns its complete history read. Its early projection can
    // publish the session ID before that read is registered by loadSession.
    if (startupPending) return
    void Promise.all(rootHistorySessionIDs.map((sessionID) => actions.loadSession(sessionID))).catch(() => undefined)
  }, [actions, rootHistorySessionIDs, startupPending])
  const promptHistoryLastUser = useAppState((state) =>
    sessionID
      ? state.messages[sessionID]?.findLast((message) => message.info.role === "user")
      : undefined,
  )
  const promptHistory = useMemo(
    () => sessionID
      ? (store.getState().messages[sessionID] ?? [])
          .filter((message) => message.info.role === "user")
          .flatMap((message) => message.parts.flatMap((part) =>
            part.type === "text" &&
            !part.synthetic &&
            part.metadata?.claudeType !== "bash-output" &&
            !part.text.includes("<local-command-stdout>") &&
            !part.text.includes("<local-command-stderr>")
              ? [part.metadata?.claudeType === "bash-input" ? `!${part.text}` : part.text]
              : []
          ))
          .toReversed()
      : [],
    [promptHistoryLastUser, sessionID, store],
  )
  const commands = useAppState((state) => state.commands)
  const currentSessionMessages = useCallback(() => {
    const state = store.getState()
    const id = viewingAgentID ?? state.sessionID ?? ""
    return visibleSessionMessages(state.messages[id] ?? [], state.sessions.find(session => session.id === id)?.revert)
  }, [store, viewingAgentID])
  const session = useAppState(selectSession)
  const displaySessionTitle = useMemo(() => {
    if (!session) return "Stodex"
    const prompt = resumePromptText(
      (taskMessages[session.id] ?? []).filter((message) => message.info.role === "user").flatMap((message) => message.parts),
    )
    return claudeSessionDisplayTitle(session, claudeFirstPromptTitle(prompt ?? "")) || "Stodex"
  }, [session, taskMessages])
  const mainAgent = useAppState(selectAgent)
  const viewedSession = useAppState((state) =>
    viewingAgentID ? state.sessions.find((candidate) => candidate.id === viewingAgentID) : selectSession(state),
  )
  const compactionCompletion = useAppState((state) => state.compactionCompletion?.[viewingAgentID ?? sessionID ?? ""])
  const visibleCompactionCompletion = compactionCompletion?.dismissed ? undefined : compactionCompletion
  const busy = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    const status = target ? state.status[target] : undefined
    const compaction = selectVisibleCompaction(state, target)
    if (target && state.inactiveSessions?.[target] && !compaction && status?.type !== "busy" && status?.type !== "retry") return false
    return status?.type === "busy" ||
      status?.type === "retry" ||
      Boolean(target && state.liveActivity?.[target]) ||
      Boolean(compaction) ||
      Boolean(target && state.pendingInputs[target]?.length)
  })
  const showBusySpinner = busy || Boolean(userInputOnProcessing)
  // ccb 的状态行按阶段换动画节奏与措辞：等首包 / 正在输出 / 工具执行中
  const spinnerMode = useAppState((state): import("./state").SpinnerMode => {
    const target = viewingAgentID ?? state.sessionID
    const compaction = selectVisibleCompaction(state, target)
    if (compaction) return compaction.phase === "compact" && compaction.responding ? "responding" : "requesting"
    const live = target ? state.liveActivity?.[target] : undefined
    if (live) return live.mode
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
  const todos = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    return target ? state.todos[target] : undefined
  })
  const [prompt, setPromptState] = useState(input.args.promptHandoff?.draft ?? "")
  const [vimMode, setVimMode] = useState<"INSERT" | "NORMAL">("INSERT")
  const [isPromptInputActive, setIsPromptInputActive] = useState(Boolean(input.args.promptHandoff?.draft.trim()))
  const [overlay, setOverlay] = useState<Overlay | "goal" | undefined>(input.args.agentView ? "agentView" : undefined)
  const [goalArgs, setGoalArgs] = useState("")
  const [goalRevision, setGoalRevision] = useState(0)
  const mcpStartup = useRef(false)
  useEffect(() => {
    if (loading || startupError) return
    let active = true
    void actions.getMcpProject().then((project) => {
      if (active && (project.pending.length || project.errors.length)) setOverlay((current) => {
        if (current) return current
        mcpStartup.current = true
        return "mcp"
      })
    }).catch(() => {})
    return () => { active = false }
  }, [loading, startupError, actions.getMcpProject])
  const workflowNavigation = useRef<WorkflowNavigation | undefined>(undefined)
  const [workflowSaving, setWorkflowSaving] = useState(false)
  const [workflowListing, setWorkflowListing] = useState(true)
  useEffect(() => {
    if (overlay !== "workflow") {
      workflowNavigation.current = undefined
      setViewedWorkflowID(undefined)
    }
  }, [overlay])
  const [permissionStickyFooter, setPermissionStickyFooter] = useState<React.ReactNode>(null)
  const [messageSelectorPreselect, setMessageSelectorPreselect] = useState<import("./state").MessageBundle>()
  const [hooksConfig, setHooksConfig] = useState<ConfigData>()
  const [permissionData, setPermissionData] = useState<ClaudePermissionData>()
  const [settingsConfig, setSettingsConfig] = useState<{ project: Record<string, unknown>; global: Record<string, unknown> }>()
  const [outputStyles, setOutputStyles] = useState<import("@stodex-ai/sdk/v2").ConfigOutputStyleInfo[]>([])
  const [mcpStatus, setMcpStatus] = useState<Record<string, { status: string; error?: string }>>()
  const [mcpArgs, setMcpArgs] = useState<string>()
  const [mcpConfigDirectory, setMcpConfigDirectory] = useState<string>()
  const [ideMode, setIdeMode] = useState<"connect" | "open">("connect")
  useEffect(() => {
    let active = true
    const refresh = () =>
      actions
        .getTeams()
        .then((value) => {
          if (active) {
            setTeams(normalizeTeams(value.filter((team) => team.leadSessionID === sessionID)))
            setTeamsError(undefined)
          }
        })
        .catch((error) => {
          if (active) setTeamsError(error instanceof Error ? error.message : String(error))
        })
    setTeams(undefined)
    if (sessionID) void refresh()
    const timer = setInterval(() => {
      if (sessionID) void refresh()
    }, 2000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [actions.getTeams, sessionID])
  const [sessionDiff, setSessionDiff] = useState<import("@stodex-ai/sdk/v2").SnapshotFileDiff[]>()
  const [workflowReturnTo, setWorkflowReturnTo] = useState<"main" | "backgroundTasks">("main")
  const [selectedWorkflow, setSelectedWorkflow] = useState(0)
  const [screen, setScreen] = useState<Screen>("prompt")
  // CCB disables the virtual transcript path through this process-wide
  // escape hatch. Keep the same mount-time decision for Ctrl+O.
  const disableVirtualScroll = useMemo(
    () => isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_VIRTUAL_SCROLL),
    [],
  )
  const virtualScrollActive = isFullscreenEnvEnabled() && !disableVirtualScroll
  const [showAllInTranscript, setShowAllInTranscript] = useState(false)
  const [dumpMode, setDumpMode] = useState(false)
  const [cursor, setCursor] = useState<MessageActionsState | null>(null)
  const cursorNavRef = useRef<MessageActionsNav | null>(null)
  const transcriptJumpRef = useRef<JumpHandle>(null)
  const [transcriptSearchOpen, setTranscriptSearchOpen] = useState(false)
  const [transcriptSearchQuery, setTranscriptSearchQuery] = useState("")
  const [transcriptSearchCurrent, setTranscriptSearchCurrent] = useState(0)
  const [transcriptSearchCount, setTranscriptSearchCount] = useState(0)
  const [transcriptEditorStatus, setTranscriptEditorStatus] = useState("")
  const transcriptEditorGeneration = useRef(0)
  const transcriptEditorRunning = useRef(false)
  const transcriptEditorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const expandedTaskView = useExpandedTaskView()
  const nativeTaskList = useAppState((state) => state.taskLists?.[viewingAgentID ?? state.sessionID ?? ""])
  const nativeTasks = nativeTaskList?.tasks
  useTaskListLifecycle(viewingAgentID ?? sessionID, nativeTaskList, todos, actions.clearCompletedTasks)
  const showTodos = expandedTaskView === "tasks"
  const [handledSnapshots, setHandledSnapshots] = useState<ReadonlySet<string>>(() => new Set())
  const [snapshotPrompt, setSnapshotPrompt] = useState<string>()
  const nextContextOutputID = useRef(1)
  const activeCommandRef = useRef<{ name: string; arguments: string; position?: CommandPosition } | undefined>(undefined)
  // Claude's REPL mounts prompt and transcript FullscreenLayouts in separate
  // branches. Keep their scroll ownership separate here too: a fresh virtual
  // list must not read the other view's offset, clamp or pending wheel delta.
  const transcriptRef = useMemo(() => React.createRef<ScrollBoxHandle>(), [screen])
  const activeTranscriptRef = useRef(transcriptRef)
  activeTranscriptRef.current = transcriptRef
  const transcriptTargetID = viewingAgentID ?? sessionID
  const expanded = screen === "transcript"
  const [newMessageCount, setNewMessageCount] = useState(0)
  const { dividerIndex, dividerYRef, onScrollAway, onRepin, jumpToNew } = useUnseenDivider(
    transcriptTargetID ? (taskMessages[transcriptTargetID]?.length ?? 0) : 0,
  )
  // Programmatic scrolls do not stamp this. It only tracks user-initiated
  // wheel and keybinding scrolls through ScrollKeybindingHandler.
  const lastUserScrollTsRef = useRef(0)
  const repinTranscript = useCallback(() => {
    activeTranscriptRef.current.current?.scrollToBottom()
    onRepin()
    setCursor(null)
  }, [onRepin])
  const promptRef = useRef(prompt)
  promptRef.current = prompt
  const setPrompt = useCallback((value: string) => {
    // Typing into an empty prompt re-pins fullscreen scroll to the bottom.
    // Only fire on empty→non-empty, and preserve a recent manual scroll.
    if (
      promptRef.current === "" &&
      value !== "" &&
      Date.now() - lastUserScrollTsRef.current >= RECENT_SCROLL_REPIN_WINDOW_MS
    ) {
      repinTranscript()
    }
    promptRef.current = value
    setPromptState(value)
    setIsPromptInputActive(value.trim().length > 0)
  }, [repinTranscript])
  const trackTranscriptScroll = useCallback((sticky: boolean, handle: ScrollBoxHandle) => {
    lastUserScrollTsRef.current = Date.now()
    if (sticky) {
      onRepin()
      return
    }
    onScrollAway(handle)
  }, [onRepin, onScrollAway])
  const initialPromptSent = useRef(false)
  const [pendingSubmissions, setPendingSubmissions] = useState<PendingPrompt[]>(input.args.promptHandoff?.prompts ?? [])
  const pendingSubmissionRef = useRef(pendingSubmissions)
  pendingSubmissionRef.current = pendingSubmissions
  const submitting = useRef(false)
  const [submissionFailed, setSubmissionFailed] = useState(false)
  const loadingStartTimeRef = useRef(0)
  const turnTimingRef = useRef<TurnTiming | undefined>(undefined)
  const snapshot = agentSnapshot(mainAgent)
  const snapshotKey = snapshot ? `${mainAgent?.name}:${snapshot.snapshotTimestamp}` : undefined
  const pendingSnapshot = snapshotKey && !handledSnapshots.has(snapshotKey) ? snapshot : undefined
  const focusedInputDialog = isPromptInputActive ? undefined : permission ? "permission" : question ? "question" : undefined
  const hasSuppressedDialogs = isPromptInputActive && Boolean(permission || question)
  const modalOverlayActive = useIsModalOverlayActive()
  const dialogOpen = Boolean(focusedInputDialog || overlay || pendingSnapshot)
  const taskDialogViewport = useRef<{ handle: ScrollBoxHandle; sessionID?: string; sticky: boolean; top: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const handle = transcriptRef.current
    if (overlay === "backgroundTasks" && handle) {
      taskDialogViewport.current ??= { handle, sessionID: transcriptTargetID, sticky: handle.isSticky(), top: handle.getScrollTop() }
      return
    }
    const saved = taskDialogViewport.current
    taskDialogViewport.current = undefined
    if (!saved || !handle || saved.handle !== handle || saved.sessionID !== transcriptTargetID || overlay) return
    if (saved.sticky) handle.scrollToBottom()
    else handle.scrollTo(saved.top)
  }, [overlay, transcriptRef, transcriptTargetID])
  useLayoutEffect(() => {
    onScreenModeChange?.(isFullscreenEnvEnabled() && !(expanded && !dialogOpen && (!virtualScrollActive || dumpMode)))
  }, [dialogOpen, dumpMode, expanded, onScreenModeChange, virtualScrollActive])
  const permissionDialogOpen = focusedInputDialog === "permission"
  const previousPermissionDialogOpen = useRef(permissionDialogOpen)
  const beforeApproval = useRef<{ handle: ScrollBoxHandle; sessionID?: string; top: number } | undefined>(undefined)
  useLayoutEffect(() => {
    if (previousPermissionDialogOpen.current === permissionDialogOpen) return
    previousPermissionDialogOpen.current = permissionDialogOpen
    const handle = transcriptRef.current
    if (permissionDialogOpen) {
      // The approval is at the transcript tail. Return the reader to history after dismissal.
      beforeApproval.current = handle && !handle.isSticky() ? { handle, sessionID: transcriptTargetID, top: handle.getScrollTop() } : undefined
      repinTranscript()
      return
    }
    const saved = beforeApproval.current
    beforeApproval.current = undefined
    if (saved && saved.sessionID === transcriptTargetID && saved.handle === handle) handle?.scrollTo(saved.top)
    else if (handle?.isSticky()) repinTranscript()
  }, [permissionDialogOpen, repinTranscript, transcriptRef, transcriptTargetID])
  // Claude's REPL highlights the rendered transcript at the Ink screen layer,
  // so searches also match truncated tools, errors, and other UI-generated text.
  const inTranscript = screen === "transcript" && virtualScrollActive
  useEffect(() => {
    setHighlight(inTranscript ? transcriptSearchQuery : "")
    if (!inTranscript) setPositions(null)
  }, [inTranscript, setHighlight, setPositions, transcriptSearchQuery])
  useEffect(() => {
    if (screen === "transcript") return
    transcriptEditorGeneration.current += 1
    transcriptEditorRunning.current = false
    if (transcriptEditorTimer.current) clearTimeout(transcriptEditorTimer.current)
    setTranscriptEditorStatus("")
    setTranscriptSearchOpen(false)
    setTranscriptSearchQuery("")
    setTranscriptSearchCurrent(0)
    setTranscriptSearchCount(0)
    setDumpMode(false)
  }, [screen])
  const previousTranscriptColumns = useRef(columns)
  useEffect(() => {
    if (previousTranscriptColumns.current === columns) return
    previousTranscriptColumns.current = columns
    if (!transcriptSearchQuery && !transcriptSearchOpen) return
    setTranscriptSearchOpen(false)
    setTranscriptSearchQuery("")
    setTranscriptSearchCurrent(0)
    setTranscriptSearchCount(0)
    transcriptJumpRef.current?.disarmSearch()
    setHighlight("")
  }, [columns, setHighlight, transcriptSearchOpen, transcriptSearchQuery])
  const liveActivity = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    return target ? state.liveActivity?.[target] : undefined
  })
  const timingMessages = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    return target ? state.messages[target] : undefined
  })
  turnTimingRef.current = updateTurnTiming(turnTimingRef.current, {
    sessionID: viewingAgentID ?? viewedSession?.id,
    busy,
    now: Date.now(),
    messages: timingMessages ?? [],
    activityStartedAt: liveActivity?.startedAt,
    agentStartedAt: viewedAgentTask?.startTime,
  })
  loadingStartTimeRef.current = turnTimingRef.current.startedAt
  const contextSessionID = viewingAgentID ?? sessionID
  const interruptSession = useCallback(async (targetSessionID?: string) => {
    if (!targetSessionID || interruptingSessions.current.has(targetSessionID)) return
    const current = store.getState()
    const live = current.liveActivity[targetSessionID]
    const status = current.status[targetSessionID]?.type
    if (!current.compactionProgress?.[targetSessionID] &&
      !current.pendingInputs[targetSessionID]?.length &&
      (current.inactiveSessions?.[targetSessionID] ||
        (status !== "busy" && status !== "retry" && !(status !== "idle" && live)))) return
    interruptingSessions.current.add(targetSessionID)
    const messages = current.messages[targetSessionID] ?? []
    const active = messages.find(message => message.info.id === live?.assistantMessageID)
    // Ordinary active turns already publish their own interruption. Retries
    // before a turn starts and compaction have no assistant row to carry it.
    const needsFeedback = current.compactionProgress?.[targetSessionID] || live?.retry || !active ||
      (active.info.role === "assistant" && active.info.time.completed !== undefined)
    const agentPrompt = targetSessionID === viewingAgentID ? viewedAgentTask?.prompt : undefined
    const snapshot = {
      messageIDs: new Set(messages.map(message => message.info.id)),
      userMessageID: messages.findLast(message => message.info.role === "user")?.info.id ?? null,
      assistantMessageID: active?.info.role === "assistant" && !active.info.error && active.info.time.completed === undefined
        ? active.info.id : undefined,
    }
    try {
      if (!await actions.abortSession(targetSessionID) || !needsFeedback) return
      const interruption = { ...snapshot, confirmedAt: Date.now() }
      if (hasMatchingInterruption(store.getState().messages[targetSessionID] ?? [], interruption)) return
      const { createAssistantMessage } = await import("../src-claude/utils/uiMessages")
      const { adaptMessageBundles } = await import("../src-claude/stodex/message-adapter")
      const afterMessageID = Array.from(adaptMessageBundles(
        messagesForAgentTranscript(messages, agentPrompt),
      ).messageIDByUUIDPrefix.values()).at(-1) ?? null
      const id = nextContextOutputID.current++
      localInterruptions.current.set(id, interruption)
      setAllLocalCommandOutputs(outputs => [...outputs, {
        id,
        sessionID: targetSessionID,
        afterMessageID,
        messages: [{ ...createAssistantMessage({ content: ERROR_MESSAGE_USER_ABORT }), isApiErrorMessage: true }],
      }])
    } finally {
      interruptingSessions.current.delete(targetSessionID)
    }
  }, [actions.abortSession, store, viewedAgentTask?.prompt, viewingAgentID])
  const savedTranscriptOutputs = useMemo(
    () => localCommandOutputs.filter(output => {
      if (output.sessionID !== contextSessionID) return false
      const interruption = localInterruptions.current.get(output.id)
      return !interruption || !hasMatchingInterruption(taskMessages[contextSessionID ?? ""] ?? [], interruption)
    }),
    [contextSessionID, localCommandOutputs, taskMessages],
  )
  const commandPosition = useCallback((): CommandPosition => {
    const owner = contextSessionID ? { sessionID: contextSessionID } : draftOutputOwner.current
    const history = messagesForAgentTranscript(
      contextSessionID ? store.getState().messages[contextSessionID] ?? [] : [],
      viewingAgentID ? viewedAgentTask?.prompt : undefined,
    )
    const { adaptMessageBundles } = require("../src-claude/stodex/message-adapter") as typeof import("../src-claude/stodex/message-adapter")
    return {
      owner, order: nextContextOutputID.current++, createdAt: Date.now(),
      afterMessageID: Array.from(adaptMessageBundles(history).messageIDByUUIDPrefix.values()).at(-1) ?? null,
    }
  }, [contextSessionID, store, viewingAgentID, viewedAgentTask?.prompt])
  const setLocalCommandOutputs = useCallback((update: React.SetStateAction<TranscriptLocalOutput[]>, position = commandPosition()) => {
    setAllLocalCommandOutputs((outputs) => {
      const sessionID = position.owner.sessionID
      const current = outputs.filter((output) => output.sessionID === sessionID)
      const next = typeof update === "function" ? update(current) : update
      return [
        ...outputs.filter((output) => output.sessionID !== sessionID),
        ...next.map(output => output.order !== undefined ? output : {
          afterMessageID: position.afterMessageID, order: position.order, createdAt: position.createdAt,
          ...output, sessionID,
        }),
      ]
    })
  }, [commandPosition])
  const { markManualRecap, completion, restored } = useTurnRecap(
    contextSessionID,
    busy,
    loadingStartTimeRef.current,
    setLocalCommandOutputs,
    !viewingAgentID,
    taskView.agents.some((task) => task.status === "running"),
    prompt.length > 0 || Boolean(userInputOnProcessing),
    () => getTaskView(Date.now()).agents.some((task) => task.status === "running"),
    recapAttempts,
  )
  const transcriptLocalOutputs = useMemo(() => {
    const live = completion ? [...savedTranscriptOutputs, completion] : savedTranscriptOutputs
    if (!restored.length) return live
    const displayed = new Set(live.flatMap(output => [
      ...(output.recap ? [`${output.afterMessageID}:turn_recap`] : []),
      ...(output.messages ?? []).flatMap(message => message.type === "system" ? [`${output.afterMessageID}:${message.subtype}`] : []),
    ]))
    return [...restored.filter(output => {
      const message = output.messages?.[0]
      return message?.type === "system" && !displayed.has(`${output.afterMessageID}:${message.subtype}`)
    }), ...live]
  }, [completion, restored, savedTranscriptOutputs])
  const messageActionCaps: MessageActionCaps = {
    copy: (text) => {
      void setClipboard(text).then((raw) => {
        if (raw) process.stdout.write(raw)
        addNotification({
          key: "selection-copied",
          text: "copied",
          color: "success",
          priority: "immediate",
          timeoutMs: 2_000,
        })
      })
    },
    edit: async (message) => {
      if (!contextSessionID) return
      await actions.abortSession(contextSessionID)
      setMessageSelectorPreselect(message)
      setOverlay("rewind")
    },
  }
  const { enter: enterMessageActions, handlers: messageActionHandlers } = useMessageActions(
    cursor,
    setCursor,
    cursorNavRef,
    messageActionCaps,
  )
  useEffect(() => {
    setCursor(null)
  }, [viewedSession?.id])
  useLayoutEffect(() => {
    const previous = localOutputSessionRef.current
    localOutputSessionRef.current = sessionID
    if (previous === sessionID) return
    if (previous === undefined) draftOutputOwner.current.sessionID = sessionID
    if (sessionID === undefined) draftOutputOwner.current = {}
    localInterruptions.current.clear()
    // Commands issued before the first prompt belong to the newly created session.
    setAllLocalCommandOutputs((outputs) => previous === undefined && sessionID !== undefined
      ? outputs.map((output) => output.sessionID === undefined ? { ...output, sessionID } : output)
      : [])
  }, [sessionID])
  const showContext = useCallback((args: string | undefined, write: LocalOutputSetter) => {
    const sessionID = contextSessionID
    const rootSessionID = localOutputSessionRef.current
    const messages = messagesForAgentTranscript(
      sessionID ? store.getState().messages[sessionID] ?? [] : [],
      viewingAgentID ? viewedAgentTask?.prompt : undefined,
    )
    const id = nextContextOutputID.current++
    const detailed = args?.trim() === "all"
    void (async () => {
      const { LOCAL_COMMAND_STDOUT_TAG } = await import("../src-claude/constants/xml")
      const { createUserMessage, formatCommandInputTags } = await import("../src-claude/utils/uiMessages")
      const { adaptMessageBundles } = await import("../src-claude/stodex/message-adapter")
      if (localOutputSessionRef.current !== rootSessionID) return
      const afterMessageID = Array.from(adaptMessageBundles(messages).messageIDByUUIDPrefix.values()).at(-1) ?? null
      const timestamp = Date.now()
      const command = createUserMessage({
        content: formatCommandInputTags("context", detailed ? "all" : ""),
        timestamp: new Date(timestamp).toISOString(),
      })
      write((current) => [...current, { id, afterMessageID, messages: [command] }])
      const reportModel = selectSessionModel(store.getState(), sessionID)
      const data = await actions.getContextData({ sessionID, terminalWidth: Math.max(0, columns - 5) })
      const { renderToAnsiString } = await import("../src-claude/utils/staticRender")
      const output = await renderToAnsiString(
        <ContextVisualization data={data} detailed={detailed} />,
        columns,
      )
      // Replace only the reserved row. A session switch/clear may have removed it.
      setAllLocalCommandOutputs((current) => current.map((entry) => entry.id !== id ? entry : {
        ...entry,
        contextEstimate: !data.apiUsage && data.rawMaxTokens > 0 && reportModel && data.modelID === reportModel.modelID
          ? { providerID: reportModel.providerID, modelID: reportModel.modelID, limit: data.rawMaxTokens, tokens: data.totalTokens }
          : undefined,
        messages: [
          command,
          createUserMessage({
            content: `<${LOCAL_COMMAND_STDOUT_TAG}>${output}</${LOCAL_COMMAND_STDOUT_TAG}>`,
            timestamp: new Date(timestamp + 1).toISOString(),
          }),
        ],
      }))
    })().catch((error: unknown) => {
      setAllLocalCommandOutputs((current) => current.map((entry) => entry.id !== id ? entry : {
        ...entry,
        content: <SystemTextMessage error text={`Failed to load context: ${error instanceof Error ? error.message : String(error)}`} />,
      }))
    })
  }, [actions, columns, contextSessionID, store, viewedAgentTask?.prompt, viewingAgentID])
  const promptCommandHandlers = useMemo<PromptCommandHandler[]>(
    () => [
      { name: "clear", aliases: ["new", "reset"], description: "Clear conversation and start a new session", run: actions.newSession },
      {
        name: "model",
        aliases: ["models"],
        description: `Set the AI model for Stodex (currently ${model?.model.name ?? "configured default"})`,
        argumentHint: "[model]",
        run: (args, write) => {
          const requested = args?.trim()
          if (!requested) {
            setOverlay("models")
            return
          }
          const choice = requested === "default"
            ? undefined
            : store.getState().models.find((model) =>
                `${model.providerID}/${model.modelID}` === requested ||
                model.modelID === requested ||
                model.model.name.toLowerCase() === requested.toLowerCase(),
              )
          if (requested !== "default" && !choice) {
            write((current) => [
              ...current,
              { id: Date.now(), content: <SystemTextMessage error text={`Model '${requested}' is not available`} /> },
            ])
            return
          }
          actions.setModel(choice)
          write((current) => [
            ...current,
            { id: Date.now(), content: <SystemTextMessage text={choice ? `Set model to ${choice.model.name}` : "Using the configured default model"} /> },
          ])
        },
      },
      { name: "agents", description: "Manage agents", run: () => setOverlay("agents") },
      { name: "resume", aliases: ["sessions", "continue"], description: "Resume a previous session", run: () => setOverlay("sessions") },
      { name: "compact", description: "Compact the current conversation", run: () => void actions.compact(viewingAgentID ?? sessionID) },
      { name: "goal", description: "Set, view, or control the persistent session goal", run: (args) => { setGoalArgs(args ?? ""); setOverlay("goal") } },
      { name: "loop", description: "Run a prompt on a recurring interval", run: (args, write) => {
        if (!args?.trim()) {
          write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={USAGE_MESSAGE} /> }])
          return
        }
        void actions.send(buildPrompt(args.trim()))
      } },
      {
        name: "export",
        description: "Export the current conversation to a file or clipboard",
        argumentHint: "[filename]",
        run: (args, write) => {
          const messages = currentSessionMessages()
          const content = renderClaudeMessagesToPlainText(messages)
          const filename = args?.trim()
          if (filename) {
            const target = exportPathForDirectory(input.directory ?? process.cwd(), filename)
            void Bun.write(target, content).then(() => {
              write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={`Conversation exported to: ${target}`} /> }])
            }).catch((error) => {
              write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to export conversation: ${error instanceof Error ? error.message : "Unknown error"}`} /> }])
            })
            return
          }
          setExportData({ content, defaultFilename: defaultClaudeExportFilename(messages) })
          setOverlay("export")
        },
      },
      {
        name: "add-dir",
        description: "Add a working directory for this session",
        argumentHint: "<path>",
        run: (args, write) => {
          const directory = args?.trim()
          if (!directory) {
            setAddDirPath(undefined)
            setOverlay("addDir")
            return
          }
          void actions.validateDirectory(directory).then((absolute) => {
            setAddDirPath(absolute)
            setOverlay("addDir")
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to validate working directory: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "copy",
        description: "Copy the latest assistant response to the clipboard",
        argumentHint: "[N]",
        run: (args, write) => {
          const selected = selectClaudeCopyText(currentSessionMessages(), args)
          if ("error" in selected) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={selected.error ?? "Copy failed"} /> }])
            return
          }
          void actions.getSettingsConfig().catch(() => ({
            project: {} as Record<string, unknown>,
            global: {} as Record<string, unknown>,
          })).then((config) => {
            if (extractClaudeCodeBlocks(selected.text).length > 0 && config.global.copyFullResponse !== true) {
              setCopyData({ text: selected.text, age: selected.age })
              setOverlay("copy")
              return
            }
            void copyClaudeContent(selected.text).then((result) => {
              write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={result} /> }])
            })
          })
        },
      },
      {
        name: "tasks",
        description: "List and manage background tasks",
        run: () => {
          selectTask(undefined)
          setOverlay("backgroundTasks")
        },
      },
      {
        name: "workflow",
        description: "Open Static and Dynamic Workflows",
        run: () => {
          React.startTransition(() => {
            setWorkflowReturnTo("main")
            selectTask(undefined)
            setSelectedWorkflowID(undefined)
            setWorkflowListing(true)
            setSelectedWorkflow(0)
            setOverlay("workflow")
          })
        },
      },
      {
        name: "effort",
        description: "Set model effort",
        argumentHint: "[level|ultracode|auto]",
        run: (args, write) => {
          const requested = args?.trim().toLowerCase() ?? ""
          const current = store.getState()
          const selected = selectModel(current)
          const currentVariant = displayedEffort(selected, selectVariant(current), current.providers.find(provider => provider.id === selected?.providerID)?.options)
          if (!requested) {
            setOverlay("effort")
            return
          }
          if (requested === "current" || requested === "status") {
            const capabilityMessage = effortCapabilityMessage(selected)
            write((outputs) => [...outputs, {
              id: Date.now(),
              content: <SystemTextMessage text={[
                currentVariant
                  ? modelEffortLevels(selected).includes(currentVariant)
                    ? `Current effort level: ${currentVariant}`
                    : `${currentVariant} effort is unavailable for this model.`
                  : capabilityMessage ?? "Effort capability unknown",
                ...(currentVariant && capabilityMessage ? [capabilityMessage] : []),
              ].join("\n")} />,
            }])
            return
          }
          if (["help", "-h", "--help"].includes(requested)) {
            const levels = panelEffortLevels(selected)
            const working = ultracodeEffort(levels)
            write((outputs) => [...outputs, {
              id: Date.now(),
              content: <SystemTextMessage text={[
                "Usage: /effort [level|ultracode|auto]",
                levels.length ? `Supported levels: ${levels.join(", ")}` : effortCapabilityMessage(selected),
                ...(working ? [`ultracode uses ${working}. Start a workflow with /ultracode followed by your task.`] : []),
                "auto uses this model's default effort.",
              ].filter(Boolean).join("\n")} />,
            }])
            return
          }
          if (requested === "ultracode") {
            const effort = ultracodeEffort(panelEffortLevels(selected))
            if (effort) actions.setVariant(effort)
            write(outputs => [...outputs, {
              id: Date.now(),
              content: <SystemTextMessage error={!effort} text={effort ? ultracodeEffortMessage(effort) : "No supported thinking effort for this model."} />,
            }])
            return
          }
          if (requested === "auto" || requested === "unset") {
            actions.setVariant("default")
            const defaultEffort = displayedEffort(selected, undefined, current.providers.find(provider => provider.id === selected?.providerID)?.options)
            write((outputs) => [...outputs, {
              id: Date.now(),
              content: <SystemTextMessage text={defaultEffort
                ? `Effort level reset to model default: ${defaultEffort}`
                : effortCapabilityMessage(selected) ?? "Effort capability unknown"} />,
            }])
            return
          }
          const variants = selected?.model.variants ?? {}
          const options = Object.hasOwn(variants, requested) ? variants[requested] : undefined
          if (!options || ("disabled" in options && options.disabled === true)) {
            const available = Object.entries(variants)
              .filter(([, value]) => !("disabled" in value) || value.disabled !== true)
              .map(([value]) => value)
            write((outputs) => [...outputs, {
              id: Date.now(),
              content: <SystemTextMessage error text={`Invalid argument: ${requested}. Valid options are: ${[...available, "auto"].join(", ")}`} />,
            }])
            return
          }
          actions.setVariant(requested)
          write((outputs) => [...outputs, {
            id: Date.now(),
            content: <SystemTextMessage text={`Set effort level to ${requested}`} />,
          }])
        },
      },
      {
        name: "vim",
        description: "Toggle between Vim and Normal editing modes",
        run: (_args, write) => {
          void actions.toggleEditorMode().then((mode) => {
            write((current) => [...current, {
              id: Date.now(),
              content: <SystemTextMessage text={`Editor mode set to ${mode}. ${mode === "vim" ? "Use Escape key to toggle between INSERT and NORMAL modes." : "Using standard (readline) keyboard bindings."}`} />,
            }])
          }).catch((error) => {
            write((current) => [...current, {
              id: Date.now(),
              content: <SystemTextMessage error text={`Failed to update editor mode: ${error instanceof Error ? error.message : String(error)}`} />,
            }])
          })
        },
      },
      { name: "theme", description: "Choose terminal theme", run: () => setOverlay("theme") },
      {
        name: "keybindings",
        description: "Open or create your keybindings configuration file",
        run: (_args, write) => {
          void openClaudeKeybindings(configDirectory).then((message) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={message} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to open keybindings: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "skills", description: "Manage skill modes",
        run: (_args, write) => {
          setOverlay("skills")
          void actions.refreshSkills().catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to load skills: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "hooks",
        description: "View configured hooks",
        run: () => {
          void Promise.all([actions.getSettingsConfig(), actions.getMcpConfigDirectory()]).then(([config, configDirectory]) => {
            setHooksConfig(config)
            setMcpConfigDirectory(configDirectory)
            setOverlay("hooks")
          }).catch(() => {
            setHooksConfig(undefined)
            setMcpConfigDirectory(undefined)
            setOverlay("hooks")
          })
        },
      },
      {
        name: "permissions",
        description: "Manage allow, ask, and deny permission rules",
        run: () => {
          void actions.getPermissionData().then((data) => {
            setPermissionData(data)
            setOverlay("permissions")
          }).catch(() => {
            setPermissionData({ project: {}, global: {}, saved: [] })
            setOverlay("permissions")
          })
        },
      },
      {
        name: "allowed-tools",
        description: "Manage allow, ask, and deny permission rules",
        run: () => {
          void actions.getPermissionData().then((data) => {
            setPermissionData(data)
            setOverlay("permissions")
          }).catch(() => {
            setPermissionData({ project: {}, global: {}, saved: [] })
            setOverlay("permissions")
          })
        },
      },
      {
        name: "config",
        aliases: ["settings"],
        description: "Open Stodex settings",
        run: () => {
          void Promise.all([actions.getSettingsConfig(), actions.getOutputStyles()]).then(([data, styles]) => {
            setSettingsConfig(data)
            setOutputStyles(styles)
            setOverlay("config")
          }).catch(() => {
            setSettingsConfig({ project: {}, global: {} })
            setOutputStyles([])
            setOverlay("config")
          })
        },
      },
      {
        name: "mcp",
        description: "Manage MCP servers",
        argumentHint: "[enable|disable [server-name]]",
        run: (args) => {
          setMcpArgs(args)
          mcpStartup.current = false
          setOverlay("mcp")
        },
      },
      {
        name: "status",
        description: "Show Stodex status including version, model, account, API connectivity, and tool statuses",
        run: () => {
          void Promise.all([actions.getMcpStatus(), actions.getSettingsConfig(), actions.getOutputStyles()]).then(([data, config, styles]) => {
            setMcpStatus(data)
            setSettingsConfig(config)
            setOutputStyles(styles)
            setOverlay("status")
          }).catch(() => {
            setMcpStatus({})
            setSettingsConfig({ project: {}, global: {} })
            setOutputStyles([])
            setOverlay("status")
          })
        },
      },
      {
        name: "doctor",
        description: "Diagnose and verify your Stodex installation and settings",
        run: () => setOverlay("doctor"),
      },
      {
        name: "ide",
        description: "Manage IDE integration",
        argumentHint: "[open]",
        run: (args) => {
          setIdeMode(args?.trim() === "open" ? "open" : "connect")
          setOverlay("ide")
        },
      },
      {
        name: "heapdump",
        description: "Create heap snapshots for memory diagnostics",
        run: (_args, write) => {
          if (!input.onSnapshot) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text="Failed to create heap dump: Heap snapshot capture is unavailable" /> }])
            return
          }
          void input.onSnapshot().then((files) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={files.join("\n")} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to create heap dump: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "terminal-setup",
        description: "Configure Shift+Enter for multi-line prompts",
        run: (_args, write) => {
          void setupClaudeTerminal().then(async (result) => {
            if (result.markConfigured) {
              await actions.updateConfig("global", { shiftEnterKeyBindingInstalled: true })
            }
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={result.message} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to configure terminal: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "insights",
        description: "Generate a report analyzing your Stodex sessions",
        run: (_args, write) => {
          const outputID = Date.now()
          write((current) => [...current, {
            id: outputID,
            content: <SystemTextMessage text="Analyzing your sessions..." />,
          }])
          void actions.getInsightsHistory().then(async (history) => {
            const { generateInsightsUsageReport } = await import("./claude-insights")
            const report = await generateInsightsUsageReport({
              ...history,
              query: (prompt, maxOutputTokens) => actions.sideQuestion(prompt, undefined, maxOutputTokens),
            })
            const reportURL = pathToFileURL(report.htmlPath).href
            write((current) => current.map((output) => output.id === outputID
              ? {
                  id: outputID,
                  content: <SystemTextMessage text={`Your shareable insights report is ready:\n${reportURL}\n\nWant to dig into any section or try one of the suggestions?`} />,
                }
              : output))
          }).catch((error) => {
            write((current) => current.map((output) => output.id === outputID
              ? {
                  id: outputID,
                  content: <SystemTextMessage error text={`Failed to generate insights: ${error instanceof Error ? error.message : String(error)}`} />,
                }
              : output))
          })
        },
      },
      {
        name: "plugin",
        aliases: ["plugins"],
        description: "Manage configured plugins",
        run: () => {
          void actions.getSettingsConfig().then((data) => {
            setSettingsConfig(data)
            setOverlay("plugin")
          }).catch(() => {
            setSettingsConfig({ project: {}, global: {} })
            setOverlay("plugin")
          })
        },
      },
      {
        name: "reload-plugins",
        description: "Activate pending plugin changes in the current session",
        run: (_args, write) => {
          void actions.reloadPlugins().then(() => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Reloaded configured plugins and refreshed commands, skills, and agents" /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to reload plugins: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "teams",
        description: "View Stodex teams and teammates",
        run: () => {
          void actions
            .getTeams()
            .then((data) => {
              setTeams(normalizeTeams(data.filter((team) => team.leadSessionID === sessionID)))
              setTeamsError(undefined)
              setOverlay("teams")
            })
            .catch((error) => {
              setTeamsError(error instanceof Error ? error.message : String(error))
              setOverlay("teams")
            })
        },
      },
      { name: "stats", description: "Show your Stodex usage statistics and activity", run: () => setOverlay("stats") },
      {
        name: "cost",
        description: "Show the total cost and duration of the current session",
        run: (_args, write) => write((current) => [...current, {
          id: Date.now(),
          content: <SystemTextMessage text={formatClaudeSessionCost(currentSessionMessages(), session)} />,
        }]),
      },
      {
        name: "recap",
        aliases: ["away", "catchup"],
        description: "Generate a one-line session recap",
        run: (_args, write) => {
          markManualRecap()
          const history = currentSessionMessages()
          const owner = contextSessionID
          const anchor = history.at(-1)?.info.id
          const excerpt = history
            .slice(-12)
            .flatMap((message) => message.parts
              .filter((part) => part.type === "text")
              .map((part) => `${message.info.role}: ${part.type === "text" ? part.text : ""}`))
            .join("\n")
            .slice(-12_000)
          const outputID = Date.now()
          write((current) => [...current, {
            id: outputID,
            content: <SystemTextMessage text="Generating session recap…" />,
          }])
          void actions.sideQuestion(
            `Give a single concise sentence (maximum 40 words and 400 characters) recapping the current coding task, active work, and next step. Do not use markdown.\n\nRecent transcript:\n${excerpt}`,
            undefined,
            256,
          ).then((result) => {
            const content = Array.from(result?.trim() ?? "").slice(0, 400).join("")
            if (owner && anchor && content) void actions.saveTurnRecap(owner, anchor, content)
            write((current) => current.map((output) => output.id === outputID
              ? { id: outputID, recap: true, afterMessageID: anchor, content: <SystemTextMessage text={content || "Nothing to recap yet — send a message first."} /> }
              : output))
          }).catch((error) => {
            write((current) => current.map((output) => output.id === outputID
              ? { id: outputID, content: <SystemTextMessage error text={`Couldn't generate a recap: ${error instanceof Error ? error.message : String(error)}`} /> }
              : output))
          })
        },
      },
      {
        name: "diff",
        description: "View current session file changes",
        run: () => {
          void actions.getSessionDiff().then((data) => {
            setSessionDiff(data)
            setOverlay("diff")
          }).catch(() => {
            setSessionDiff([])
            setOverlay("diff")
          })
        },
      },
      {
        name: "btw",
        description: "Ask a quick side question without interrupting the main conversation",
        argumentHint: "<question>",
        run: (args, write) => {
          const question = args?.trim()
          if (!question) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Usage: /btw <your question>" /> }])
            return
          }
          setBtwQuestion(question)
          setOverlay("btw")
        },
      },
      {
        name: "tag",
        description: "Toggle a searchable tag on the current session",
        argumentHint: "<tag-name>",
        run: (args, write) => {
          const tag = normalizeClaudeTag(args?.trim() ?? "")
          if (!tag) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Usage: /tag <tag-name>\n\nRun the same command again to remove the current session tag." /> }])
            return
          }
          const currentTag = sessionTag(session?.metadata)
          if (currentTag === tag) {
            setPendingTagRemoval(tag)
            setOverlay("tag-confirm")
            return
          }
          void actions.updateSessionMetadata({ ...(session?.metadata ?? {}), claudeTag: tag }).then(() => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={`Tagged session with #${tag}`} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to tag session: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "color",
        description: "Set the prompt bar color for this session",
        argumentHint: "<color|default>",
        run: (args, write) => {
          const raw = args?.trim() ?? ""
          if (!raw) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={`Please provide a color. Available colors: ${CLAUDE_PROMPT_COLORS.join(", ")}, default`} /> }])
            return
          }
          const color = promptColorArgument(raw)
          if (!color) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Invalid color "${raw.toLowerCase()}". Available colors: ${CLAUDE_PROMPT_COLORS.join(", ")}, default`} /> }])
            return
          }
          const metadata = color === "default"
            ? withoutSessionPromptColor(session?.metadata)
            : { ...(session?.metadata ?? {}), claudePromptColor: color }
          if (color === "default" && session?.metadata?.claudePromptColor !== undefined) {
            void actions.updateSessionMetadata(metadata).then(() => {
              write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Session prompt bar color reset to default" /> }])
            })
            return
          }
          void actions.updateSessionMetadata(metadata).then(() => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={`Session prompt bar color set to: ${color}`} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to set session color: ${error instanceof Error ? error.message : String(error)}`} /> }])
          })
        },
      },
      {
        name: "plan",
        description: "Enter plan mode or view the current plan",
        argumentHint: "[open|description]",
        run: (args, write) => {
          const description = args?.trim() ?? ""
          const currentMode = store.getState().permissionMode
          if (currentMode !== "plan") {
            actions.setPermissionMode("plan")
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Enabled plan mode" /> }])
            if (description && description !== "open") void actions.send(description)
            return
          }
          void actions.getPlan().then(async (data) => {
            if (!data?.content) {
              write((current) => [...current, {
                id: Date.now(),
                content: <SystemTextMessage text="Already in plan mode. No plan written yet." />,
              }])
              return
            }
            if (description.split(/\s+/)[0] === "open") {
              const { editFileInEditor } = await import("../src-claude/utils/promptEditor")
              const result = editFileInEditor(data.path)
              write((current) => [...current, {
                id: Date.now(),
                content: <SystemTextMessage error={Boolean(result.error)} text={result.error
                  ? `Failed to open plan in editor: ${result.error}`
                  : `Opened plan in editor: ${data.path}`} />,
              }])
              return
            }
            const editor = getExternalEditor()
            void (editor ? import("../src-claude/utils/ide").then(({ toIDEDisplayName }) => toIDEDisplayName(editor)) : Promise.resolve(undefined)).then((editorName) => {
              write((current) => [...current, {
                id: Date.now(),
                content: <SystemTextMessage text={`Current Plan\n${data.path}\n\n${data.content}${editorName ? `\n\n"/plan open" to edit this plan in ${editorName}` : ""}`} />,
              }])
            })
          })
        },
      },
      {
        name: "rename",
        description: "Rename the current session",
        argumentHint: "name",
        run: (args, write) => {
          const title = args?.trim()
          if (!title) {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Usage: /rename <name>" /> }])
            return
          }
          void actions.renameSession(title).then(() => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={`Session renamed to: ${title}`} /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to rename session: ${String(error)}`} /> }])
          })
        },
      },
      {
        name: "branch",
        description: "Fork the current conversation",
        argumentHint: "title",
        run: (args, write) => {
          void actions.branchSession(args).then(() => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text="Created and opened a conversation branch" /> }])
          }).catch((error) => {
            write((current) => [...current, { id: Date.now(), content: <SystemTextMessage error text={`Failed to branch conversation: ${String(error)}`} /> }])
          })
        },
      },
      {
        name: "fork",
        description: "Fork the current conversation into an independent background session",
        argumentHint: "[task]",
        run: (args, write) => {
          const target = store.getState().sessionID
          if (!target) {
            captureTransientError(store).set(new Error("Start a conversation before forking"))
            return
          }
          void (input.host ? actions.agentView.fork(target, args) : actions.forkSubtask(args ?? ""))
            .then((forked) => {
              if (forked)
                write((current) => [
                  ...current,
                  {
                    id: Date.now(),
                    content: (
                      <SystemTextMessage
                        text={`Created independent background copy: ${forked.title} (${forked.sessionID})`}
                      />
                    ),
                  },
                ])
            })
            .catch((error) => {
              captureTransientError(store).set(error)
            })
        },
      },
      {
        name: "subtask",
        description: "Run a foreground subagent with the current conversation context",
        argumentHint: "task",
        run: (args) => {
          void actions.forkSubtask(args ?? "").catch((error: unknown) => captureTransientError(store).set(error))
        },
      },
      {
        name: "rewind",
        aliases: ["checkpoint"],
        description: "Rewind the conversation to an earlier message",
        run: () => {
          setMessageSelectorPreselect(undefined)
          setOverlay("rewind")
        },
      },
      {
        name: "output-style",
        description: "Deprecated: use /config to change output style",
        isHidden: true,
        run: (_args, write) => write((current) => [
          ...current,
          {
            id: Date.now(),
            content: <SystemTextMessage text="/output-style has been deprecated. Use /config to change your output style, or set it in your settings file. Changes take effect on the next session." />,
          },
        ]),
      },
      {
        name: "context",
        aliases: ["ctx_viz"],
        description: "Visualize current context usage as a colored grid",
        argumentHint: "all",
        run: showContext,
      },
      {
        name: "files",
        description: "List all files currently in context",
        run: (_args, write) => {
          const root = input.directory ?? process.cwd()
          const files = [...new Set(currentSessionMessages().flatMap((message) => message.parts.flatMap((part) => {
            if (part.type === "file") {
              const value = part.filename ?? (part.url.startsWith("file:") ? part.url.slice("file:".length) : undefined)
              return value ? [value] : []
            }
            if (part.type !== "tool" || !["read", "edit", "write", "notebookedit"].includes(part.tool.toLowerCase().replaceAll("_", "").replaceAll("-", ""))) return []
            return ["filePath", "file_path", "path", "notebook_path"]
              .flatMap((key) => typeof part.state.input[key] === "string" ? [part.state.input[key]] : [])
          })))]
            .map((file) => path.isAbsolute(file) ? path.relative(root, file) || path.basename(file) : file)
            .toSorted((left, right) => left.localeCompare(right))
          const text = files.length > 0 ? `Files in context:\n${files.join("\n")}` : "No files in context"
          write((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={text} /> }])
        },
      },
      {
        name: "memory",
        description: "View and manage Stodex memory",
        run: () => void actions.refreshMemoryPanelData().then(() => setOverlay("memory")),
      },
      {
        name: "local-memory",
        aliases: ["lm"],
        description: "Manage local memory stores for notes and context",
        argumentHint: "[list | create STORE | store STORE KEY VALUE | fetch STORE KEY | entries STORE | archive STORE]",
        run: (args) => {
          const requested = args?.trim()
          if (!requested) {
            setOverlay("localMemory")
            return
          }
          void actions.send(`/local-memory ${requested}`)
        },
      },
      {
        name: "init",
        description: "Initialize a new CLAUDE.md file with codebase documentation",
        run: (args) => void actions.send(`/init${args?.trim() ? ` ${args.trim()}` : ""}`),
      },
      {
        name: "review",
        description: "Review a pull request",
        run: (args) => void actions.send(`/review${args?.trim() ? ` ${args.trim()}` : ""}`),
      },
      {
        name: "summary",
        description: "Generate and display a session summary",
        run: () => void actions.send("/summary"),
      },
      {
        name: "statusline",
        description: "Set up Stodex's status line UI",
        argumentHint: "[prompt]",
        run: (args) => void actions.send(`/statusline${args?.trim() ? ` ${args.trim()}` : ""}`),
      },
      { name: "help", description: "Show commands", run: () => setOverlay("help") },
      {
        name: "bg",
        aliases: ["background"],
        description: "Continue this session in Agent View",
        run: () => {
          const target = store.getState().sessionID
          if (!target) {
            setOverlay("agentView")
            return
          }
          void actions.agentView
            .background(target)
            .then(() => setOverlay("agentView"))
            .catch((error: unknown) => captureTransientError(store).set(error))
        },
      },
      {
        name: "stop",
        description: "Stop the current session's work",
        run: () => {
          const target = store.getState().sessionID
          const background = store.getState().sessions.find((item) => item.id === target)?.metadata?.agentView
          if (target)
            void (
              background &&
              typeof background === "object" &&
              "background" in background &&
              background.background === true
                ? actions.agentView.stop(target)
                : actions.abortSession(target)
            ).catch((error: unknown) => captureTransientError(store).set(error))
        },
      },
      { name: "exit", aliases: ["quit"], description: "Exit Stodex", run: exit },
      ...commands
        .filter((command) => !["context", "files", "doctor", "ide", "heapdump", "terminal-setup", "insights", "memory", "local-memory", "lm", "export", "add-dir", "copy", "init", "review", "summary", "statusline", "usage", "cost", "stats", "workflows", "pipeline", "pipelines"].includes(command.name))
        .map((command) => ({
          name: command.name,
          description: command.description,
          argumentHint: command.hints.length > 0 ? command.hints.join(" ") : undefined,
          source: command.source,
          // Server/plugin commands still need a local submission boundary so
          // the CCB picker can execute them instead of turning them into a
          // normal model prompt. `send` resolves the canonical server command
          // and keeps aliases/canonical names in one place.
          run: (args?: string) => {
            const suffix = args?.trim() ? ` ${args.trim()}` : ""
            void actions.send(`/${command.name}${suffix}`)
          },
        })),
    ],
    [
      actions.abortSession,
      actions.agentView,
      actions.addDirectory,
      actions.branchSession,
      actions.forkSubtask,
      actions.compact,
      actions.connectMcp,
      actions.disconnectMcp,
      actions.getConfig,
      actions.getInsightsHistory,
      actions.getMcpConfigDirectory,
      actions.getMcpStatus,
      actions.getOutputStyles,
      actions.getPlan,
      actions.getSessionDiff,
      actions.getSettingsConfig,
      actions.getTeams,
      actions.newSession,
      actions.refreshMemoryPanelData,
      actions.reloadPlugins,
      actions.renameSession,
      actions.send,
      actions.setModel,
      actions.setPermissionMode,
      actions.setVariant,
      actions.sideQuestion,
      actions.toggleEditorMode,
      actions.updateSessionMetadata,
      actions.validateDirectory,
      commands,
      configDirectory,
      currentSessionMessages,
      markManualRecap,
      input.host,
      input.onSnapshot,
      exit,
      session,
      sessionID,
      showContext,
      store,
      viewingAgentID,
    ],
  )
  const commandHandlers = useMemo(
    () => promptCommandHandlers.map((command) => ({
      ...command,
      run: command.run
        ? (args?: string) => {
            clearTransientError(store)
            const position = commandPosition()
            activeCommandRef.current = { name: command.name, arguments: args ?? "", position }
            command.run?.(args, update => setLocalCommandOutputs(update, position))
          }
        : undefined,
    })),
    [promptCommandHandlers, store, commandPosition, setLocalCommandOutputs],
  )
  const promptCommands = useMemo(
    () => createClaudeCommandCatalog(commandHandlers),
    [commandHandlers],
  )
  const reservedWorkflowCommandNames = useMemo(
    () => new Set(
      promptCommands.filter((command) => command.kind !== "workflow")
        .flatMap((command) => [command.name, ...(command.aliases ?? [])]),
    ),
    [promptCommands],
  )

  useEffect(() => {
    if (taskView.agents.length === 0 && taskView.dialogTasks.length === 0 && workflowRows.length === 0) return
    const interval = setInterval(() => setTaskNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [taskView.agents.length, taskView.dialogTasks.length, workflowRows.length])
  useEffect(() => {
    if (!prompt.trim()) return
    const timer = setTimeout(() => setIsPromptInputActive(false), 1_500)
    return () => clearTimeout(timer)
  }, [prompt])
  useEffect(() => {
    if (taskSelection === undefined) return
    const agentIndex = taskView.agents.findIndex((task) => task.id === footerAgentID)
    if (agentIndex >= 0) {
      setTaskSelection(agentIndex + 1)
      return
    }
    const workflowIndex = workflowRows.findIndex((task) => task.id === footerWorkflowID)
    if (workflowIndex >= 0) {
      setTaskSelection(taskView.agents.length + workflowIndex + 1)
      return
    }
    if (!hasTaskSelection) {
      selectTask(undefined)
      return
    }
    if (taskSelection < minTaskSelection) {
      selectTask(minTaskSelection)
      return
    }
    if (taskSelection > maxTaskSelection) selectTask(maxTaskSelection)
  }, [hasTaskSelection, minTaskSelection, maxTaskSelection, taskSelection, footerAgentID, footerWorkflowID, workflowRows, taskView.agents])
  const viewMain = useCallback(() => {
    setTransientErrorView(store)
    setCursor(null)
    setViewingAgentID(undefined)
  }, [store])
  const loadBackgroundAgent = useCallback((sessionID: string) => {
    clearTransientError(store)
    const failure = captureTransientError(store)
    void actions.loadSession(sessionID, true).catch(failure.set)
    return () => {
      failure.clear()
      failure.cancel()
    }
  }, [actions.loadSession, store])
  const viewAgent = useCallback(
    (sessionID: string) => {
      setTransientErrorView(store, sessionID)
      setCursor(null)
      setViewingAgentID(sessionID)
      void actions.loadSession(sessionID, true).catch(shellError().set)
    },
    [actions, shellError, store],
  )
  const stopAgent = useCallback(
    (task: LocalAgentTask) => {
      if (!["running", "permission", "paused"].includes(task.status)) {
        setDismissedAgentIDs((current) => new Set(current).add(task.id))
        if (viewingAgentID === task.id) viewMain()
        return
      }
      void actions.abortSession(task.id).then((stopped) => {
        if (stopped) setStoppedAgentIDs((current) => new Set(current).add(task.id))
      }).catch(shellError().set)
    },
    [actions, viewingAgentID, viewMain, shellError],
  )
  const stopWorkflow = useCallback(
    (task: LocalWorkflowTask) => {
      if (task.workflowKind === "static") {
        void actions.coordinatorControl({ action: "cancel_execution", executionID: task.id }).catch(shellError().set)
        return
      }
      void actions.dynamicWorkflowControl({ action: "kill", runId: task.id }).catch(shellError().set)
    },
    [actions, shellError],
  )
  const stopDream = useCallback((task: LocalDreamTask) => {
    void actions.abortSession(task.id)
  }, [actions])

  useEffect(() => {
    if (!promptAppend) return
    setPrompt(promptRef.current + promptAppend.text)
  }, [promptAppend, setPrompt])
  const sendPrompt = useCallback((text: string, delivery: "steer" | "queue" = "steer", first = false) => {
    const pending = { text, delivery, targetSessionID: viewingAgentID, submission: { id: Identifier.ascending("message") } }
    setPendingSubmissions(current => first ? [pending, ...current] : [...current, pending])
  }, [viewingAgentID])
  useEffect(() => {
    if (loading || startupPending || startupError || pendingSnapshot || submissionFailed || submitting.current) return
    if (!initialPromptSent.current && (input.args.prompt || snapshotPrompt)) return
    const pending = pendingSubmissions[0]
    if (!pending) return
    pending.submission.handoff = () => ({ prompts: pendingSubmissionRef.current, draft: promptRef.current })
    submitting.current = true
    const processing = !pending.targetSessionID && pending.delivery === "steer" && !pending.text.trimStart().startsWith("/")
      ? { text: pending.text, baseline: store.getState().messages[store.getState().sessionID ?? ""]?.length ?? 0 }
      : undefined
    if (processing) {
      if (!busy) loadingStartTimeRef.current = Date.now()
      setUserInputOnProcessing(processing)
    }
    void actions.send(pending.text, pending.targetSessionID, pending.delivery, () => {
      if (!pending.targetSessionID) return
      setStoppedAgentIDs((current) => current.has(pending.targetSessionID!)
        ? new Set([...current].filter(id => id !== pending.targetSessionID)) : current)
      setDismissedAgentIDs((current) => current.has(pending.targetSessionID!)
        ? new Set([...current].filter(id => id !== pending.targetSessionID)) : current)
    }, pending.submission).then(() => {
      submitting.current = false
      setPendingSubmissions(current => current.filter(item => item !== pending))
    }).catch(() => {
      submitting.current = false
      setSubmissionFailed(true)
    }).finally(() => {
      if (processing) setUserInputOnProcessing((current) => current === processing ? undefined : current)
    })
  }, [actions.send, busy, loading, startupPending, startupError, pendingSnapshot, pendingSubmissions, submissionFailed, store, input.args.prompt, snapshotPrompt])
  useEffect(() => {
    if (loading || startupPending || initialPromptSent.current || pendingSnapshot) return
    const initialPrompt = [snapshotPrompt, input.args.prompt].filter((value): value is string => Boolean(value)).join("\n\n")
    if (!initialPrompt) return
    initialPromptSent.current = true
    sendPrompt(initialPrompt, "steer", true)
  }, [input.args.prompt, loading, startupPending, pendingSnapshot, sendPrompt, snapshotPrompt])
  useInput((_character, key, event) => {
    if (!key.return || prompt.trim() || dialogOpen) return
    if (!startupError && !submissionFailed) return
    event.stopImmediatePropagation()
    if (startupError) actions.retryStartup()
    setSubmissionFailed(false)
  }, { isActive: Boolean(startupError || submissionFailed) })
  // Claude transcript search is a less-style modal pager. This is the
  // REPL.tsx raw-input path: `/` opens incremental search and n/N navigate
  // only after a successful query.
  useInput(
    (character, key, event) => {
      if (key.ctrl || key.meta) return
      if (character === "/") {
        transcriptJumpRef.current?.setAnchor()
        setTranscriptSearchOpen(true)
        event.stopImmediatePropagation()
        return
      }
      const first = character[0]
      if (
        (first === "n" || first === "N") &&
        character === first.repeat(character.length) &&
        transcriptSearchCount > 0
      ) {
        const step = first === "n"
          ? transcriptJumpRef.current?.nextMatch
          : transcriptJumpRef.current?.prevMatch
        if (step) {
          for (let index = 0; index < character.length; index++) step()
        }
        event.stopImmediatePropagation()
      }
    },
    {
      isActive:
        screen === "transcript" &&
        virtualScrollActive &&
        !transcriptSearchOpen &&
        !dumpMode,
    },
  )

  const openAgentView = useCallback(() => {
    if (!input.host || !sessionID) return
    void actions.agentView.background(sessionID)
      .then(() => setOverlay("agentView"))
      .catch((error: unknown) => captureTransientError(store).set(error))
  }, [actions.agentView, input.host, sessionID, store])

  const foregroundTask = useAppState((state) => {
    const target = viewingAgentID ?? state.sessionID
    if (!target || state.status[target]?.type !== "busy") return false
    return state.messages[target]?.some((message) => message.parts.some((part) =>
      part.type === "tool" && part.state.status === "running" &&
      ["task", "bash"].includes(part.tool.toLowerCase()) && part.state.metadata?.background !== true,
    )) ?? false
  })
  const backgrounding = useRef(false)
  const backgroundTasks = useCallback(() => {
    const target = viewingAgentID ?? sessionID
    if (!target || backgrounding.current) return
    backgrounding.current = true
    const failure = captureTransientError(store)
    void actions.backgroundTasks(target).catch(failure.set).finally(() => { backgrounding.current = false })
  }, [actions, sessionID, store, viewingAgentID])

  // Claude's transcript escape hatches. Search-bar input owns printable
  // characters while open; after `[` switches to scrollback, `v` remains
  // available exactly as in REPL.tsx.
  useInput(
    (character, key, event) => {
      if (key.ctrl || key.meta) return
      if (character === "q") {
        setScreen("prompt")
        event.stopImmediatePropagation()
        return
      }
      if (character === "[" && !dumpMode) {
        setDumpMode(true)
        event.stopImmediatePropagation()
        setShowAllInTranscript(true)
      } else if (character === "v") {
        event.stopImmediatePropagation()
        if (transcriptEditorRunning.current) return
        transcriptEditorRunning.current = true
        const generation = transcriptEditorGeneration.current
        const setStatus = (status: string) => {
          if (generation !== transcriptEditorGeneration.current) return
          if (transcriptEditorTimer.current) clearTimeout(transcriptEditorTimer.current)
          setTranscriptEditorStatus(status)
        }
        const messages = currentSessionMessages()
        setStatus(`rendering ${messages.length} messages…`)
        void (async () => {
          try {
            const content = renderClaudeMessagesToPlainText(messages).replace(/[ \t]+$/gm, "")
            const file = path.join(tmpdir(), `cc-transcript-${Date.now()}.txt`)
            await Bun.write(file, content)
            setStatus(openFileInExternalEditor(file) ? `opening ${file}` : `wrote ${file} · no $VISUAL/$EDITOR set`)
          } catch (error) {
            setStatus(`render failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          transcriptEditorRunning.current = false
          if (generation !== transcriptEditorGeneration.current) return
          transcriptEditorTimer.current = setTimeout(() => setTranscriptEditorStatus(""), 4_000)
        })()
      }
    },
    {
      isActive:
        screen === "transcript" &&
        virtualScrollActive &&
        !transcriptSearchOpen,
    },
  )
  useInput(
    (character, key, event) => {
      if (key.shift && (key.upArrow || key.downArrow) && teams?.some((team) => team.members.length > 1)) {
        const members = teams.flatMap((team) =>
          team.members.flatMap((member) =>
            member.sessionID && taskView.agents.some(task => task.id === member.sessionID) ? [member.sessionID] : [],
          ),
        )
        if (members.length) {
          event.stopImmediatePropagation()
          const choices = [undefined, ...members]
          const index = choices.indexOf(viewingAgentID)
          const target = choices[(index + (key.upArrow ? choices.length - 1 : 1)) % choices.length]
          selectTask(undefined)
          if (target) viewAgent(target)
          if (!target) viewMain()
          return
        }
      }
      if (key.shift && (key.upArrow || key.downArrow) && backgroundDialogTasks.length > 0) {
        event.stopImmediatePropagation()
        selectTask(undefined)
        setOverlay("backgroundTasks")
        return
      }
      if (taskSelection !== undefined) {
        if (key.upArrow) {
          event.stopImmediatePropagation()
          if (taskSelection <= minTaskSelection) {
            selectTask(undefined)
            return
          }
          if (collapsedTeammates.size === 0) {
            selectTask(taskSelection === 1 && taskView.agents.length === 0 ? minTaskSelection : taskSelection - 1)
            return
          }
          const previous = taskView.agents
            .map((task, i) => ({ task, index: i + 1 }))
            .findLast(
              ({ task, index }) =>
                index < taskSelection && (!collapsedTeammates.has(task.id) || index === collapsedTeammateIndex),
            )
          selectTask(
            taskSelection <= taskView.agents.length + 1
              ? (previous?.index ?? Math.max(minTaskSelection, taskSelection - 1))
              : taskSelection - 1,
          )
          return
        }
        if (key.downArrow) {
          event.stopImmediatePropagation()
          if (collapsedTeammates.size === 0) {
            selectTask(Math.min(maxTaskSelection, taskSelection === -1 && taskView.agents.length === 0 ? 1 : taskSelection + 1))
            return
          }
          const next = taskView.agents
            .map((task, i) => ({ task, index: i + 1 }))
            .find(
              ({ task, index }) =>
                index > taskSelection && (!collapsedTeammates.has(task.id) || index === collapsedTeammateIndex),
            )
          selectTask(
            Math.min(
              maxTaskSelection,
              taskSelection === -1
                ? taskView.agents.length
                  ? 0
                  : 1
                : (next?.index ?? Math.max(taskView.agents.length + 1, taskSelection + 1)),
            ),
          )
          return
        }
        if (key.return || key.rightArrow) {
          event.stopImmediatePropagation()
          if (taskSelection === -1) {
            selectTask(undefined)
            setOverlay("backgroundTasks")
            return
          }
          if (taskSelection === 0) {
            viewMain()
            return
          }
          const task = taskView.agents[taskSelection - 1]
          if (task && collapsedTeammates.has(task.id)) {
            setExpandedIdleTeammates(true)
            return
          }
          if (task) viewAgent(task.id)
          const workflow = workflowRows[taskSelection - taskView.agents.length - 1]
          if (workflow) openWorkflow(workflow)
          return
        }
        if (key.escape) {
          event.stopImmediatePropagation()
          selectTask(undefined)
          setExpandedIdleTeammates(false)
          return
        }
        if (character === "x" && taskSelection >= 1) {
          event.stopImmediatePropagation()
          const task = taskView.agents[taskSelection - 1]
          if (task) {
            stopAgent(task)
            return
          }
          const workflow = workflowRows[taskSelection - taskView.agents.length - 1]
          if (workflow && ["running", "paused", "permission"].includes(workflow.status)) stopWorkflow(workflow)
          return
        }
      }
      if (expanded && (key.escape || character === "q")) return
      if (expanded) return
      if (cursor) return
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
        void actions.openSession(session.parentID).catch(() => undefined)
        return
      }
      if (key.leftArrow && !prompt && input.host && sessionID) {
        event.stopImmediatePropagation()
        openAgentView()
      }
    },
    { isActive: !dialogOpen && !modalOverlayActive },
  )

  const globalKeybindingProps = {
    screen,
    setScreen,
    showAllInTranscript,
    setShowAllInTranscript,
    messageCount: transcriptTargetID ? (taskMessages[transcriptTargetID]?.length ?? 0) : 0,
    virtualScrollActive,
    searchBarOpen: transcriptSearchOpen,
  }
  const terminalTitle = (
    <AnimatedTerminalTitle
      key="terminal-title"
      title={displaySessionTitle}
      busy={showBusySpinner || backgroundDialogTasks.some((task) => task.status === "running")}
      waiting={Boolean(permission || question || pendingSnapshot || (overlay && overlay !== "workflow" && overlay !== "backgroundTasks"))}
      disabled={titleDisabled}
    />
  )

  if (expanded && !dialogOpen) {
    // Claude Code's REPL only enters the alternate screen for its virtual transcript
    // path. In the external/non-fullscreen path it renders the same transcript
    // transcript inline, preserving native terminal scrollback.
    const transcriptScrollRef =
      isFullscreenEnvEnabled() && !disableVirtualScroll && !dumpMode
        ? transcriptRef
        : undefined
    const transcriptScrollable = (
      <>
        {viewedAgentTask ? <TeammateViewHeader task={viewedAgentTask} /> : null}
        {loading || (transcriptTargetID && !taskMessages[transcriptTargetID]) ? (
          <Box>
            <ClaudeSpinner />
            <Text> Loading conversations…</Text>
          </Box>
        ) : null}
        <Transcript
          key={viewingAgentID ?? "main"}
          screen="transcript"
          verbose={true}
          showAllInTranscript={showAllInTranscript}
          sessionID={viewingAgentID}
          agentPrompt={viewedAgentTask?.prompt}
          scrollRef={transcriptScrollRef}
          localOutputs={transcriptLocalOutputs}
          jumpRef={transcriptJumpRef}
          cursor={cursor}
          setCursor={setCursor}
          cursorNavRef={cursorNavRef}
          onSearchMatchesChange={(current, count) => {
            setTranscriptSearchCurrent(current)
            setTranscriptSearchCount(count)
          }}
          scanElement={scanElement}
          setPositions={setPositions}
          disableRenderCap={dumpMode}
        />
      </>
    )
    const transcriptBottom = cursor ? (
      <MessageActionsBar cursor={cursor} />
    ) : transcriptSearchOpen ? (
      <TranscriptSearchBar
        jumpRef={transcriptJumpRef}
        initialQuery=""
        count={transcriptSearchCount}
        current={transcriptSearchCurrent}
        onClose={(query) => {
          setTranscriptSearchQuery(transcriptSearchCount > 0 ? query : "")
          setTranscriptSearchOpen(false)
          if (!query) {
            setTranscriptSearchCount(0)
            setTranscriptSearchCurrent(0)
            transcriptJumpRef.current?.setSearchQuery("")
          }
        }}
        onCancel={() => {
          setTranscriptSearchOpen(false)
          transcriptJumpRef.current?.setSearchQuery("")
          transcriptJumpRef.current?.setSearchQuery(transcriptSearchQuery)
          setHighlight(transcriptSearchQuery)
        }}
        setHighlight={setHighlight}
      />
    ) : (
      <TranscriptModeFooter
        showAllInTranscript={showAllInTranscript}
        virtualScroll={Boolean(transcriptScrollRef)}
        suppressShowAll={dumpMode}
        status={transcriptEditorStatus || undefined}
        searchBadge={
          transcriptSearchQuery && transcriptSearchCount > 0
            ? { current: transcriptSearchCurrent, count: transcriptSearchCount }
            : undefined
        }
      />
    )
    const transcript = (
      <>
        {terminalTitle}
        <GlobalKeybindingHandlers {...globalKeybindingProps} />
        {transcriptScrollRef ? (
          <ScrollKeybindingHandler
            onCopied={notifySelectionCopied}
            scrollRef={transcriptRef}
            isActive
            isModal={!transcriptSearchOpen}
            onScroll={() => transcriptJumpRef.current?.disarmSearch()}
          />
        ) : null}
        <MessageActionsKeybindings handlers={messageActionHandlers} isActive={cursor !== null} />
        {transcriptScrollRef ? (
          <FullscreenLayout key="transcript" scrollRef={transcriptScrollRef} scrollable={transcriptScrollable} bottom={<Box flexDirection="column"><PromptInputNotifications position="above-input" />{transcriptBottom}</Box>} />
        ) : (
          <>
            {transcriptScrollable}
            <PromptInputNotifications position="above-input" />
            {transcriptBottom}
          </>
        )}
      </>
    )
    if (transcriptScrollRef) {
      return <SessionScreen mouseTracking={isMouseTrackingEnabled()}>{transcript}</SessionScreen>
    }
    return transcript
  }

  const permissionApproval =
    overlay !== "agentView" && focusedInputDialog === "permission" && permission ? (
    <PermissionDialog
      key={permission.id}
      request={permission}
      notifications={input.config.attention.enabled && input.config.attention.notifications}
      setStickyFooter={isFullscreenEnvEnabled() ? setPermissionStickyFooter : undefined}
    />
  ) : undefined
  const questionDialog =
    overlay !== "agentView" && focusedInputDialog === "question" && question ? (
    <QuestionDialog
      key={question.id}
      request={question}
      notifications={input.config.attention.enabled && input.config.attention.notifications}
    />
  ) : undefined
  const closeOverlay = () => {
    setOverlay(undefined)
    setWorkflowSaving(false)
    setMessageSelectorPreselect(undefined)
    setAddDirPath(undefined)
    setBtwQuestion(undefined)
    setIdeMode("connect")
    setMcpArgs(undefined)
    mcpStartup.current = false
    setWorkflowReturnTo("main")
    setSelectedWorkflowID(undefined)
    activeCommandRef.current = undefined
  }
  function openWorkflow(task: LocalWorkflowTask) {
    const index = taskView.workflows.findIndex(workflow => workflow.id === task.id)
    React.startTransition(() => {
      selectTask(undefined)
      setSelectedWorkflow(Math.max(0, index))
      setSelectedWorkflowID(task.id)
      setViewedWorkflowID(task.id)
      setWorkflowListing(false)
      setWorkflowReturnTo(overlay === "backgroundTasks" ? "backgroundTasks" : "main")
      setOverlay("workflow")
    })
  }
  function selectTask(value: number | undefined) {
    setTaskSelection(value)
    setFooterAgentID(value === undefined ? undefined : taskView.agents[value - 1]?.id)
    setFooterWorkflowID(value === undefined ? undefined : workflowRows[value - taskView.agents.length - 1]?.id)
  }
  const finishCommandOverlay: LocalJSXCommandOnDone = (message, options) => {
    const command = activeCommandRef.current
    if (message && options?.display !== "skip" && command?.name !== "effort" && overlay !== "effort") {
      addNotification({
        key: `immediate-${command?.name ?? overlay ?? "command"}`,
        text: message,
        priority: "immediate",
      })
    }
    // Claude suppresses only modal dismissal breadcrumbs in fullscreen.
    // Actual command output, including failures, must remain in the transcript.
    if (message && options?.display !== "skip" && command && !(isFullscreenEnvEnabled() && message.endsWith(" dismissed"))) {
      const position = command.position ?? commandPosition()
      const id = nextContextOutputID.current++
      void (async () => {
        const { LOCAL_COMMAND_STDOUT_TAG } = await import("../src-claude/constants/xml")
        const { createCommandInputMessage, formatCommandInputTags } = await import("../src-claude/utils/uiMessages")
        const { escapeXml } = await import("../src-claude/utils/xml")
        // Save confirmations contain literal paths; Markdown must not consume Windows backslashes.
        const output = command.name === "workflow" ? message.replace(/[\\`*_{}\[\]()#+.!|>-]/g, "\\$&") : message
        setLocalCommandOutputs((current) => [
          ...current,
          {
            id,
            messages: [
              createCommandInputMessage(formatCommandInputTags(command.name, options?.displayArgs ?? command.arguments)),
              createCommandInputMessage(`<${LOCAL_COMMAND_STDOUT_TAG}>${escapeXml(output)}</${LOCAL_COMMAND_STDOUT_TAG}>`),
            ],
          },
        ], position)
        repinTranscript()
      })()
    }
    closeOverlay()
  }
  const overlayError = captureTransientError(store)
  const overlayView =
    overlay === "goal" ? <GoalCommand args={goalArgs} onDone={(result) => {
      finishCommandOverlay(result.message, { display: "system" })
      setGoalRevision((value) => value + 1)
      if (result.shouldQuery && result.goal) void actions.send(buildContinuationPrompt(result.goal))
    }} /> : overlay === "backgroundTasks" ? (
      <BackgroundTasksDialog
        tasks={[...backgroundDialogTasks, ...taskView.agentHistory]}
        shells={shells}
        onStopShell={stopShell}
        readShellOutput={actions.readShellOutput}
        onDone={closeOverlay}
        onLoadAgent={loadBackgroundAgent}
        onForegroundAgent={(sessionID) => {
          closeOverlay()
          viewAgent(sessionID)
        }}
        onStopAgent={stopAgent}
        onStopWorkflow={stopWorkflow}
        onStopDream={stopDream}
        onOpenWorkflow={openWorkflow}
      />
    ) : overlay === "rewind" ? (
      <MessageSelector
        messages={currentSessionMessages()}
        preselectedMessage={messageSelectorPreselect}
        onPreRestore={() => {
          if (contextSessionID) void actions.abortSession(contextSessionID)
        }}
        onRestoreMessage={async (message) => {
          await actions.rewindSession(message.info.id, contextSessionID)
          setPrompt(userTextOf(message))
        }}
        onClose={closeOverlay}
      />
    ) : overlay === "agentView" ? (
      <React.Suspense fallback={null}>
        <AgentViewPanel
          commands={promptCommands}
          directory={input.directory ?? process.cwd()}
          initialSessionID={sessionID}
          onQuit={onExit}
          returnToSession={input.args.agentViewReturn
            ? input.args.agentViewReturn !== "shell"
            : !!sessionID && !input.args.agentView && !input.args.fromAgentView}
          onDone={async () => {
            const destination = input.args.agentViewReturn
            if (destination && destination !== "shell") {
              if (!input.navigateSession) throw new Error("This connection does not provide independent local session hosts")
              await input.navigateSession(destination.sessionID, destination.directory)
              closeOverlay()
              return
            }
            if (input.args.agentView || input.args.fromAgentView || destination === "shell") {
              onExit()
              return
            }
            if (sessionID && input.host)
              await input.host.connect(sessionID, session?.directory ?? input.directory ?? process.cwd())
            closeOverlay()
          }}
          onAttach={async (target) => {
            if (!input.navigateSession)
              throw new Error("This connection does not provide independent local session hosts")
            await input.navigateSession(target.sessionID, target.directory, true, undefined, undefined,
              input.args.agentViewReturn ?? (input.args.agentView || input.args.fromAgentView || !sessionID
                ? "shell"
                : { sessionID, directory: session?.directory ?? input.directory ?? process.cwd() }))
            closeOverlay()
          }}
        />
      </React.Suspense>
    ) : overlay === "workflow" ? (
      <WorkflowNavigationContext.Provider value={workflowNavigation}>
        <WorkflowPanel
          onListOpenChange={setWorkflowListing}
          onViewingWorkflowChange={setViewedWorkflowID}
          onSaveOpenChange={setWorkflowSaving}
          reservedCommandNames={reservedWorkflowCommandNames}
          onBackToBackgroundTasks={workflowReturnTo === "backgroundTasks" ? () => {
            setWorkflowReturnTo("main")
            setOverlay("backgroundTasks")
          } : undefined}
          selectedWorkflow={selectedWorkflow}
          selectedWorkflowID={selectedWorkflowID}
          onDone={(message, options) => {
            if (options?.display === "system") {
              activeCommandRef.current = { name: "workflow", arguments: "" }
              finishCommandOverlay(message, options)
              return
            }
            if (message) overlayError.set(message)
            closeOverlay()
          }}
        />
      </WorkflowNavigationContext.Provider>
    ) : overlay === "teams" ? (
      <ClaudeTeamsPanel
        teams={teams ?? []}
        sessions={taskSessions}
        loadError={teamsError}
        onDone={closeOverlay}
        onOpen={(id) => {
          closeOverlay()
          viewAgent(id)
        }}
        onStop={async (id) => {
          if (!(await actions.abortSession(id))) throw new Error("Failed to stop teammate")
        }}
      />
    ) : overlay ? (
      <React.Suspense fallback={null}><OverlayView
        overlay={overlay}
        close={closeOverlay}
        setPrompt={setPrompt}
        directory={input.directory ?? process.cwd()}
        configDirectory={configDirectory}
        hooksConfig={hooksConfig}
        permissionData={permissionData}
        settingsConfig={settingsConfig}
        outputStyles={outputStyles}
        mcpStatus={mcpStatus}
        mcpArgs={mcpArgs}
        mcpStartup={mcpStartup.current}
        mcpConfigDirectory={mcpConfigDirectory}
        ideMode={ideMode}
        keybindingWarnings={keybindingWarnings}
        teams={teams}
        sessionDiff={sessionDiff}
        exportData={exportData}
        copyData={copyData}
        btwQuestion={btwQuestion}
        pendingTagRemoval={pendingTagRemoval}
        onSetPendingTagRemoval={setPendingTagRemoval}
        onTagOutput={(text) => setLocalCommandOutputs((current) => [...current, { id: Date.now(), content: <SystemTextMessage text={text} /> }])}
        addDirPath={addDirPath}
        onValidateDirectory={actions.validateDirectory}
        onAddDirectory={actions.addDirectory}
        onResumeDone={finishCommandOverlay}
        onExportDone={finishCommandOverlay}
        onCopyDone={finishCommandOverlay}
        onIdeDone={finishCommandOverlay}
        onStatsDone={finishCommandOverlay}
        onHooksDone={finishCommandOverlay}
        onConfigDone={finishCommandOverlay}
        onPermissionsDone={finishCommandOverlay}
        onMcpDone={finishCommandOverlay}
        onSyntaxHighlightingChange={input.saveSyntaxHighlightingDisabled}
        helpCommands={promptCommands}
        version={input.version}
      /></React.Suspense>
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
  const modal = !permissionApproval && !questionDialog ? snapshotView ?? overlayView : undefined
  const workflowFullscreen = overlay === "workflow" && !workflowSaving && !workflowListing

  if (overlay === "agentView" && !permissionApproval && !questionDialog) {
    return (
      <SessionScreen mouseTracking={isMouseTrackingEnabled()}>
        {terminalTitle}
        <Box width="100%" height="100%" flexDirection="column" overflow="hidden" opaque>
          {overlayView}
        </Box>
      </SessionScreen>
    )
  }

  if (workflowFullscreen && !permissionApproval && !questionDialog) {
    return (
      <SessionScreen mouseTracking={isMouseTrackingEnabled()}>
        {terminalTitle}
        <Box width="100%" height="100%" paddingX={2} paddingY={1} flexDirection="column" overflow="hidden" opaque>
          {overlayView}
        </Box>
      </SessionScreen>
    )
  }

  const mainTranscript = (
    <>
    {loading || (sessionID && !taskMessages[sessionID]) ? <Box><ClaudeSpinner /><Text> Loading conversation...</Text></Box> : null}
    <Transcript
      key={viewingAgentID ?? "main"}
      version={input.version}
      directory={input.directory}
      webUrl={input.startup ? undefined : webUrl({ ...input, directory: session?.directory ?? input.directory ?? process.cwd() }, sessionID)}
      hideLogo={Boolean(viewingAgentID)}
      screen="prompt"
      verbose={false}
      sessionID={viewingAgentID}
      agentPrompt={viewedAgentTask?.prompt}
      scrollRef={isFullscreenEnvEnabled() ? transcriptRef : undefined}
      localOutputs={transcriptLocalOutputs}
      dividerIndex={viewedAgentTask ? null : dividerIndex}
      onUnseenMessageCountChange={setNewMessageCount}
      trackStickyPrompt={isFullscreenEnvEnabled() ? true : undefined}
      cursor={cursor}
      setCursor={setCursor}
      cursorNavRef={cursorNavRef}
    />
    {!viewingAgentID && !overlay && pendingSubmissions.filter(pending => !pending.targetSessionID && pending.delivery === "steer" &&
      !taskMessages[sessionID ?? ""]?.some(message => message.info.id === pending.submission.id)).map(pending => (
      <UserTextMessage key={pending.submission.id} param={{ text: pending.text, type: "text" }} addMargin={true} verbose={false} />
    ))}
    </>
  )
  const mainBottom = (
    <>
      <TaskBackgroundKeybinding
        active={foregroundTask && !dialogOpen && !modalOverlayActive}
        onBackground={backgroundTasks}
      />
      {startupError || submissionFailed ? (
        <Box paddingX={2}><Text color="error">{startupError ?? "Prompt was not confirmed. Press Enter with an empty prompt to retry."}</Text></Box>
      ) : null}
      {error ? (
              <Box paddingX={2} height={1} overflow="hidden">
                <Text color="error" wrap="truncate-end">
                  {error}
                </Text>
              </Box>
            ) : null}
      {showBusySpinner || visibleCompactionCompletion ? (
              <Box paddingX={viewingAgentID ? 2 : 0}>
                <BusySpinner
                  key={viewingAgentID ?? sessionID}
                  mode={spinnerMode}
                  showTodos={showTodos}
                  showTeammateTree={expandedTaskView === "teammates"}
                  loadingStartTimeRef={loadingStartTimeRef}
                  sessionID={viewingAgentID}
                  completion={visibleCompactionCompletion}
                  onCompactComplete={() => {
                    const target = viewingAgentID ?? sessionID
                    if (!target || !visibleCompactionCompletion) return
                    store.setState((state) => {
                      if (state.compactionCompletion?.[target] !== visibleCompactionCompletion) return state
                      return { ...state, compactionCompletion: {
                        ...state.compactionCompletion,
                        [target]: { ...visibleCompactionCompletion, dismissed: true },
                      } }
                    })
                  }}
                  teammateTasks={taskView.agents}
                  viewingAgentTaskID={viewingAgentID}
                />
              </Box>
            ) : null}
      {!showBusySpinner && !visibleCompactionCompletion && showTodos && (todos?.length || nativeTasks?.length) ? (
              <Box
                width="100%"
                flexDirection="column"
                flexShrink={1}
                maxHeight={Math.max(3, Math.floor(rows / 2) - 7)}
                overflow="hidden"
              >
                <TodoList key={viewingAgentID ?? session?.id} tasks={todos} nativeTasks={nativeTasks} isStandalone />
              </Box>
            ) : null}
      {cursor ? (
      <MessageActionsBar cursor={cursor} />
    ) : (
        <Box flexShrink={0} width="100%">
        <PromptInput
          value={prompt}
          active={taskSelection === undefined}
          starting={startupPending}
          busy={viewedAgentTask ? viewedAgentTask.status === "running" : busy}
          viewingAgentName={viewedAgentTask?.name}
          viewingAgentTitle={viewedAgentTask?.description}
          commands={promptCommands}
          commandHandlers={commandHandlers}
          header={<>
            <GoalStatus key={viewingAgentID ?? sessionID ?? "none"} sessionID={viewingAgentID ?? sessionID} busy={busy} revision={goalRevision} />
            <PromptModelStatus sessionID={viewingAgentID} input={input} />
          </>}
          footer={
            <>
              <StatusLine
                    key={viewingAgentID ?? "main"}
                    sessionID={viewingAgentID}
                    contextReport={savedTranscriptOutputs.findLast(output => output.contextEstimate)?.contextEstimate}
                    suppressHint={prompt.length > 0}
                    backgroundTasks={statusTasks}
                    tasksSelected={taskSelection === -1}
                    showTodos={showTodos}
                    onOpenTasks={() => {
                      selectTask(undefined)
                      setOverlay("backgroundTasks")
                    }}
                    onOpenAgent={viewAgent}
                    onOpenAgentView={input.host && sessionID ? openAgentView : undefined}
                  />
              <Box paddingX={2} justifyContent="flex-end" width="100%">
                    <PromptInputNotifications />
                  </Box>
              <CustomStatusLine
                    key={`custom:${viewingAgentID ?? "main"}`}
                    sessionID={viewingAgentID}
                    directory={input.directory ?? process.cwd()}
                    version={input.version ?? ""}
                    vimMode={editorMode === "vim" ? vimMode : undefined}
                  />
              <CoordinatorTaskPanel
                tasks={taskView.agents}
                selectedIndex={taskSelection !== undefined && taskSelection >= 0 ? taskSelection : undefined}
                viewingAgentTaskID={viewingAgentID}
                onViewMain={viewMain}
                onViewAgent={viewAgent}
                collapsedIDs={collapsedTeammates}
                onExpandIdle={() => setExpandedIdleTeammates(true)}
              />
              <WorkflowStatusRows
                    tasks={workflowRows}
                    selectedID={footerWorkflowID}
                    onOpen={openWorkflow}
                  />
            </>
          }
          searchFiles={actions.searchFiles}
          history={promptHistory}
          onChange={(value) => {
                setPrompt(value)
                selectTask(undefined)
              }}
          onSubmit={(value, delivery = "steer") => {
                repinTranscript()
                setScreen("prompt")
                setShowAllInTranscript(false)
                setPrompt("")
                sendPrompt(value, delivery)
              }}
          onExit={() => {
            if (viewingAgentID) {
                  if (viewedAgentTask?.status === "running") {
                    void interruptSession(viewingAgentID)
                    return
                  }
                  viewMain()
                  return
                }
            if (busy) {
                  void interruptSession(sessionID)
                  return
                }
            exit()
          }}
          onInterrupt={() => {
                if (startupPending) {
                  actions.cancelStartup()
                  return
                }
                void interruptSession(viewingAgentID ?? sessionID)
              }}
          onMessageActionsEnter={enterMessageActions}
          onCyclePermissionMode={() => actions.cyclePermissionMode(viewingAgentID)}
          vimEnabled={editorMode === "vim"}
          onVimModeChange={setVimMode}
          promptBorderColor={sessionPromptColor(viewedSession?.metadata) ?? (viewedAgentTask ? "cyan_FOR_SUBAGENTS_ONLY" : "promptBorder")}
          onDownFromEmpty={() => {
                if (hasTaskSelection) selectTask(minTaskSelection)
              }}
          hasSuppressedDialogs={hasSuppressedDialogs}
        />
        </Box>
      )}
    </>
  )

  if (isFullscreenEnvEnabled()) {
    return (
      <SessionScreen mouseTracking={isMouseTrackingEnabled()}>
        {terminalTitle}
        <GlobalKeybindingHandlers {...globalKeybindingProps} />
        <ScrollKeybindingHandler
          onCopied={notifySelectionCopied}
          scrollRef={transcriptRef}
          isActive={overlay !== "mcp" && overlay !== "backgroundTasks" && (Boolean(questionDialog || modal) || !focusedInputDialog || focusedInputDialog === "permission")}
          wheelOnly={Boolean(questionDialog)}
          onScroll={trackTranscriptScroll}
        />
        <MessageActionsKeybindings handlers={messageActionHandlers} isActive={cursor !== null && !dialogOpen} />
        <FullscreenLayout
          key="prompt"
          expandedBottom={showTodos || expandedTaskView === "teammates"}
          scrollRef={transcriptRef}
          dividerYRef={dividerYRef}
          hidePill={Boolean(viewedAgentTask)}
          hideSticky={Boolean(viewedAgentTask)}
          newMessageCount={newMessageCount}
          onPillClick={() => {
            setCursor(null)
            jumpToNew(transcriptRef.current)
          }}
          scrollable={
            <>
              {viewedAgentTask ? <TeammateViewHeader task={viewedAgentTask} /> : null}
              {mainTranscript}
            </>
          }
          preserveFooterHeight={Boolean(questionDialog || modal)}
          bottom={questionDialog ? null : permissionApproval ? permissionStickyFooter : modal ? null : mainBottom}
          overlay={permissionApproval}
          modal={questionDialog || modal ? (
            <ModalContext value={{ rows: rows - 3, columns: columns - 4, scrollRef: null }}>
              {questionDialog ?? modal}
            </ModalContext>
          ) : undefined}
        />
      </SessionScreen>
    )
  }

  return (
    <>
      {terminalTitle}
      <GlobalKeybindingHandlers {...globalKeybindingProps} />
      <MessageActionsKeybindings handlers={messageActionHandlers} isActive={cursor !== null && !dialogOpen} />
      {viewedAgentTask ? <TeammateViewHeader task={viewedAgentTask} /> : null}
      {mainTranscript}
      {permissionApproval}
      {modal}
      {questionDialog ?? (permissionApproval || modal ? null : mainBottom)}
    </>
  )
}

// Mount before PromptInput: a parent hook runs after the child's readline
// handler and would move the cursor as well as backgrounding the task.
function TaskBackgroundKeybinding(props: { active: boolean; onBackground: () => void }) {
  useKeybinding("task:background", props.onBackground, { context: "Task", isActive: props.active })
  return null
}

function TranscriptModeFooter({
  showAllInTranscript,
  virtualScroll,
  searchBadge,
  suppressShowAll = false,
  status,
}: {
  showAllInTranscript: boolean
  virtualScroll: boolean
  searchBadge?: { current: number; count: number }
  suppressShowAll?: boolean
  status?: string
}): React.ReactNode {
  const toggleShortcut = useShortcutDisplay("app:toggleTranscript", "Global", "ctrl+o")
  const showAllShortcut = useShortcutDisplay("transcript:toggleShowAll", "Transcript", "ctrl+e")
  return (
    <Box
      noSelect
      alignItems="center"
      alignSelf="center"
      borderTopDimColor
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderStyle="single"
      marginTop={1}
      paddingLeft={2}
      width="100%"
    >
      <Text dimColor>
        Showing detailed transcript · {toggleShortcut} to toggle
        {searchBadge
          ? " · n/N to navigate"
          : virtualScroll
            ? ` · ${figures.arrowUp}${figures.arrowDown} scroll · home/end top/bottom`
            : suppressShowAll
              ? ""
              : ` · ${showAllShortcut} to ${showAllInTranscript ? "collapse" : "show all"}`}
      </Text>
      {status ? (
        <>
          <Box flexGrow={1} />
          <Text>{status} </Text>
        </>
      ) : searchBadge ? (
        <>
          <Box flexGrow={1} />
          <Text dimColor>
            {searchBadge.current}/{searchBadge.count}
            {"  "}
          </Text>
        </>
      ) : null}
    </Box>
  )
}

function TranscriptSearchBar({
  jumpRef,
  count,
  current,
  onClose,
  onCancel,
  setHighlight,
  initialQuery,
}: {
  jumpRef: React.RefObject<JumpHandle | null>
  count: number
  current: number
  onClose: (lastQuery: string) => void
  onCancel: () => void
  setHighlight: (query: string) => void
  initialQuery: string
}): React.ReactNode {
  const { query, cursorOffset } = useSearchInput({
    isActive: true,
    initialQuery,
    onExit: () => onClose(query),
    onCancel,
  })
  const [indexStatus, setIndexStatus] = React.useState<"building" | { ms: number } | null>("building")
  React.useEffect(() => {
    let alive = true
    const warm = jumpRef.current?.warmSearchIndex
    if (!warm) {
      setIndexStatus(null)
      return
    }
    setIndexStatus("building")
    warm().then((ms) => {
      if (!alive) return
      if (ms < 20) {
        setIndexStatus(null)
      } else {
        setIndexStatus({ ms })
        setTimeout(() => alive && setIndexStatus(null), 2_000)
      }
    })
    return () => {
      alive = false
    }
  }, [])
  const warmDone = indexStatus !== "building"
  useEffect(() => {
    if (!warmDone) return
    jumpRef.current?.setSearchQuery(query)
    setHighlight(query)
  }, [query, setHighlight, warmDone])
  const offset = cursorOffset
  const cursorChar = offset < query.length ? query[offset] : " "
  return (
    <Box
      borderTopDimColor
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderStyle="single"
      marginTop={1}
      paddingLeft={2}
      width="100%"
      noSelect
    >
      <Text>/</Text>
      <Text>{query.slice(0, offset)}</Text>
      <Text inverse>{cursorChar}</Text>
      {offset < query.length && <Text>{query.slice(offset + 1)}</Text>}
      <Box flexGrow={1} />
      {indexStatus === "building" ? (
        <Text dimColor>indexing… </Text>
      ) : indexStatus ? (
        <Text dimColor>indexed in {indexStatus.ms}ms </Text>
      ) : count === 0 && query ? (
        <Text color="error">no matches </Text>
      ) : count > 0 ? (
        <Text dimColor>
          {current}/{count}
          {"  "}
        </Text>
      ) : null}
    </Box>
  )
}

export const PromptModelStatus = React.memo(function PromptModelStatus({ sessionID, input }: { sessionID?: string; input?: TuiInput }) {
  const { columns } = useTerminalSize()
  const session = useAppState(selectSession)
  const model = useAppState(selectModel)
  const variant = useAppState(selectVariant)
  const providers = useAppState((state) => state.providers)
  const copying = useAppState((state) => state.notifications.current?.key === "selection-copied")
  const effort = displayedEffort(model, variant, providers.find(provider => provider.id === model?.providerID)?.options)
  if (copying) return <PromptInputNotifications position="above-input" />
  if (sessionID || session?.parentID) return null
  const label = <Text wrap="truncate">{model?.model.name ?? "No model"}{effort ? <Text dimColor> · {effort}</Text> : null}</Text>
  return <Box height={1} width={columns} justifyContent="flex-end" paddingRight={2} overflow="hidden">
    {input ? <WebConnectionStatus input={input} sessionID={session?.id}>{label}</WebConnectionStatus> : label}
  </Box>
})

function StatusLineInner({
  sessionID,
  contextReport,
  suppressHint = false,
  backgroundTasks = [],
  tasksSelected = false,
  showTodos = false,
  onOpenTasks = () => {},
  onOpenAgent = () => {},
  onOpenAgentView,
}: {
  sessionID?: string
  suppressHint?: boolean
  contextReport?: TranscriptLocalOutput["contextEstimate"]
  backgroundTasks?: BackgroundTask[]
  tasksSelected?: boolean
  showTodos?: boolean
  onOpenTasks?: () => void
  onOpenAgent?: (taskID: string) => void
  onOpenAgentView?: () => void
}) {
  const { columns } = useTerminalSize()
  const session = useAppState((state) => sessionID ? state.sessions.find((candidate) => candidate.id === sessionID) : selectSession(state))
  const model = useAppState((state) => selectSessionModel(state, sessionID))
  const permissionMode = useAppState((state) => selectSessionPermissionMode(state, sessionID))
  const pendingPermissionMode = useAppState((state) => state.permissionModePending?.[sessionID ?? state.sessionID ?? ""])
  const contextMessage = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    return contextUsageMessage(target ? (state.messages[target] ?? []) : [])
  })
  const estimated = contextMessage?.contextSummary !== undefined ||
    (contextMessage?.info.role === "assistant" && Boolean(contextMessage.info.summary))
  const contextEstimate = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    const messages = target ? (state.messages[target] ?? []) : []
    const boundary = contextUsageMessage(messages)
    if (!boundary || boundary.contextTokenEstimate ||
      (boundary.contextSummary === undefined && !(boundary.info.role === "assistant" && boundary.info.summary))) return 0
    const cached = target ? state.contextEstimates?.[target] : undefined
    return cached?.messageID === boundary.info.id ? cached.tokens : estimateContextMessages(messages)
  })
  const report = !contextMessage && contextReport && model && contextReport.providerID === model.providerID &&
    contextReport.modelID === model.modelID && contextReport.limit === model.model.limit.context ? contextReport : undefined
  const used = estimated ? (contextMessage?.contextTokenEstimate?.after ?? contextEstimate)
    : contextMessage?.info.role === "assistant"
      ? contextMessage.info.tokens.input + contextMessage.info.tokens.cache.read + contextMessage.info.tokens.cache.write : report?.tokens
  const previousModel = contextMessage?.info.role === "assistant" && model &&
    (contextMessage.info.modelID !== model.modelID || contextMessage.info.providerID !== model.providerID)
  const busy = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    const status = target ? state.status?.[target] : undefined
    const compaction = selectVisibleCompaction(state, target)
    if (target && state.inactiveSessions?.[target] && !compaction && status?.type !== "busy" && status?.type !== "retry") return false
    return status?.type === "busy" ||
      status?.type === "retry" ||
      Boolean(target && state.liveActivity?.[target]) ||
      Boolean(target && state.pendingInputs[target]?.length) ||
      Boolean(compaction)
  })
  const hasTaskItems = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    return target ? (state.todos?.[target]?.length ?? 0) + (state.taskLists?.[target]?.tasks.length ?? 0) > 0 : false
  })
  const child = Boolean(sessionID || session?.parentID)
  const mode = permissionModeDisplay[pendingPermissionMode ?? permissionMode]
  const hasBackgroundTasks = backgroundTasks.length > 0
  const primaryItemCount = 1 + (hasBackgroundTasks ? 1 : 0)
  const shouldShowModeHint = child || primaryItemCount < 2 || backgroundTasks.some(task => task.type === "local_workflow")
  const modePart = (
    <Text color={mode.color}>
      {mode.symbol ? `${mode.symbol} ` : ""}
      {mode.title.toLowerCase()} on
      {shouldShowModeHint && !suppressHint ? (
        <Text dimColor>
          {" "}
          <KeyboardShortcutHint shortcut="shift+tab" action="cycle" parens />
        </Text>
      ) : null}
    </Text>
  )
  const agentCount = backgroundTasks.filter(task => task.type === "local_agent").length
  const tasksPart = child && agentCount > 0 ? (
    <Box onClick={() => onOpenTasks()}><Text dimColor>← {agentCount} agent{agentCount === 1 ? "" : "s"}</Text></Box>
  ) : hasBackgroundTasks ? (
    <BackgroundTaskStatus
      tasks={backgroundTasks}
      selected={tasksSelected}
      onOpenDialog={(taskID) => taskID ? onOpenAgent(taskID) : onOpenTasks()}
    />
  ) : !child && session && onOpenAgentView ? (
    <Box onClick={onOpenAgentView}><Text dimColor>← 1 agent</Text></Box>
  ) : null
  const parts = [
    ...(!sessionID && session?.parentID && !suppressHint
      ? [
          <Text dimColor key="parent-session">
            @{session.agent ?? session.title.match(/@([\w-]+)/)?.[1] ?? "agent"} ·{" "}
            <KeyboardShortcutHint shortcut="←" action="return" />
          </Text>,
        ]
      : []),
    ...(busy && !suppressHint ? [
      <Text dimColor key="esc"><KeyboardShortcutHint shortcut="esc" action="interrupt" /></Text>,
    ] : []),
    ...(hasTaskItems && !suppressHint ? [
      <Text dimColor key="todos"><KeyboardShortcutHint shortcut="ctrl+t" action={showTodos ? "hide tasks" : "show tasks"} /></Text>,
    ] : []),
  ]
  if (parts.length === 0 && !tasksPart && !modePart && !suppressHint) {
    parts.push(<Text dimColor key="shortcuts-hint">? for shortcuts</Text>)
  }
  if (hasBackgroundTasks && tasksPart && !suppressHint) {
    parts.push(
      <Text dimColor key="manage-tasks">
        {tasksSelected
          ? <KeyboardShortcutHint shortcut="Enter" action="view tasks" />
          : <KeyboardShortcutHint shortcut="↓" action="manage" />}
      </Text>,
    )
  }
  return (
    <Box height={1} flexShrink={0} width={columns} paddingLeft={2} paddingRight={child ? 2 : 0} gap={1}>
      <Box height={1} flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        {modePart ? (
          <Box flexShrink={0}>
            {modePart}
            {(tasksPart || parts.length > 0) ? <Text dimColor> · </Text> : null}
          </Box>
        ) : null}
        {tasksPart ? (
          <Box flexShrink={0}>
            {tasksPart}
            {parts.length > 0 ? <Text dimColor> · </Text> : null}
          </Box>
        ) : null}
        {parts.length > 0 ? <Text wrap="truncate"><Byline>{parts}</Byline></Text> : <Text> </Text>}
      </Box>
      {!child && <ContextProgress used={used} limit={model?.model.limit.context ?? 0} estimated={estimated || Boolean(previousModel) || Boolean(report)} localBudget={model?.model.contextInfo?.source === "fallback"} />}
    </Box>
  )
}

export const StatusLine = React.memo(StatusLineInner)

const CustomStatusLine = React.memo(function CustomStatusLine({
  sessionID,
  directory,
  version,
  vimMode,
}: {
  sessionID?: string
  directory: string
  version: string
  vimMode?: "INSERT" | "NORMAL"
}) {
  const { rows } = useTerminalSize()
  const actions = useAppActions()
  const store = useAppStateStore()
  const permissionMode = useAppState((state) => selectSessionPermissionMode(state, sessionID))
  const contextUsageKey = useAppState((state) => {
    const target = sessionID ?? state.sessionID
    const message = contextUsageMessage(target ? (state.messages[target] ?? []) : [])
    if (!message || message.info.role !== "assistant") return ""
    if (message.contextSummary !== undefined || message.info.summary) return message.info.id
    return `${message.info.id}:${message.info.tokens.input}:${message.info.tokens.output}:${message.info.tokens.cache.read}:${message.info.tokens.cache.write}`
  })
  const modelKey = useAppState((state) => {
    const selected = selectSessionModel(state, sessionID)
    const variant = sessionID && sessionID !== state.sessionID
      ? state.sessions.find((candidate) => candidate.id === sessionID)?.model?.variant
      : selectVariant(state)
    return JSON.stringify([selected?.providerID, selected?.modelID, selected?.model.name, variant,
      selected?.model.limit.context, selected?.model.contextInfo?.source])
  })
  const [output, setOutput] = useState<{ configured: boolean; text?: string; padding?: number }>({
    configured: false,
  })
  const vimModeRef = useRef(vimMode)
  vimModeRef.current = vimMode
  const abortControllerRef = useRef<AbortController | undefined>(undefined)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const doUpdate = useCallback(async () => {
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    const state = store.getState()
    const targetSessionID = sessionID ?? state.sessionID
    const session = targetSessionID
      ? state.sessions.find((candidate) => candidate.id === targetSessionID)
      : selectSession(state)
    const messages = targetSessionID ? (state.messages[targetSessionID] ?? []) : []
    const assistants = messages.filter((message) => message.info.role === "assistant")
    const latest = contextUsageMessage(messages)
    const selected = selectSessionModel(state, sessionID)
    const usage = latest?.info.role === "assistant" && latest.contextSummary === undefined && !latest.info.summary
      ? {
          input_tokens: latest.info.tokens.input,
          output_tokens: latest.info.tokens.output,
          cache_creation_input_tokens: latest.info.tokens.cache.write,
          cache_read_input_tokens: latest.info.tokens.cache.read,
        }
      : null
    const usedTokens = usage
      ? usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
      : 0
    const contextWindowSize = selected?.model.limit.context ?? 0
    const usedPercentage = usage && contextWindowSize > 0
      ? Math.min(100, Math.max(0, Math.round((usedTokens / contextWindowSize) * 100)))
      : null
    const config = await actions.getConfig().catch(() => undefined)
    if (controller.signal.aborted) return
    const configuredOutputStyle =
      config && typeof config === "object" && !Array.isArray(config)
        ? (config as { outputStyle?: unknown; output_style?: unknown }).outputStyle ??
          (config as { outputStyle?: unknown; output_style?: unknown }).output_style
        : undefined
    const total = assistants.reduce(
      (result, message) => {
        if (message.info.role !== "assistant") return result
        if (!("usageKnown" in message.info) || message.info.usageKnown !== false) {
          result.input += message.info.tokens.input
          result.output += message.info.tokens.output
        }
        if (!("costKnown" in message.info) || message.info.costKnown !== false) result.cost += message.info.cost
        result.apiDuration += Math.max(0, (message.info.time.completed ?? message.info.time.created) - message.info.time.created)
        return result
      },
      { input: 0, output: 0, cost: 0, apiDuration: 0 },
    )
    const currentDirectory = session?.directory ?? directory
    const input: Record<string, unknown> = {
      session_id: targetSessionID ?? "",
      transcript_path: session?.path ?? "",
      cwd: currentDirectory,
      // Read the live snapshot while keeping this callback stable for debouncing.
      permission_mode: selectSessionPermissionMode(state, sessionID),
      model: {
        id: selected?.model.id ?? "",
        display_name: selected?.model.name ?? "",
      },
      workspace: {
        current_dir: currentDirectory,
        project_dir: session?.directory ?? directory,
        added_dirs: [],
      },
      version,
      output_style: {
        name: typeof configuredOutputStyle === "string" ? configuredOutputStyle : "default",
      },
      cost: {
        total_cost_usd: total.cost,
        total_duration_ms: session ? Math.max(0, session.time.updated - session.time.created) : 0,
        total_api_duration_ms: total.apiDuration,
        total_lines_added: session?.summary?.additions ?? 0,
        total_lines_removed: session?.summary?.deletions ?? 0,
      },
      context_window: {
        total_input_tokens: total.input,
        total_output_tokens: total.output,
        context_window_size: contextWindowSize,
        current_usage: usage,
        used_percentage: usedPercentage,
        remaining_percentage: usedPercentage === null ? null : 100 - usedPercentage,
      },
      exceeds_200k_tokens: usedTokens > 200_000,
      ...(session?.title ? { session_name: session.title } : {}),
      ...(vimModeRef.current ? { vim: { mode: vimModeRef.current } } : {}),
      ...(session?.agent ? { agent: { name: session.agent } } : {}),
    }
    const next = await actions.renderStatusLine(input, controller.signal).catch(() => undefined)
    if (controller.signal.aborted || !next) return
    setOutput((current) =>
      current.configured === next.configured && current.text === next.text && current.padding === next.padding
        ? current
        : next,
    )
  }, [actions, directory, sessionID, store, version])

  const scheduleUpdate = useCallback(() => {
    if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current)
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined
      void doUpdate()
    }, 300)
  }, [doUpdate])

  const firstTrigger = useRef(true)
  useEffect(() => {
    if (firstTrigger.current) {
      firstTrigger.current = false
      return
    }
    scheduleUpdate()
  }, [contextUsageKey, modelKey, permissionMode, scheduleUpdate, vimMode])
  useEffect(() => {
    void doUpdate()
    return () => {
      abortControllerRef.current?.abort()
      if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current)
    }
  }, [doUpdate])

  if (isFullscreenEnvEnabled() && rows < 24) return null
  if (!output.configured) return null
  return (
    <Box paddingX={output.padding ?? 0} gap={2} height={1} overflow="hidden">
      {output.text ? (
        <Text dimColor wrap="truncate">
          <Ansi>{output.text}</Ansi>
        </Text>
      ) : isFullscreenEnvEnabled() ? (
        <Text> </Text>
      ) : null}
    </Box>
  )
})

function OverlayView({
  overlay,
  close,
  setPrompt,
  directory,
  configDirectory,
  hooksConfig,
  permissionData,
  settingsConfig,
  outputStyles,
  mcpStatus,
  mcpArgs,
  mcpStartup,
  mcpConfigDirectory,
  ideMode,
  keybindingWarnings,
  teams,
  sessionDiff,
  exportData,
  copyData,
  btwQuestion,
  pendingTagRemoval,
  onSetPendingTagRemoval,
  onTagOutput,
  addDirPath,
  onValidateDirectory,
  onAddDirectory,
  onResumeDone,
  onExportDone,
  onCopyDone,
  onIdeDone,
  onStatsDone,
  onHooksDone,
  onConfigDone,
  onPermissionsDone,
  onMcpDone,
  onSyntaxHighlightingChange,
  helpCommands,
  version,
}: {
  overlay: Overlay | "goal"
  close: () => void
  setPrompt: (value: string) => void
  directory: string
  configDirectory: string
  hooksConfig: ConfigData | undefined
  permissionData: ClaudePermissionData | undefined
  settingsConfig: { project: Record<string, unknown>; global: Record<string, unknown> } | undefined
  outputStyles: readonly import("@stodex-ai/sdk/v2").ConfigOutputStyleInfo[]
  mcpStatus: Record<string, { status: string; error?: string }> | undefined
  mcpArgs: string | undefined
  mcpStartup: boolean
  mcpConfigDirectory: string | undefined
  ideMode: "connect" | "open"
  keybindingWarnings: KeybindingWarning[]
  teams: import("./state").TeamInfo[] | undefined
  sessionDiff: import("@stodex-ai/sdk/v2").SnapshotFileDiff[] | undefined
  exportData: { content: string; defaultFilename: string } | undefined
  copyData: { text: string; age: number } | undefined
  btwQuestion: string | undefined
  pendingTagRemoval: string | undefined
  onSetPendingTagRemoval: (value: string | undefined) => void
  onTagOutput: (text: string) => void
  addDirPath: string | undefined
  onValidateDirectory: (directory: string) => Promise<string>
  onAddDirectory: (directory: string, remember?: boolean) => Promise<{ absolute: string; saved: boolean; saveError?: string }>
  onResumeDone: (message?: string) => void
  onExportDone: (message: string) => void
  onCopyDone: (message: string) => void
  onIdeDone: (message?: string) => void
  onStatsDone: (message?: string) => void
  onHooksDone: (message?: string) => void
  onConfigDone: (message?: string) => void
  onPermissionsDone: (message?: string) => void
  onMcpDone: (message?: string) => void
  onSyntaxHighlightingChange?: (disabled: boolean) => void
  helpCommands: StodexCommand[]
  version?: string
}) {
  const actions = useAppActions()
  const models = useAppState((state) => state.models)
  const providers = useAppState((state) => state.providers)
  const sessions = useAppState((state) => state.sessions)
  const commands = useAppState((state) => state.commands)
  const skills = useAppState((state) => state.skills)
  const agents = useAppState((state) => state.agents)
  const session = useAppState(selectSession)
  const model = useAppState(selectModel)
  const permissionMode = useAppState((state) => state.permissionMode)
  const variant = useAppState(selectVariant)
  if (overlay === "btw") {
    return btwQuestion ? <ClaudeBtwPanel question={btwQuestion} ask={actions.sideQuestion} onDone={close} /> : null
  }
  if (overlay === "help") {
    return <ClaudeHelpPanel commands={helpCommands} version={version} onDone={close} />
  }
  if (overlay === "hooks") {
    return hooksConfig && mcpConfigDirectory ? (
      <ClaudeHooksPanel
        config={hooksConfig}
        configDirectory={mcpConfigDirectory}
        directory={directory}
        onDone={onHooksDone}
      />
    ) : null
  }
  if (overlay === "permissions") {
    return permissionData ? (
      <ClaudePermissionsPanel
        project={permissionData.project}
        global={permissionData.global}
        saved={permissionData.saved}
        onRemoveSaved={async (id) => {
          await actions.removeSavedPermission(id)
        }}
        onUpdateConfig={actions.updateConfig}
        onDone={onPermissionsDone}
      />
    ) : null
  }
  if (overlay === "config") {
    return settingsConfig ? (
      <ClaudeConfigPanel
        config={settingsConfig}
        outputStyles={outputStyles}
        models={models}
        agents={agents}
        onUpdate={actions.updateConfig}
        onRefresh={actions.getSettingsConfig}
        onDone={onConfigDone}
      />
    ) : null
  }
  if (overlay === "mcp") {
    const { McpPanel } = require("./mcp-panel") as typeof import("./mcp-panel")
    return <McpPanel args={mcpArgs} startup={mcpStartup} directory={directory} onDone={onMcpDone} />
  }
  if (overlay === "status") {
    return settingsConfig ? (
      <ClaudeStatusPanel
        config={settingsConfig}
        outputStyles={outputStyles}
        models={models}
        sessionID={session?.id}
        sessionTitle={session?.title}
        directory={directory}
        version={version}
        model={model?.model.name}
        mcp={mcpStatus ?? {}}
        onUpdate={actions.updateConfig}
        onDone={onConfigDone}
      />
    ) : null
  }
  if (overlay === "doctor") {
    return <ClaudeDoctorPanel
      configDirectory={configDirectory}
      directory={directory}
      keybindingWarnings={keybindingWarnings}
      onDone={close}
    />
  }
  if (overlay === "ide") {
    return <ClaudeIdePanel
      configDirectory={configDirectory}
      directory={directory}
      mode={ideMode}
      onDone={onIdeDone}
    />
  }
  if (overlay === "plugin") {
    return settingsConfig ? (
      <ClaudePluginPanel
        config={settingsConfig}
        onUpdate={actions.updateConfig}
        onRefresh={actions.getSettingsConfig}
        onDone={close}
      />
    ) : null
  }
  if (overlay === "diff") {
    return sessionDiff ? <ClaudeDiffPanel files={sessionDiff} onDone={close} /> : null
  }
  if (overlay === "stats") {
    return <ClaudeStatsPanel loadHistory={actions.getInsightsHistory} onDone={onStatsDone} />
  }
  if (overlay === "export") {
    return exportData ? <ClaudeExportPanel data={exportData} directory={directory} onDone={onExportDone} /> : null
  }
  if (overlay === "addDir") {
    return <ClaudeAddDirPanel directory={directory} directoryPath={addDirPath} onValidate={onValidateDirectory} onAdd={onAddDirectory} onDone={onExportDone} />
  }
  if (overlay === "copy") {
    return copyData ? (
      <ClaudeCopyPanel
        text={copyData.text}
        onSavePreference={() => actions.updateConfig("global", { copyFullResponse: true })}
        onDone={onCopyDone}
      />
    ) : null
  }
  if (overlay === "tag-confirm") {
    const tag = pendingTagRemoval
    if (!tag) return null
    return (
      <Dialog
        title="Remove tag?"
        subtitle={`Current tag: #${tag}`}
        color="warning"
        onCancel={() => {
          onSetPendingTagRemoval(undefined)
          close()
          onTagOutput(`Kept tag #${tag}`)
        }}
      >
        <Box flexDirection="column" gap={1}>
          <Text>This will remove the tag from the current session.</Text>
          <Select
            options={[
              { value: "yes", label: "Yes, remove tag" },
              { value: "no", label: "No, keep tag" },
            ]}
            onChange={(value) => {
              onSetPendingTagRemoval(undefined)
              close()
              if (value === "yes") {
                void actions.updateSessionMetadata(withoutSessionTag(session?.metadata)).then(() => {
                  onTagOutput(`Removed tag #${tag}`)
                })
                return
              }
              onTagOutput(`Kept tag #${tag}`)
            }}
          />
        </Box>
      </Dialog>
    )
  }
  if (overlay === "models") {
    return (
      <ClaudeModelPanel
        models={models}
        current={model}
        variant={variant}
        providers={providers}
        onCancel={close}
        onSelect={(choice, effort) => {
          actions.setModel(choice)
          if (effort) actions.setVariant(effort)
          close()
        }}
      />
    )
  }
  if (overlay === "effort") {
    return <EffortPanel appStateEffort={variant} onDone={onConfigDone} />
  }
  if (overlay === "theme") {
    return <ThemePicker onDone={close} onSyntaxHighlightingChange={onSyntaxHighlightingChange} />
  }
  if (overlay === "skills") {
    return <SkillsPanel
      configDirectory={configDirectory}
      skills={skills}
      directory={directory}
      onModeChange={actions.setSkillMode}
      onDone={close}
    />
  }
  if (overlay === "agents") {
    return <React.Suspense fallback={null}><AgentsPanel onDone={close} /></React.Suspense>
  }
  if (overlay === "memory") {
    return <React.Suspense fallback={null}><MemoryPanel onDone={close} /></React.Suspense>
  }
  if (overlay === "sessions") {
    return (
      <ClaudeResumePanel
        sessions={sessions}
        currentSessionID={session?.id}
        loadMetadata={actions.getResumeSessionMetadata}
        loadSessions={actions.getResumeSessions}
        onRename={(sessionID, title) => actions.renameSession(title, sessionID)}
        onDone={onResumeDone}
        onSelect={async (sessionID, signal) => {
          await actions.openSession(sessionID, signal)
          if (signal.aborted) return
          close()
        }}
      />
    )
  }
  if (overlay === "permissionMode") {
    return (
      <Box flexDirection="column" marginTop={1} paddingX={1}>
        <Text bold>Select mode</Text>
        <Box marginTop={1}>
          <SelectList
            items={Object.entries(permissionModes).map(([value, item]) => ({
              value: value as import("./permission-mode").PermissionMode,
              label: item.title,
              description: value === permissionMode ? "Current" : undefined,
            }))}
            defaultValue={permissionMode}
            onCancel={close}
            onSelect={(value) => {
              actions.setPermissionMode(value)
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
  const items = [
    { id: "clear", label: "clear", description: "Clear conversation and start a new session" },
    { id: "model", label: "model", description: "Choose a model" },
    { id: "agents", label: "agents", description: "Manage agents" },
    { id: "resume", label: "resume", description: "Resume a previous session" },
    { id: "session", label: "session", description: "Show and open session history" },
    { id: "tasks", label: "tasks", description: "List and manage background tasks" },
    { id: "workflow", label: "workflow", description: "Open Static and Dynamic Workflows" },
    { id: "teams", label: "teams", description: "View Stodex teams and teammates" },
    { id: "usage", label: "usage", description: "Show session cost, plan usage, and activity stats" },
    { id: "recap", label: "recap", description: "Generate a one-line session recap" },
    { id: "diff", label: "diff", description: "View current session file changes" },
    { id: "plan", label: "plan", description: "Enter plan mode or view the current plan" },
    { id: "rename", label: "rename", description: "Rename the current session" },
    { id: "branch", label: "branch", description: "Fork the current conversation" },
    { id: "rewind", label: "rewind", description: "Rewind the conversation to an earlier message" },
    { id: "effort", label: "effort", description: "Set model effort" },
    { id: "mode", label: "mode", description: "Switch permission mode (default, acceptEdits, plan, auto, bypassPermissions, dontAsk)" },
    { id: "vim", label: "vim", description: "Toggle between Vim and Normal editing modes" },
    { id: "theme", label: "theme", description: "Choose terminal theme" },
    { id: "keybindings", label: "keybindings", description: "Open or create your keybindings configuration file" },
    { id: "skills", label: "skills", description: "Manage skill modes" },
    { id: "hooks", label: "hooks", description: "View configured hooks" },
    { id: "permissions", label: "permissions", description: "Manage permission rules" },
    { id: "allowed-tools", label: "allowed-tools", description: "Manage allow, ask, and deny permission rules" },
    { id: "config", label: "config", description: "Open Stodex settings" },
    { id: "mcp", label: "mcp", description: "Manage MCP servers" },
    { id: "status", label: "status", description: "Show session and runtime status" },
    { id: "doctor", label: "doctor", description: "Diagnose and verify your Stodex installation and settings" },
    { id: "ide", label: "ide", description: "Manage IDE integration" },
    { id: "heapdump", label: "heapdump", description: "Create heap snapshots for memory diagnostics" },
    { id: "terminal-setup", label: "terminal-setup", description: "Configure Shift+Enter for multi-line prompts" },
    { id: "insights", label: "insights", description: "Generate a report analyzing your Stodex sessions" },
    { id: "plugin", label: "plugin", description: "Manage configured plugins" },
    { id: "context", label: "context", description: "Visualize current context usage as a colored grid" },
    { id: "files", label: "files", description: "List all files currently in context" },
    { id: "memory", label: "memory", description: "View and manage Stodex memory" },
    { id: "local-memory", label: "local-memory", description: "Manage local memory stores for notes and context" },
    { id: "init", label: "init", description: "Initialize a new CLAUDE.md file with codebase documentation" },
    { id: "review", label: "review", description: "Review a pull request" },
    { id: "summary", label: "summary", description: "Generate and display a session summary" },
    { id: "statusline", label: "statusline", description: "Set up Stodex's status line UI" },
    { id: "help", label: "help", description: "Show commands" },
    { id: "exit", label: "exit", description: "Exit Stodex" },
    ...commands
      .filter((command) => !["context", "files", "doctor", "ide", "heapdump", "terminal-setup", "insights", "memory", "local-memory", "lm", "init", "review", "summary", "statusline", "usage", "cost", "stats"].includes(command.name))
      .map((command) => ({ id: command.name, label: command.name, description: command.description })),
  ]
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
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

function agentSnapshot(agent: ReturnType<typeof selectAgent>) {
  if (!agent || agent.native === true || agent.memory !== "user" || !("pendingSnapshotUpdate" in agent)) return
  const pending = agent.pendingSnapshotUpdate
  if (typeof pending !== "object" || pending === null || !("snapshotTimestamp" in pending)) return
  if (typeof pending.snapshotTimestamp !== "string" || !pending.snapshotTimestamp) return
  return { snapshotTimestamp: pending.snapshotTimestamp }
}
