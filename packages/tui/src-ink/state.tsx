import type { TaskList } from "@stodex-ai/schema/task-list"
import { Goal } from "@stodex-ai/schema/goal"
import type { TimestampedHistoryEntry } from "../src-claude/history"
import { panelEffortLevels, switchedEffort, ultracodeEffort } from "./effort-display"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { visibleSessionMessages } from "./session-revert"
import { Buffer } from "node:buffer"
import path from "node:path"
import { stat } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type {
  AgentViewInfo,
  AgentViewDispatch,
  AgentViewPeek,
  AgentViewAnswer,
  Agent,
  Command,
  CoordinatorControlPayload,
  CoordinatorState,
  DynamicWorkflowControlPayload,
  DynamicWorkflowState,
  WorkflowSavePayload,
  GlobalEvent,
  Message,
  Model,
  Part,
  SessionMessage,
  PermissionRequest,
  PermissionV2Request,
  PermissionSavedInfo,
  PermissionRuleset,
  Provider,
  QuestionAnswer,
  QuestionRequest,
  QuestionV2Request,
  Session,
  SessionStatus,
  Todo,
  TeamListResponses,
  SnapshotFileDiff,
  ConfigOutputStyleInfo,
  SessionContextRequest,
  SessionAgentTaskMember,
} from "@stodex-ai/sdk/v2"
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { bootstrap } from "./bootstrap"
import { cliErrorMessage } from "./public/util/error"
import { isStaticWorkflowUnfinished } from "./workflow/status"
import { createCoordinatorRefresh } from "./workflow/coordinator-refresh"
import { createSessionRuntime } from "./session-runtime"
import { completeSessionMetadata } from "./session-metadata"
import { Identifier } from "./id"
import {
  nextPermissionMode,
  permissionModeRules,
  sessionPermissionMode,
  withPermissionModeRules,
} from "./permission-mode"
import type { PermissionMode } from "./permission-mode"
import { permissionModeSystemPrompt } from "./permission-mode-prompts"
import { createStore } from "./store"
import { captureTransientError, clearTransientError, clearTransientProviderError, isTransientErrorSession, setTransientErrorView } from "./transient-error"
import type { Store } from "./store"
import type { PromptSubmission, TuiInput } from "./types"
export type { PendingPrompt, PromptHandoff, PromptSubmission } from "./types"
import { buildMemoryPanelData, resolveAutoMemoryEnabled } from "./memory/data"
import type { MemoryPanelData } from "./memory/types"
import { analyzeContext } from "./context/data"
import { contextUsageMessage } from "./context-progress"
import type { ContextData } from "./context/types"
import { deriveBranchTitle } from "./claude-branch"
import { claudeAddDirectoryPattern, claudeRememberDirectoryPatch } from "./claude-add-dir"
import { isInterruptedMessage } from "./messages/InterruptedByUser"
import { redactedReasoning, redactedReasoningPart } from "./messages/reasoning-visibility"
import type { DoctorDiagnostic, DoctorPermissionSource } from "./claude-doctor"
import { ideMcpConfig } from "./claude-ide"
import type { DetectedIDEInfo } from "./claude-ide"
import type { Notification } from "./notifications"
import { claudeFirstPromptTitle, resumePromptText, loadResumeSessions, loadResumeSessionTitle } from "./claude-resume"
import type { ResumeSessionMetadata, ResumeSessionPage, ResumeSessionQuery } from "./claude-resume"
import type { LocalShellTask, ShellOutput } from "./tasks/types"

export type ModelChoice = {
  providerID: string
  modelID: string
  providerName: string
  model: Model
}

export type MessageBundle = {
  info: Message
  parts: Part[]
  contextSummary?: string
  contextTranscriptPath?: string
  contextRecent?: string
  contextTokenEstimate?: import("@stodex-ai/schema/session-message").Compaction["tokenEstimate"]
}

export type SpinnerMode = "tool-input" | "tool-use" | "responding" | "thinking" | "requesting"

function currentPermissionMode(input: {
  args: TuiInput["args"]
  configured?: Exclude<PermissionMode, "auto">
  session?: Session
}): PermissionMode {
  if (input.args.permissionMode) return input.args.permissionMode
  if (input.args.auto) return "auto"
  const session = input.session
  const scoped = session?.parentID || session?.metadata?.staticWorkflow !== undefined || session?.metadata?.dynamicWorkflow !== undefined
  return sessionPermissionMode(session?.metadata, input.configured ?? (scoped ? "default" : "auto"))
}

export type SessionLiveActivity = {
  mode: SpinnerMode
  assistantMessageID?: string
  startedAt: number
  responseLengthRef: { current: number }
  fragmentLengths: Map<string, number>
  activeTools: Map<string, string>
  latestTool?: string
  streamingParts?: ReadonlyMap<string, LiveTextPart>
  retry?: {
    attempt: number
    maxRetries: number
    delayMs: number
    startedAt: number
    error: string
  }
}

export type CompactionProgress = {
  phase: "compact" | "PreCompact" | "PostCompact" | "SessionStart"
  messageID?: string
  startedAt: number
  responseLengthRef: { current: number }
  responding: boolean
  retry?: SessionLiveActivity["retry"]
}

export type CompactionCompletion = {
  messageID: string
  finishedAt: number
  startedAt: number
  responseLengthRef: { current: number }
  dismissed?: boolean
}

type StartupRead = { signal: AbortSignal; ready: Promise<void> }

type CompactionRequest = {
  requestID: string
  sessionID: string
  cancelled: boolean
  settled: boolean
  dispatched?: boolean
  messageID?: string
  failureReported?: boolean
  summaryCommitted?: boolean
  interruptionFailure?: ReturnType<typeof captureTransientError>
  failure: ReturnType<typeof captureTransientError>
}

export type SessionHookActivity = {
  hookID: string
  hookName: string
  hookEvent: string
  toolUseID?: string
  resolved: boolean
}

export type SessionPendingInput = {
  id: string
  delivery: "steer" | "queue"
}

export type SkillInfo = {
  name: string
  description?: string
  slash?: boolean
  mode?: "on" | "name-only" | "user-only" | "off"
  disableModelInvocation?: boolean
  userInvocable?: boolean
  location: string
  content: string
}

export type TeamInfo = TeamListResponses[200][number]

export function planPathForSession(plansDirectory: string, session: Pick<Session, "slug" | "time">) {
  return path.join(plansDirectory, `${session.time.created}-${session.slug}.md`)
}

export type DynamicWorkflowAgent = {
  id: number
  label?: string
  phase?: string
  agentType?: string
  status: "running" | "done"
  resultKind?: string
  outputShape?: "text" | "object"
  model?: string
  tokenCount?: number
  toolCount?: number
  sessionId?: string
}

export type DynamicWorkflowRun = {
  runId: string
  hostSessionID?: string
  workflowName: string
  status: "running" | "completed" | "failed" | "killed"
  paused?: boolean
  phases: Array<{ title: string; status: "running" | "done" | "killed" }>
  declaredPhases: string[]
  currentPhase: string | null
  agents: DynamicWorkflowAgent[]
  agentCount: number
  returnValue?: unknown
  error?: string
  startedAt: number
  description?: string
  updatedAt: number
}

export type DynamicWorkflowViewState = {
  runs: DynamicWorkflowRun[]
  named: string[]
}

export type AppState = {
  loading: boolean
  startupPending?: boolean
  error?: string
  startupError?: string
  commandError?: string
  commandsLoading: boolean
  sessionID?: string
  agentName?: string
  modelID?: string
  variant?: string
  permissionMode: PermissionMode
  autoModeNotice?: boolean
  permissionModePending?: Record<string, PermissionMode>
  editorMode: "normal" | "vim"
  showRecaps: boolean
  showTurnDuration: boolean
  sessions: Session[]
  recentActivity?: { sessionID: string; prompt: string }[]
  dreamSessions: Session[]
  messages: Record<string, MessageBundle[]>
  contextEstimates?: Record<string, { messageID: string; tokens: number }>
  todos: Record<string, Todo[]>
  taskLists?: Record<string, TaskList.Snapshot>
  status: Record<string, SessionStatus>
  // Successful owner snapshots can invalidate historical Task.running metadata.
  inactiveSessions?: Record<string, boolean>
  liveActivity: Record<string, SessionLiveActivity>
  compactionProgress?: Record<string, CompactionProgress>
  unconfirmedCompaction?: Record<string, MessageBundle | undefined>
  agentMembers?: Record<string, SessionAgentTaskMember[]>
  compactionCompletion?: Record<string, CompactionCompletion>
  hookActivities: Record<string, SessionHookActivity[]>
  pendingInputs: Record<string, SessionPendingInput[]>
  providers: Provider[]
  models: ModelChoice[]
  agents: Agent[]
  commands: Command[]
  skills: SkillInfo[]
  permissions: PermissionRequest[]
  questions: QuestionRequest[]
  ideConnections: Record<string, DetectedIDEInfo>
  coordinator?: CoordinatorState
  dynamicWorkflow?: DynamicWorkflowViewState
  promptAppend?: { id: number; text: string }
  notifications: {
    current: Notification | null
    queue: Notification[]
  }
}

type AppActions = {
  retryStartup: () => void
  cancelStartup: () => void
  backgroundTasks: (sessionID: string) => Promise<readonly string[]>
  listShells: (sessionID: string, signal?: AbortSignal) => Promise<LocalShellTask[]>
  readShellOutput: (task: LocalShellTask, signal?: AbortSignal) => Promise<ShellOutput>
  stopShell: (task: LocalShellTask) => Promise<LocalShellTask>
  setModel: (model?: ModelChoice) => void
  setAgentModel: (name: string, model?: ModelChoice) => Promise<void>
  createAgent: (input: {
    name: string
    description: string
    prompt: string
    model?: ModelChoice
    memory?: "user" | "project" | "local"
  }) => Promise<void>
  refreshAgents: () => Promise<void>
  refreshCommands: () => Promise<void>
  refreshSkills: () => Promise<void>
  setSkillMode: (name: string, mode: NonNullable<SkillInfo["mode"]>) => Promise<void>
  reloadPlugins: () => Promise<void>
  setVariant: (variant?: string) => void
  cyclePermissionMode: (sessionID?: string) => void
  toggleEditorMode: () => Promise<"normal" | "vim">
  openSession: (sessionID?: string, signal?: AbortSignal) => Promise<void>
  agentView: {
    list: () => Promise<AgentViewInfo[]>
    dispatch: (text: string, admission?: { sessionID: string; messageID: string }, model?: ModelChoice) => Promise<AgentViewInfo>
    background: (sessionID: string) => Promise<AgentViewInfo>
    peek: (sessionID: string) => Promise<AgentViewPeek>
    reply: (sessionID: string, text: string, messageID?: string) => Promise<void>
    stop: (sessionID: string) => Promise<void>
    update: (sessionID: string, values: { title?: string; pinned?: boolean; removed?: boolean }) => Promise<void>
    answer: (sessionID: string, answer: AgentViewAnswer) => Promise<void>
    fork: (sessionID: string, prompt?: string) => Promise<AgentViewInfo>
  }
  closeRuntime: () => Promise<void>
  loadSession: (sessionID: string, force?: boolean) => Promise<void>
  clearCompletedTasks: (sessionID: string, listID: string) => Promise<void>
  getSessionUsage: (sessionIDs: string[]) => Promise<Record<string, { tokenCount: number; toolCount: number; usageKnown?: boolean }>>
  newSession: () => void
  compact: (targetSessionID?: string) => Promise<void>
  send: (text: string, targetSessionID?: string, delivery?: "steer" | "queue", onAdmitted?: () => void, submission?: PromptSubmission) => Promise<void>
  sideQuestion: (question: string, signal?: AbortSignal, maxOutputTokens?: number) => Promise<string | null>
  saveTurnRecap: (sessionID: string, messageID: string, text: string) => Promise<void>
  getInsightsHistory: () => Promise<{
    sessions: Session[]
    loadMessages: (session: Session) => Promise<readonly MessageBundle[]>
    dataDirectory: string
  }>
  abort: () => Promise<boolean>
  abortSession: (sessionID: string) => Promise<boolean>
  refreshSessions: () => Promise<void>
  searchFiles: (query: string) => Promise<string[]>
  replyPermission: (
    request: PermissionRequest,
    reply: "once" | "always" | "reject",
    message?: string,
    permissionMode?: PermissionMode,
  ) => Promise<void>
  replyQuestion: (
    request: QuestionRequest,
    answers: QuestionAnswer[],
    options?: {
      annotations?: Record<string, { preview?: string; notes?: string }>
      attachments?: Array<{
        type: "image"
        data: string
        mediaType: string
        filename?: string
        dimensions?: { originalWidth?: number; originalHeight?: number; displayWidth?: number; displayHeight?: number }
      }>
      feedback?: string
    },
  ) => Promise<void>
  rejectQuestion: (request: QuestionRequest) => Promise<void>
  coordinatorControl: (payload: Omit<CoordinatorControlPayload, "sessionID">) => Promise<void>
  refreshCoordinator: () => Promise<void>
  loadWorkflowHistory: () => Promise<void>
  refreshDynamicWorkflow: () => Promise<void>
  dynamicWorkflowControl: (payload: Omit<DynamicWorkflowControlPayload, "sessionID">) => Promise<void>
  relaunchDynamicWorkflow: (payload: { runId: string; sessionID: string; mode: "resume" | "rerun" }) => Promise<string>
  saveWorkflow: (kind: "static" | "dynamic", payload: Omit<WorkflowSavePayload, "sessionID">) => Promise<string>
  getWorkflowSavePaths: () => Promise<{ home: string; config: string }>
  getMemoryPanelData: () => Promise<MemoryPanelData>
  refreshMemoryPanelData: () => Promise<MemoryPanelData>
  getContextData: (input: { sessionID?: string; terminalWidth?: number; compactionBoundaryID?: string }) => Promise<ContextData>
  getConfig: () => Promise<unknown>
  renderStatusLine: (
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ configured: boolean; text?: string; padding?: number }>
  getDoctorDiagnostic: () => Promise<DoctorDiagnostic>
  getDoctorPermissionSources: () => Promise<DoctorPermissionSource[]>
  getSettingsConfig: () => Promise<{ project: Record<string, unknown>; global: Record<string, unknown> }>
  getOutputStyles: () => Promise<ConfigOutputStyleInfo[]>
  updateConfig: (scope: "project" | "global", config: Record<string, unknown>) => Promise<void>
  getMcpStatus: () => Promise<Record<string, { status: string; error?: string }>>
  getMcpProject: () => Promise<{ pending: Array<{ name: string; configPath: string }>; errors: Array<{ path: string; message: string }> }>
  approveMcpProject: (name: string, choice: "yes" | "yes_all" | "no") => Promise<void>
  enableMcp: (name: string) => Promise<void>
  getMcpConfigDirectory: () => Promise<string>
  connectMcp: (name: string) => Promise<void>
  disconnectMcp: (name: string) => Promise<void>
  authenticateMcp: (name: string, signal?: AbortSignal) => Promise<void>
  removeMcpAuthentication: (name: string) => Promise<void>
  connectIde: (ide: DetectedIDEInfo) => Promise<void>
  disconnectIde: () => Promise<void>
  getTeams: () => Promise<TeamInfo[]>
  getSessionDiff: (sessionID?: string) => Promise<SnapshotFileDiff[]>
  setPermissionMode: (mode: PermissionMode, sessionID?: string) => void
  getPlan: () => Promise<{ path: string; content?: string } | undefined>
  renameSession: (title: string, sessionID?: string) => Promise<void>
  getResumeSessionMetadata: (session: Session, cachedOnly?: boolean | "title", signal?: AbortSignal) => Promise<ResumeSessionMetadata>
  getResumeSessions: (query: ResumeSessionQuery, signal: AbortSignal) => Promise<ResumeSessionPage>
  updateSessionMetadata: (metadata: Record<string, unknown>) => Promise<void>
  getGoal: (sessionID?: string) => Promise<Goal.State | null>
  getPromptHistory: (scope?: "everywhere" | "project") => AsyncGenerator<TimestampedHistoryEntry>
  goalCommand: (args: string, replace?: number) => Promise<Goal.Result>
  branchSession: (title?: string) => Promise<void>
  forkSubtask: (prompt: string) => Promise<void>
  rewindSession: (messageID: string, sessionID?: string) => Promise<void>
  validateDirectory: (directory: string) => Promise<string>
  addDirectory: (
    directory: string,
    remember?: boolean,
  ) => Promise<{ absolute: string; saved: boolean; saveError?: string }>
  getPermissionData: () => Promise<{
    project: Record<string, unknown>
    global: Record<string, unknown>
    saved: PermissionSavedInfo[]
  }>
  removeSavedPermission: (id: string) => Promise<void>
  updateMemorySettings: (config: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean }) => Promise<MemoryPanelData>
}

export type AppStateStore = Store<AppState>

export const AppStoreContext = React.createContext<AppStateStore | null>(null)
const AppActionsContext = React.createContext<AppActions | null>(null)
const HasAppStateContext = React.createContext(false)

export type PreparedSession = {
  sessionID: string
  runtimeOpened?: boolean
  core: Awaited<ReturnType<typeof bootstrap>["core"]>
  history: Awaited<ReturnType<typeof loadSessionMessageHistory>>
}

export function AppStateProvider({ input, children, prepared, startup }: {
  input: TuiInput
  children: React.ReactNode
  prepared?: PreparedSession
  startup?: { pending: boolean; error?: string; retry: () => void; cancel: () => void }
}) {
  const hasAppStateContext = useContext(HasAppStateContext)
  if (hasAppStateContext) throw new Error("AppStateProvider can not be nested within another AppStateProvider")

  const [store] = useState(() => {
    const session = prepared?.core[2].data.find(session => session.id === prepared.sessionID)
    const initial: AppState = {
      loading: !prepared,
      startupPending: !prepared,
      commandsLoading: true,
      sessionID: prepared?.sessionID,
      agentName: input.args.agent ?? session?.agent,
      modelID: input.args.model,
      permissionMode: sessionPermissionMode(session?.metadata, currentPermissionMode({
        args: input.args, session, configured: prepared?.core[6].findLast(source => source.data.permissionMode !== undefined)?.data.permissionMode,
      })),
      editorMode: "normal",
      showRecaps: true,
      showTurnDuration: true,
      sessions: prepared?.core[2].data ?? [],
      dreamSessions: prepared?.core[2].data.filter(isDreamSession) ?? [],
      messages: prepared ? { [prepared.sessionID]: mergeSessionHistory(prepared.history, prepared.core[2].data?.find(session => session.id === prepared.sessionID)) } : {},
      todos: {},
      taskLists: {},
      status: prepared?.core[3].data ?? {},
      inactiveSessions: {},
      liveActivity: {},
      compactionProgress: {},
      compactionCompletion: {},
      hookActivities: prepared ? { [prepared.sessionID]: deriveHookActivities(prepared.history.projected) } : {},
      pendingInputs: {},
      providers: prepared?.core[0].data?.providers ?? [],
      models: (prepared?.core[0].data?.providers ?? []).flatMap(provider => Object.values(provider.models).map(model => ({
        providerID: provider.id, modelID: model.id, providerName: provider.name, model,
      }))),
      agents: prepared?.core[1].data ?? [],
      commands: [],
      skills: [],
      permissions: prepared?.core[4].data ?? [],
      questions: prepared?.core[5].data ?? [],
      ideConnections: {},
      notifications: {
        current: null,
        queue: [],
      },
    }
    if (prepared) initial.liveActivity = restoreSessionActivity(initial, prepared.sessionID, initial.messages[prepared.sessionID] ?? [])
    return createStore<AppState>({ ...initial, variant: prepared ? sessionVariant(initial, prepared.sessionID) : undefined })
  })
  const client = useMemo(
    () =>
      createStodexClient({
        baseUrl: input.url,
        directory: input.directory,
        fetch: input.startup ? Object.assign(() => Promise.reject<Response>(new Error("Session is still starting")), { preconnect: () => {} }) : input.fetch,
        headers: input.headers,
      }),
    [input.directory, input.fetch, input.headers, input.url, input.startup],
  )
  const [startupRevision, setStartupRevision] = useState(0)
  const bootstrapController = useRef<AbortController | undefined>(undefined)
  const retryStartup = useCallback(() => {
    if (startup) return startup.retry()
    setStartupRevision(value => value + 1)
  }, [startup?.retry])
  const cancelStartup = useCallback(() => {
    if (startup) return startup.cancel()
    bootstrapController.current?.abort()
    store.setState(current => ({ ...current, loading: false, startupPending: true,
      startupError: "Startup cancelled. Press Enter to retry." }))
  }, [startup?.cancel, store])
  useEffect(() => {
    if (!startup) return
    store.setState(current => ({ ...current, loading: startup.pending, startupPending: true, startupError: startup.error }))
  }, [startup?.pending, startup?.error, store])
  const permissionSync = useRef(new Map<string, { mode: PermissionMode; promise: Promise<void> }>())
  const permissionWrites = useRef(new Map<string, Promise<void>>())
  const confirmedPermissionModes = useRef(new Map<string, PermissionMode>())
  const permissionRecovery = useRef(new Set<string>())
  const requiredPermissionWrites = useRef(new Set<Promise<void>>())
  const permissionModeConfig = useRef<Exclude<PermissionMode, "auto"> | undefined>(undefined)
  const eventStream = useRef<AbortController | undefined>(undefined)
  const closingRuntime = useRef(false)
  const [streamRevision, setStreamRevision] = useState(0)
  const sessionRuntime = useMemo(() => {
    const runtime = createSessionRuntime(client, input.host?.close)
    if (prepared?.runtimeOpened) runtime.adopt(prepared.sessionID)
    if (input.runtime) runtime.adopt(input.runtime.sessionID, input.runtime.pending)
    return runtime
  }, [client, input.host?.close, input.runtime, prepared?.runtimeOpened, prepared?.sessionID])
  const baseSessionPermissions = useRef(new Map<string, PermissionRuleset>())
  const forkAdmissions = useRef(new Map<string, { id: string; messageID: string }>())
  const backgroundAdmissions = useRef(new Map<string, AgentViewDispatch>())
  const subtaskAdmissions = useRef(new Map<string, string>())
  const coordinatorRefreshVersion = useRef(0)
  const dynamicWorkflowRefresh = useRef<Promise<void> | undefined>(undefined)
  const dynamicWorkflowError = useRef<ReturnType<typeof captureTransientError> | undefined>(undefined)
  const dynamicWorkflowRefreshPending = useRef(false)
  const loadedSessionMessages = useRef(new Set<string>(prepared ? [prepared.sessionID] : []))
  const taskListRequests = useRef(new Map<string, object>())
  const taskListVersions = useRef(new Map<string, number>())
  const sessionMessageLoads = useRef(new Map<string, Promise<void>>())
  const sessionMessageControllers = useRef(new Map<string, AbortController>())
  const sessionMessageRefreshPending = useRef(new Set<string>())
  const sessionMessageRefreshTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const statusReconciliationScheduler = useRef<(sessionID: string) => void>(() => {})
  const sessionReplyReconciliations = useRef(new Map<string, Set<string>>())
  const sessionPromptRequests = useRef(new Map<string, {
    sessionID: string
    cancelled: boolean
    admission?: Promise<unknown>
    executionObserved: PromiseWithResolvers<void>
  }>())
  const sessionInterruptions = useRef(new Map<string, Promise<void>>())
  // A V2 step can finish before its durable projection is visible to the
  // history endpoint. Keep the boundary until history confirms completion.
  const sessionDurableBoundaryReconciliations = useRef(
    new Map<string, { assistantMessageID: string; timestamp: number }>(),
  )
  const memoryPanelData = useRef<Promise<MemoryPanelData> | undefined>(undefined)
  const contextEstimateRequests = useRef(new Map<string, "pending" | "complete" | "failed">())
  const contextRecoveryGeneration = useRef(0)
  const compactionErrors = useRef(new Map<string, {
    messageID: string
    previous: Set<string>
    superseded: boolean
    ended?: boolean
    reported?: boolean
    failure: ReturnType<typeof captureTransientError>
    request?: CompactionRequest
    interruptionFailure?: ReturnType<typeof captureTransientError>
  }>())
  const compactionRequestsByID = useRef(new Map<string, CompactionRequest>())
  const relatedSessionIDs = useRef(new Set<string>())
  const memberReads = useRef(new Map<string, object>())
  const compactReads = useRef(new Map<string, Map<string, number>>())
  const loadAgentMembers = useCallback(async (target: string) => {
    const read = {}
    memberReads.current.set(target, read)
    const result = await client.v2.session.agentTasks({ sessionID: target }).catch(() => undefined)
    if (memberReads.current.get(target) !== read) return
    memberReads.current.delete(target)
    if (!Array.isArray(result?.data?.data)) return
    const members = result.data.data
    store.setState(current => isDeepStrictEqual(current.agentMembers?.[target], members) ? current : {
      ...current, agentMembers: { ...current.agentMembers, [target]: members },
    })
  }, [client, store])
  const restoreCompact = useCallback(async (target: string) => {
    // SSE can deliver a newer count while the snapshot is in flight.
    const read = new Map<string, number>()
    compactReads.current.set(target, read)
    const result = await client.v2.session.compactionStatus({ sessionID: target }).catch(() => undefined)
    if (compactReads.current.get(target) !== read) return
    compactReads.current.delete(target)
    if (!result?.data || !("data" in result.data)) return
    const snapshot = result.data.data
    if (snapshot?.state === "running") {
      const observed = compactionErrors.current.get(target)
      if (observed?.previous.has(snapshot.messageID) || (observed?.messageID === snapshot.messageID && observed.ended)) return
      if (observed?.messageID !== snapshot.messageID) {
        compactionErrors.current.set(target, {
          messageID: snapshot.messageID,
          previous: new Set([...(observed?.previous ?? []), ...(observed ? [observed.messageID] : [])]),
          superseded: false, failure: captureTransientError(store),
        })
      }
      const previous = store.getState().compactionProgress?.[target]
      if (previous?.messageID !== snapshot.messageID) setCompactionProgress(store, target, "compact", snapshot.startedAt, snapshot.messageID)
      const progress = store.getState().compactionProgress?.[target]
      if (progress?.messageID === snapshot.messageID) {
        progress.responseLengthRef.current = Math.max(
          progress.responseLengthRef.current, snapshot.responseLength,
          read.get(snapshot.messageID) ?? 0,
        )
        if (progress.responseLengthRef.current > 0 && !progress.responding) store.setState(current => ({
          ...current, compactionProgress: { ...current.compactionProgress, [target]: { ...progress, responding: true } },
        }))
      }
    } else {
      const progress = store.getState().compactionProgress?.[target]
      if (progress?.phase === "compact" && progress.messageID && !store.getState().compactionCompletion?.[target] &&
        !isPendingCompaction(compactRequests.current.get(target))) setCompactionProgress(store, target)
    }
    const missing = snapshot?.state === "unconfirmed" ? snapshot : undefined
    store.setState(current => {
      const id = missing && `${missing.messageID}_unconfirmed`
      if (current.unconfirmedCompaction?.[target]?.info.id === id) return current
      const notice = missing && id ? adaptSessionMessages([{
        type: "synthetic", sessionID: target, id, text: "Previous compaction has no saved summary. Original conversation history is available.",
        metadata: { displayRole: "assistant", modelVisible: false }, time: { created: missing.startedAt },
      }], current.sessions.find(item => item.id === target))[0] : undefined
      return { ...current, unconfirmedCompaction: { ...current.unconfirmedCompaction, [target]: notice } }
    })
  }, [client, store])
  const relatedRootSessionID = useRef<string | undefined>(undefined)
  const modelUpdates = useRef(new Map<string, Promise<void>>())

  const withSessionModel = useCallback(
    (sessionID: string, model: NonNullable<Session["model"]>, run?: () => Promise<unknown>) => {
      // Session list snapshots may predate a V2 model switch. Let the server
      // reconcile the choice, and order pending effort changes before sending.
      const request = (modelUpdates.current.get(sessionID) ?? Promise.resolve()).then(async () => {
        await client.v2.session.switchModel({ sessionID, model }, { throwOnError: true })
        store.setState((current) => ({
          ...current,
          sessions: current.sessions.map((session) => session.id === sessionID ? { ...session, model } : session),
        }))
        await run?.()
      })
      const settled = request.then(() => undefined, () => undefined)
      modelUpdates.current.set(sessionID, settled)
      void settled.then(() => {
        if (modelUpdates.current.get(sessionID) === settled) modelUpdates.current.delete(sessionID)
      })
      return request
    },
    [client, store],
  )

  const syncSessionPermission = useCallback(
    (target: string, state = store.getState(), failure = captureTransientError(store), coalesce = false, resume?: { confirmed?: Session }) => {
      const cached = permissionSync.current.get(target)
      if (cached?.mode === state.permissionMode) {
        if (!coalesce && permissionWrites.current.get(target) === cached.promise) requiredPermissionWrites.current.add(cached.promise)
        return cached.promise
      }
      if (!baseSessionPermissions.current.has(target)) {
        baseSessionPermissions.current.set(target, [
          ...(state.sessions.find((session) => session.id === target)?.permission ?? []),
        ])
      }
      const targetSession = state.sessions.find((session) => session.id === target)
      if (!confirmedPermissionModes.current.has(target)) {
        confirmedPermissionModes.current.set(target, sessionPermissionMode(targetSession?.metadata, "default"))
      }
      const member = Boolean(targetSession?.parentID && targetSession.metadata?.teamTaskBinding)
      const promise = (permissionWrites.current.get(target) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        // Only superseded keyboard choices may be skipped. A caller awaiting a
        // specific save (especially Plan approval) still requires that write.
        if (coalesce && permissionSync.current.get(target)?.promise !== promise && !requiredPermissionWrites.current.has(promise)) return
        const readCurrent = permissionRecovery.current.has(target) || (resume && !resume.confirmed && targetSession?.metadata?.permissionMode === state.permissionMode)
        const session = readCurrent
          ? (await client.session.get({ sessionID: target }, { throwOnError: true, signal: AbortSignal.timeout(5_000) })).data
          : store.getState().sessions.find(session => session.id === target) ?? targetSession
        const permission = withPermissionModeRules(
          (resume && readCurrent ? session?.permission : baseSessionPermissions.current.get(target)) ?? [], state.permissionMode,
          !member && state.agents.some(agent => agent.name === "plan" && !agent.hidden),
        )
        const interactive = session && !session.parentID && session.metadata?.staticWorkflow === undefined && session.metadata?.dynamicWorkflow === undefined
        const agent = interactive && state.permissionMode === "plan" && state.agents.some(agent => agent.name === "plan" && !agent.hidden)
          ? "plan"
          : interactive && state.permissionMode !== "plan" && session.agent === "plan" ? "general" : undefined
        // Resume already reads authoritative session metadata. A matching mode
        // alone is insufficient: older rules or a pending Plan transition still need a write.
        if (resume && session && (readCurrent || session === resume.confirmed) &&
          session.metadata?.permissionMode === state.permissionMode && isDeepStrictEqual(session.permission, permission) &&
          (!agent || agent === session.agent)) {
          permissionRecovery.current.delete(target)
          confirmedPermissionModes.current.set(target, state.permissionMode)
          return
        }
        // Enter under the mode guard first. Exit keeps that guard until the
        // execution agent has changed, then commits the requested permissions.
        if (agent === "general") await client.v2.session.switchAgent({ sessionID: target, agent }, { throwOnError: true })
        const updated = await client.session.update(
            {
              sessionID: target,
              permissionMode: state.permissionMode,
              permission,
            },
            { throwOnError: true },
          )
        if (agent === "plan" && session?.agent !== "plan") {
          await client.v2.session.switchAgent({ sessionID: target, agent }, { throwOnError: true })
        }
        permissionRecovery.current.delete(target)
        confirmedPermissionModes.current.set(target, state.permissionMode)
        store.setState(current => ({
          ...current,
          permissionMode: current.sessionID === target ? state.permissionMode : current.permissionMode,
          agentName: current.sessionID === target && agent ? agent : current.agentName,
          sessions: current.sessions.map(session => {
            if (session.id !== target) return session
            return { ...session, ...(agent ? { agent } : {}), permission: updated.data.permission ?? permission,
              metadata: { ...session.metadata, ...updated.data.metadata } }
          }),
        }))
      }).catch(async (error: unknown) => {
        permissionRecovery.current.add(target)
        clearTimeout(notice)
        noticeFailure.current.clear()
        if (permissionSync.current.get(target)?.promise === promise && isTransientErrorSession(store, target) && !store.getState().error) {
          noticeFailure.current = captureTransientError(store)
          noticeFailure.current.set(error)
        }
        const remote = await client.session.get({ sessionID: target }, { throwOnError: true, signal: AbortSignal.timeout(5_000) }).then(result => result.data, () => undefined)
        if (permissionSync.current.get(target)?.promise === promise) {
          const confirmed = sessionPermissionMode(remote?.metadata, confirmedPermissionModes.current.get(target)!)
          confirmedPermissionModes.current.set(target, confirmed)
          store.setState(current => ({
            ...current,
            permissionMode: current.sessionID === target ? confirmed : current.permissionMode,
            agentName: current.sessionID === target && remote?.agent ? remote.agent : current.agentName,
            sessions: remote ? upsertSession(current.sessions, remote) : current.sessions,
          }))
        }
        throw error
      })
      permissionWrites.current.set(target, promise)
      permissionSync.current.set(target, { mode: state.permissionMode, promise })
      store.setState(current => ({ ...current, permissionModePending: { ...current.permissionModePending, [target]: state.permissionMode } }))
      // Report a stalled save without abandoning its mutation: releasing the
      // queue here could let that request overwrite a newer mode later.
      const noticeFailure = { current: failure }
      const notice = setTimeout(() => {
        if (permissionSync.current.get(target)?.promise !== promise || !isTransientErrorSession(store, target) || store.getState().error) return
        noticeFailure.current = captureTransientError(store)
        noticeFailure.current.set("Permission mode is still saving; new messages will wait for server confirmation.")
      }, 5_000)
      const finish = () => {
        clearTimeout(notice)
        requiredPermissionWrites.current.delete(promise)
        if (permissionSync.current.get(target)?.promise === promise || !permissionSync.current.has(target)) {
          store.setState(current => ({ ...current, permissionModePending: Object.fromEntries(
            Object.entries(current.permissionModePending ?? {}).filter(([id]) => id !== target),
          ) }))
        }
      }
      void promise.then(() => { noticeFailure.current.clear(); failure.clear(); finish() }, finish)
      void promise.catch((error) => {
        if (permissionSync.current.get(target)?.promise !== promise) return
        permissionSync.current.delete(target)
        failure.set(error)
      })
      const settled = () => {
        if (permissionWrites.current.get(target) === promise) permissionWrites.current.delete(target)
      }
      void promise.then(settled, () => undefined)
      return promise
    },
    [client, store],
  )

  const changePermissionMode = useCallback(
    (permissionMode: PermissionMode, target?: string) => {
      clearTransientError(store)
      const current = store.getState()
      if (!target || target === current.sessionID) {
        const requested = current.sessionID ? permissionSync.current.get(current.sessionID)?.mode : undefined
        if ((requested ?? current.permissionMode) === permissionMode && !permissionRecovery.current.has(current.sessionID ?? "")) return
        if (current.sessionID) {
          void syncSessionPermission(current.sessionID, { ...current, permissionMode }, captureTransientError(store), true)
          return
        }
        store.setState(state => ({ ...state, permissionMode }))
        return
      }
      const session = current.sessions.find((session) => session.id === target)
      if (!session || session.metadata?.staticWorkflow || session.metadata?.dynamicWorkflow) return
      void syncSessionPermission(target, { ...current, permissionMode }, captureTransientError(store), true)
    },
    [store, syncSessionPermission],
  )

  const refreshCoordinatorOnce = useCallback(
    async (target = store.getState().sessionID, history?: "include", startup?: StartupRead) => {
      if (!target) {
        coordinatorRefreshVersion.current++
        store.setState((current) => ({ ...current, coordinator: undefined }))
        return
      }
      const version = ++coordinatorRefreshVersion.current
      const result = await client.experimental.coordinator.state({ sessionID: target, history }, { signal: startup?.signal }).catch(() => undefined)
      await startup?.ready
      if (startup?.signal.aborted) return
      const data = result?.data
      if (!data) return
      const previous = store.getState().sessionID === target ? store.getState().coordinator : undefined
      const known = [
        ...(previous?.executions ?? []),
        ...(previous?.execution && !previous.executions?.some((run) => run.execution.id === previous.execution?.id)
          ? [{ execution: previous.execution, tasks: previous.tasks, jobs: previous.jobs }]
          : []),
      ]
      const currentIDs = new Set((data.executions ?? []).map((run) => run.execution.id))
      if (data.execution) currentIDs.add(data.execution.id)
      // The API lists active runs. Resolve only runs that disappeared so their observed terminal footer remains inspectable.
      const retired = await Promise.all(
        known.filter((run) => !currentIDs.has(run.execution.id)).map(async (run) => {
          if (!isStaticWorkflowUnfinished(run.execution.status)) return run
          const latest = await client.experimental.coordinator.state({ executionID: run.execution.id }).catch(() => undefined)
          if (!latest?.data) return run
          return latest.data.execution
            ? { execution: latest.data.execution, tasks: latest.data.tasks, jobs: latest.data.jobs }
            : undefined
        }),
      )
      store.setState((current) => {
        if (current.sessionID !== target) return current
        if (coordinatorRefreshVersion.current !== version) {
          if (history !== "include") return current
          // A newer live refresh owns active state, but must not discard the
          // terminal history explicitly requested by the user.
          const latest = [
            ...(current.coordinator?.executions ?? []),
            ...(current.coordinator?.execution && !current.coordinator.executions?.some((run) => run.execution.id === current.coordinator?.execution?.id)
              ? [{ execution: current.coordinator.execution, tasks: current.coordinator.tasks, jobs: current.coordinator.jobs }]
              : []),
          ]
          const known = new Set(latest.map((run) => run.execution.id))
          const historical = (data.executions ?? []).filter((run) =>
            !known.has(run.execution.id) && !isStaticWorkflowUnfinished(run.execution.status),
          )
          if (!historical.length) return current
          return {
            ...current,
            coordinator: {
              tasks: [],
              jobs: [],
              ...current.coordinator,
              executions: [...latest, ...historical],
            },
          }
        }
        const executions = [...(data.executions ?? []), ...retired.filter((run) => run !== undefined)]
        // History can arrive while retired runs are being resolved above.
        const ids = new Set(executions.map((run) => run.execution.id))
        const historical = (current.coordinator?.executions ?? []).filter((run) =>
          !ids.has(run.execution.id) && !isStaticWorkflowUnfinished(run.execution.status),
        )
        return {
          ...current,
          coordinator: data.execution || executions.length || historical.length
            ? { ...data, executions: [...executions, ...historical] }
            : undefined,
        }
      })
    },
    [client, store],
  )

  const coalescedCoordinatorRefresh = useMemo(() => createCoordinatorRefresh(refreshCoordinatorOnce), [refreshCoordinatorOnce])
  const refreshCoordinator = useCallback((target = store.getState().sessionID, history?: "include") =>
    target ? coalescedCoordinatorRefresh(target, history) : refreshCoordinatorOnce(target, history),
  [store, coalescedCoordinatorRefresh, refreshCoordinatorOnce])

  const refreshDynamicWorkflow = useCallback((startup?: StartupRead) => {
    if (dynamicWorkflowRefresh.current) {
      dynamicWorkflowRefreshPending.current = true
      return dynamicWorkflowRefresh.current
    }
    const request = (async () => {
      do {
        dynamicWorkflowRefreshPending.current = false
        const failure = captureTransientError(store)
        const result = await client.experimental.dynamicWorkflow.state({}, { throwOnError: true, signal: startup?.signal }).catch(async (error) => {
          await startup?.ready
          if (startup?.signal.aborted) return
          failure.set(error)
          dynamicWorkflowError.current = failure
        })
        await startup?.ready
        if (startup?.signal.aborted) break
        if (!result) break
        dynamicWorkflowError.current?.clear()
        store.setState((current) => ({
          ...current,
          dynamicWorkflow: normalizeDynamicWorkflowState(result.data),
        }))
      } while (dynamicWorkflowRefreshPending.current)
    })()
      .finally(() => {
        if (dynamicWorkflowRefresh.current === request) dynamicWorkflowRefresh.current = undefined
      })
    dynamicWorkflowRefresh.current = request
    return request
  }, [client, store])

  const loadSession = useCallback(
    (target: string, force = false, supersede = false, prefetched?: {
      history: Promise<{ items: Awaited<ReturnType<typeof loadSessionMessageHistory>>; before: MessageBundle[] } | undefined>
      signal: AbortSignal
      controller: AbortController
    }) => {
      const scheduled = sessionMessageRefreshTimers.current.get(target)
      if (scheduled) {
        if (supersede) {
          clearTimeout(scheduled)
          sessionMessageRefreshTimers.current.delete(target)
          sessionMessageRefreshPending.current.delete(target)
        } else {
          if (force) sessionMessageRefreshPending.current.add(target)
          return sessionMessageLoads.current.get(target) ?? Promise.resolve()
        }
      }
      if (force) loadedSessionMessages.current.delete(target)
      if (loadedSessionMessages.current.has(target)) return Promise.resolve()
      const pending = sessionMessageLoads.current.get(target)
      if (pending && !supersede) {
        if (force) sessionMessageRefreshPending.current.add(target)
        return pending
      }
      if (supersede) sessionMessageRefreshPending.current.delete(target)
      sessionMessageControllers.current.get(target)?.abort()
      const controller = prefetched?.controller ?? new AbortController()
      const signal = prefetched ? AbortSignal.any([controller.signal, prefetched.signal]) : controller.signal
      sessionMessageControllers.current.set(target, controller)
      const before = store.getState().messages[target] ?? []
      const request = (prefetched?.history ?? Promise.resolve(undefined))
        .then(history => history ?? loadSessionMessageHistory(client, input, target, input.directory, signal)
          .then(items => ({ items, before })))
        .then(({ items, before }) => {
          if (signal.aborted || sessionMessageLoads.current.get(target) !== request) return
          loadedSessionMessages.current.add(target)
          const session = store.getState().sessions.find((item) => item.id === target)
          const remote = mergeSessionHistory(items, session)
          const boundary = sessionDurableBoundaryReconciliations.current.get(target)
          // A deleted internal session has no projection that can ever satisfy
          // its terminal boundary. Both history APIs must confirm its absence.
          if (items.missing) {
            sessionReplyReconciliations.current.delete(target)
            sessionDurableBoundaryReconciliations.current.delete(target)
          }
          if (
            boundary &&
            remote.some(
              (message) =>
                message.info.id === boundary.assistantMessageID &&
                message.info.role === "assistant" &&
                message.info.time.completed !== undefined &&
                message.info.time.completed >= boundary.timestamp,
            )
          ) {
            sessionDurableBoundaryReconciliations.current.delete(target)
          }
          const promotedInputIDs = new Set(
            remote.flatMap((message) => (message.info.role === "user" ? [message.info.id] : [])),
          )
          store.setState((current) => {
            const currentPending = current.pendingInputs[target] ?? []
            const pending = currentPending.filter((input) => !promotedInputIDs.has(input.id))
            const pendingInputs =
              pending.length === currentPending.length
                ? current.pendingInputs
                : pending.length > 0
                  ? { ...current.pendingInputs, [target]: pending }
                  : Object.fromEntries(
                      Object.entries(current.pendingInputs).filter(([sessionID]) => sessionID !== target),
                    )
            const messages = mergeSessionMessages(remote, current.messages[target] ?? [], items.projected.length > 0, before)
            return {
              ...current,
              messages: { ...current.messages, [target]: messages },
              liveActivity: restoreSessionActivity(current, target, messages),
              pendingInputs,
              hookActivities: {
                ...current.hookActivities,
                [target]: mergeHookActivities(
                  current.hookActivities[target] ?? [],
                  deriveHookActivities(items.projected),
                ),
              },
            }
          })
          const compactFailure = compactionErrors.current.get(target)
          if (compactFailure?.reported && remote.some(message =>
            message.info.id === `${compactFailure.messageID}_failed` && message.parts.some(part =>
              part.type === "text" && part.metadata?.compactionFailure,
            ),
          )) {
            compactFailure.failure.clear()
            compactFailure.reported = false
          }
        })
        .catch((error) => {
          if (!signal.aborted) throw error
        })
        .finally(() => {
          if (sessionMessageLoads.current.get(target) !== request) return
          sessionMessageLoads.current.delete(target)
          sessionMessageControllers.current.delete(target)
          if (!sessionMessageRefreshPending.current.delete(target)) return
          if (sessionMessageRefreshTimers.current.has(target)) return
          const timer = setTimeout(() => {
            sessionMessageRefreshTimers.current.delete(target)
            sessionMessageRefreshPending.current.delete(target)
            void loadSession(target, true).catch(() => undefined)
          }, 75)
          sessionMessageRefreshTimers.current.set(target, timer)
        })
      sessionMessageLoads.current.set(target, request)
      return request
    },
    [client, store],
  )

  const loadTaskList = useCallback(async (target: string) => {
    const request = {}
    const versions = new Map(taskListVersions.current)
    taskListRequests.current.set(target, request)
    const result = await client.v2.session.tasks({ sessionID: target }).catch(() => undefined)
    if (taskListRequests.current.get(target) !== request) return
    if (!result?.data?.listID || !Array.isArray(result.data.tasks)) return
    // A shared list's identity is only known after the first response. Do not
    // let a bootstrap read overwrite an update that arrived while it was loading.
    if (versions.get(result.data.listID) !== taskListVersions.current.get(result.data.listID)) {
      void loadTaskList(target)
      return
    }
    const snapshot = { ...result.data, tasks: result.data.tasks.filter((task) => !task.metadata?._internal) }
    store.setState((current) => ({ ...current, taskLists: { ...current.taskLists, [target]: snapshot } }))
  }, [client, store])

  const clearCompletedTasks = useCallback(async (target: string, listID: string) => {
    if (store.getState().taskLists?.[target]?.listID !== listID) return
    const result = await client.v2.session.clearCompletedTasks({ sessionID: target, listID }).catch(() => undefined)
    if (result?.data === true) await loadTaskList(target)
  }, [client, loadTaskList, store])

  const loadTodos = useCallback(
    async (target: string, startup?: StartupRead) => {
      const readRuntime = () => {
        if (startup?.signal.aborted || (store.getState().sessionID && store.getState().sessionID !== target)) return
        void loadAgentMembers(target)
        void restoreCompact(target)
      }
      if (startup) void startup.ready.then(readRuntime).catch(() => undefined)
      else readRuntime()
      const [result] = await Promise.all([
        client.session.todo({ sessionID: target }, { throwOnError: true, signal: startup?.signal }),
        // Opening runtime can bind a new Task list. Keep that lookup at the
        // original point even when the independent todo read starts early.
        startup ? startup.ready.then(() => { if (!startup.signal.aborted) return loadTaskList(target) }) : loadTaskList(target),
      ])
      if (startup?.signal.aborted) return
      store.setState((current) => ({
        ...current,
        todos: { ...current.todos, [target]: result.data ?? [] },
      }))
    },
    [client, loadTaskList, loadAgentMembers, restoreCompact, store],
  )

  const refreshSessions = useCallback(async (signal?: AbortSignal) => {
    const request = ++sessionListRequest.current
    const before = new Map(store.getState().sessions.map(session => [session.id, session]))
    const versions = new Map(sessionEventVersions.current)
    const result = await client.session.list(
      { start: Date.now() - 30 * 24 * 60 * 60 * 1000, limit: 200, includeForkTranscript: "false" },
      { throwOnError: true, signal },
    )
    if (signal?.aborted || request !== sessionListRequest.current) return
    store.setState((current) => {
      const live = new Map(current.sessions.map(session => [session.id, session]))
      const changes = new Map<string, Session | null>()
      const fetchedIDs = new Set(result.data.map(session => session.id))
      for (const id of new Set([...before.keys(), ...live.keys(), ...fetchedIDs])) {
        if (before.get(id) !== live.get(id) || versions.get(id) !== sessionEventVersions.current.get(id)) {
          changes.set(id, live.get(id) ?? null)
        }
      }
      // A limited recent-session list is not proof that the viewed root or
      // its older child sessions were deleted.
      for (const session of current.sessions) {
        if (!fetchedIDs.has(session.id) && current.sessionID &&
          (session.id === current.sessionID || isSessionRelated(session.id, current.sessionID, live))) changes.set(session.id, session)
      }
      const sessions = mergeBootstrapItems(result.data, changes).toSorted((left, right) => right.time.updated - left.time.updated)
      for (const session of sessions) {
        if (!isDeepStrictEqual(live.get(session.id)?.permission?.filter(rule => rule.origin !== "mode") ?? [],
          session.permission?.filter(rule => rule.origin !== "mode") ?? [])) {
          baseSessionPermissions.current.set(session.id, [...(session.permission ?? [])])
        }
      }
      return {
        ...current,
        sessions,
        // Deleted Dream sessions remain visible as run records, as in SSE handling.
        dreamSessions: sessions.filter(isDreamSession).reduce(upsertSession, current.dreamSessions),
      }
    })
  }, [client, store])

  const refreshAgents = useCallback(async () => {
    const result = await client.app.agents({}, { throwOnError: true })
    void memoryPanelData.current?.then((data) => {
      data.agents = result.data ?? []
    })
    store.setState((current) => ({ ...current, agents: result.data ?? [] }))
  }, [client, store])

  const refreshCommands = useCallback(async () => {
    const result = await client.command.list({}, { throwOnError: true })
    store.setState((current) => ({
      ...current,
      commands: result.data ?? [],
      commandsLoading: false,
      commandError: undefined,
    }))
  }, [client, store])

  const refreshSkills = useCallback(async () => {
    const result = await client.v2.skill.list({}, { throwOnError: true })
    store.setState((current) => ({ ...current, skills: result.data.data ?? [] }))
  }, [client, store])

  const setSkillMode = useCallback(async (name: string, mode: NonNullable<SkillInfo["mode"]>) => {
    const result = await client.v2.skill.updateMode({ name, mode }, { throwOnError: true })
    store.setState((current) => ({ ...current, skills: result.data.data ?? [] }))
    await refreshCommands()
  }, [client, store, refreshCommands])

  const reloadPlugins = useCallback(async () => {
    await client.config.reloadPlugins({}, { throwOnError: true })
    await Promise.all([refreshAgents(), refreshCommands(), refreshSkills()])
  }, [client, refreshAgents, refreshCommands, refreshSkills])

  const refreshProviders = useCallback(async (signal: AbortSignal) => {
    const result = await client.config.providers({}, { throwOnError: true, signal })
    if (signal.aborted) return
    const providers = result.data?.providers ?? []
    store.setState((current) => ({
      ...current,
      providers,
      models: providers.flatMap((provider) =>
        Object.values(provider.models).map((model) => ({
          providerID: provider.id,
          modelID: model.id,
          providerName: provider.name,
          model,
        })),
      ),
    }))
    return providers
  }, [client, store])

  const getMemoryPanelData = useCallback(() => {
    if (memoryPanelData.current) return memoryPanelData.current
    const request = Promise.all([
      client.path.get({}, { throwOnError: true }),
      client.project.current({}, { throwOnError: true }),
      client.global.config.get({ throwOnError: true }),
      client.config.get({}, { throwOnError: true }),
    ]).then(([paths, project, globalConfig, projectConfig]) =>
      buildMemoryPanelData({
        paths: paths.data,
        canonicalProjectRoot: project.data.worktree,
        globalConfig: globalConfig.data,
        projectConfig: projectConfig.data,
        agents: store.getState().agents,
      }),
    )
    memoryPanelData.current = request
    void request.catch(() => {
      if (memoryPanelData.current === request) memoryPanelData.current = undefined
    })
    return request
  }, [client, store])

  const getConfig = useCallback(async () => {
    const result = await client.config.get({}, { throwOnError: true })
    return result.data
  }, [client])

  const renderStatusLine = useCallback(
    async (input: Record<string, unknown>, signal?: AbortSignal) => {
      const result = await client.config.statusLine({ input }, { throwOnError: true, signal })
      return {
        configured: result.data.configured,
        ...(result.data.text === undefined ? {} : { text: result.data.text }),
        ...(typeof result.data.padding === "number" ? { padding: result.data.padding } : {}),
      }
    },
    [client],
  )

  const getDoctorDiagnostic = useCallback(async () => {
    const result = await client.config.doctor({}, { throwOnError: true })
    return result.data as DoctorDiagnostic
  }, [client])

  const getDoctorPermissionSources = useCallback(async () => {
    const sources = ["userSettings", "projectSettings", "localSettings"] as const
    const results = await Promise.all(
      sources.map((source) => client.config.permissionSource.get({ source }, { throwOnError: true })),
    )
    return results.map((result, index) => ({
      source: sources[index]!,
      permission: result.data.permission,
    }))
  }, [client])

  const getSettingsConfig = useCallback(async () => {
    const [project, global] = await Promise.all([
      client.config.get({}, { throwOnError: true }),
      client.global.config.get({ throwOnError: true }),
    ])
    return {
      project: project.data as Record<string, unknown>,
      global: global.data as Record<string, unknown>,
    }
  }, [client])

  const getOutputStyles = useCallback(async () => {
    const result = await client.config.outputStyles({}, { throwOnError: true })
    return result.data
  }, [client])

  const updateConfig = useCallback(
    async (scope: "project" | "global", config: Record<string, unknown>) => {
      if (scope === "global") {
        await client.global.config.update({ config }, { throwOnError: true })
        store.setState(state => ({ ...state,
          ...(typeof config.showRecaps === "boolean" ? { showRecaps: config.showRecaps } : {}),
          ...(typeof config.showTurnDuration === "boolean" ? { showTurnDuration: config.showTurnDuration } : {}),
        }))
        return
      }
      await client.config.update({ config }, { throwOnError: true })
    },
    [client],
  )

  const toggleEditorMode = useCallback(async () => {
    const current = store.getState().editorMode
    const next = current === "vim" ? "normal" : "vim"
    await updateConfig("global", { editorMode: next })
    store.setState((state) => ({ ...state, editorMode: next }))
    return next
  }, [store, updateConfig])

  const getMcpStatus = useCallback(async () => {
    const result = await client.mcp.inspect({}, { throwOnError: true })
    return result.data as Record<string, { status: string; error?: string }>
  }, [client])

  const getMcpProject = useCallback(async () => {
    const result = await client.mcp.project({}, { throwOnError: true })
    return { pending: result.data.pending ?? [], errors: result.data.errors ?? [] }
  }, [client])

  const approveMcpProject = useCallback(async (name: string, choice: "yes" | "yes_all" | "no") => {
    await client.mcp.approveProject({ name, choice }, { throwOnError: true })
  }, [client])

  const getMcpConfigDirectory = useCallback(async () => {
    const result = await client.path.get({}, { throwOnError: true })
    return result.data.config
  }, [client])

  const connectMcp = useCallback(
    async (name: string) => {
      await client.mcp.connect({ name }, { throwOnError: true })
    },
    [client],
  )

  const disconnectMcp = useCallback(
    async (name: string) => {
      await client.mcp.setEnabled({ name, enabled: false }, { throwOnError: true })
    },
    [client],
  )

  const enableMcp = useCallback(async (name: string) => {
    await client.mcp.setEnabled({ name, enabled: true }, { throwOnError: true })
  }, [client])

  const authenticateMcp = useCallback(
    async (name: string, signal?: AbortSignal) => {
      await client.mcp.auth.authenticate({ name }, { throwOnError: true, signal })
    },
    [client],
  )

  const removeMcpAuthentication = useCallback(
    async (name: string) => {
      await client.mcp.auth.remove({ name }, { throwOnError: true })
    },
    [client],
  )

  const connectIde = useCallback(
    async (ide: DetectedIDEInfo) => {
      const sessionID = store.getState().sessionID
      if (!sessionID) throw new Error("No active session")
      const result = await client.mcp.session.configure(
        {
          sessionID,
          servers: {
            ide: ideMcpConfig(ide),
          },
          strict: false,
        },
        { throwOnError: true },
      )
      const status = result.data.ide
      if (status?.status !== "connected") {
        throw new Error(status && "error" in status ? status.error : `Failed to connect to ${ide.name}`)
      }
      store.setState((current) => ({
        ...current,
        ideConnections: { ...current.ideConnections, [sessionID]: ide },
      }))
    },
    [client, store],
  )

  const disconnectIde = useCallback(async () => {
    const sessionID = store.getState().sessionID
    if (!sessionID) throw new Error("No active session")
    await client.mcp.session.release({ sessionID }, { throwOnError: true })
    store.setState((current) => {
      const ideConnections = { ...current.ideConnections }
      delete ideConnections[sessionID]
      return { ...current, ideConnections }
    })
  }, [client, store])

  const getTeams = useCallback(async () => {
    const result = await client.team.list({}, { throwOnError: true })
    return result.data ?? []
  }, [client])

  const sideQuestion = useCallback(
    async (question: string, signal?: AbortSignal, maxOutputTokens?: number) => {
      const sessionID = store.getState().sessionID
      if (!sessionID) throw new Error("No active session")
      const result = await client.session.sideQuestion(
        { sessionID, question, maxOutputTokens },
        { throwOnError: true, signal },
      )
      return result.data
    },
    [client, store],
  )
  const saveTurnRecap = useCallback(async (sessionID: string, messageID: string, text: string) => {
    const failure = captureTransientError(store)
    await client.session.update({ sessionID, turnRecap: { messageID, text } }, { throwOnError: true }).catch(error => {
      if (isTransientErrorSession(store, sessionID)) failure.set(error, "Could not save session recap: ")
    })
  }, [client, store])

  const getInsightsHistory = useCallback(async () => {
    const sessions: Session[] = []
    let cursor: number | undefined
    do {
      const result = await client.experimental.session.list(
        { roots: true, archived: true, limit: 100, ...(cursor ? { cursor } : {}) },
        { throwOnError: true },
      )
      sessions.push(...(result.data ?? []))
      const value = Number(result.response.headers.get("x-next-cursor"))
      cursor = Number.isFinite(value) && value > 0 ? value : undefined
    } while (cursor)
    const paths = await client.path.get({}, { throwOnError: true })
    return {
      sessions,
      loadMessages: async (session: Session) => {
        const current = store.getState().messages[session.id]
        if (current) return current
        const messages = await loadSessionMessageHistory(client, input, session.id, session.directory)
        return mergeSessionHistory(messages, session)
      },
      dataDirectory: path.join(paths.data.config, "usage-data"),
    }
  }, [client, input, store])

  const getSessionDiff = useCallback(
    async (target = store.getState().sessionID) => {
      if (!target) return []
      const result = await client.session.diff({ sessionID: target }, { throwOnError: true })
      return result.data ?? []
    },
    [client, store],
  )

  const getPlan = useCallback(async () => {
    const current = store.getState()
    const session = current.sessionID ? current.sessions.find((item) => item.id === current.sessionID) : undefined
    if (!session) return
    const paths = await client.path.get({}, { throwOnError: true })
    const planPath = planPathForSession(paths.data.plans, session)
    const result = await client.file.read({ path: planPath }, { throwOnError: true }).catch(() => undefined)
    return { path: planPath, content: result?.data.type === "text" ? result.data.content : undefined }
  }, [client, store])

  const renameSession = useCallback(
    async (title: string, targetSessionID?: string) => {
      const sessionID = targetSessionID ?? store.getState().sessionID
      if (!sessionID) return
      await client.session.update({ sessionID, title }, { throwOnError: true })
      store.setState((current) => ({
        ...current,
        sessions: current.sessions.map((session) => (session.id === sessionID ? { ...session, title, metadata: { ...session.metadata, manualTitle: title } } : session)),
      }))
    },
    [client, store],
  )

  const getResumeSessionMetadata = useCallback(
    async (session: Session, cachedOnly: boolean | "title" = false, signal?: AbortSignal) => {
      const current = store.getState().messages[session.id]
      if (cachedOnly === true && !current) return {}
      if (cachedOnly === "title" && !current) return loadResumeSessionTitle(
        { ...input, directory: session.directory }, session.id, signal ?? AbortSignal.timeout(5000),
      )
      const messages =
        current ??
        (await loadSessionMessageHistory(client, input, session.id, session.directory).then(
          (history) => mergeSessionHistory(history, session),
        ))
      const firstPrompt = resumePromptText(
        messages.filter((message) => message.info.role === "user").flatMap((message) => message.parts),
      )
      return {
        ...(firstPrompt ? { firstPrompt: claudeFirstPromptTitle(firstPrompt) } : {}),
        messageCount: messages.length,
      }
    },
    [client, input, store],
  )

  const getResumeSessions = useCallback(
    (query: ResumeSessionQuery, signal: AbortSignal) => loadResumeSessions(input, query, signal),
    [input],
  )

  const updateSessionMetadata = useCallback(
    async (metadata: Record<string, unknown>) => {
      const sessionID = store.getState().sessionID
      if (!sessionID) return
      const complete = await completeSessionMetadata(client, sessionID, metadata)
      await client.session.update({ sessionID, metadata: complete }, { throwOnError: true })
      store.setState((current) => ({
        ...current,
        sessions: current.sessions.map((session) => (session.id === sessionID ? { ...session, metadata: complete } : session)),
      }))
    },
    [client, store],
  )

  const getGoal = useCallback(async (id = store.getState().sessionID) => {
    if (!id) return null
    return (await client.session.goal({ sessionID: id }, { throwOnError: true })).data ?? null
  }, [client, store])

  const getPromptHistory = useCallback(async function* (scope: "everywhere" | "project" = "everywhere") {
    const sessions = (await client.session.list({ ...(scope === "project" ? { directory: input.directory ?? process.cwd() } : {}), roots: true, limit: 100 }, { throwOnError: true })).data ?? []
    const seen = new Set<string>()
    const entries: TimestampedHistoryEntry[] = []
    for (const session of sessions.toSorted((left, right) => right.time.updated - left.time.updated)) {
      const cached = store.getState().messages[session.id]
      const messages = cached ?? await loadSessionMessageHistory(client, input, session.id, session.directory).then((history) => mergeSessionHistory(history, session))
      for (const message of messages.toReversed()) {
        if (message.info.role !== "user") continue
        for (const part of message.parts) {
          if (part.type !== "text" || part.synthetic || part.text.startsWith("<goal-steering ") || part.metadata?.claudeType === "bash-output" || part.text.includes("<local-command-stdout>") || part.text.includes("<local-command-stderr>")) continue
          const display = part.metadata?.claudeType === "bash-input" ? `!${part.text}` : part.text.startsWith("# /loop — schedule a recurring prompt\n") ? `/loop ${part.text.slice(part.text.lastIndexOf("\n## Input\n\n") + 11)}` : part.text
          if (seen.has(display)) continue
          seen.add(display)
          entries.push({ display, timestamp: message.info.time.created, resolve: async () => ({ display, pastedContents: {} }) })
        }
      }
      if (entries.length >= 100) break
    }
    yield* entries.toSorted((left, right) => right.timestamp - left.timestamp).slice(0, 100)
  }, [client, input, store])

  const goalCommand = useCallback(
    async (args: string, replace?: number): Promise<Goal.Result> => {
      const current = store.getState()
    const existing = current.sessionID
    const isStatus = !args.trim() || args.trim().toLowerCase() === "status"
    if (!existing && isStatus) return { goal: null, message: Goal.formatStatus(null), shouldQuery: false, needsConfirmation: false }
    const agent = selectAgent(current)
      const model = selectModel(current)
      const created = !existing ? (await client.session.create({
      agent: agent?.name,
      ...(model ? { model: { providerID: model.providerID, id: model.modelID, variant: supportedVariant(model, current.variant) } } : {}),
      metadata: { permissionMode: current.permissionMode },
      permission: permissionModeRules(current.permissionMode, current.agents.some((item) => item.name === "plan" && !item.hidden)),
    }, { throwOnError: true })).data : undefined
    const sessionID = existing ?? created!.id
    if (created) {
      baseSessionPermissions.current.set(sessionID, [])
      permissionSync.current.set(sessionID, { mode: current.permissionMode, promise: Promise.resolve() })
      store.setState((state) => ({ ...state, sessionID, sessions: upsertSession(state.sessions, created) }))
    }
      const placement = created ?? current.sessions.find((session) => session.id === sessionID)
      if (
        input.host &&
        input.navigateSession &&
        placement &&
        !placement.parentID &&
        sessionID !== input.args.sessionID
      ) {
        const connection = await input.host.connect(sessionID, placement.directory)
        const target = createStodexClient({
          baseUrl: connection.url,
          headers: connection.headers,
          directory: placement.directory,
        })
        await target.v2.session.openRuntime({ sessionID }, { throwOnError: true })
        const result = (
          await target.session.goalCommand({ sessionID, arguments: args, replace }, { throwOnError: true })
        ).data!
        await input.navigateSession(sessionID, placement.directory)
        return result
      }
      if (created) await sessionRuntime.open(sessionID)
    return (await client.session.goalCommand({ sessionID, arguments: args, replace }, { throwOnError: true })).data!
    },
    [client, input.args.sessionID, input.host, input.navigateSession, sessionRuntime, store],
  )

  const getPermissionData = useCallback(async () => {
    const [config, saved] = await Promise.all([
      getSettingsConfig(),
      client.v2.permission.saved.list({}, { throwOnError: true }),
    ])
    return { ...config, saved: saved.data?.data ?? [] }
  }, [client, getSettingsConfig])

  const removeSavedPermission = useCallback(
    async (id: string) => {
      await client.v2.permission.saved.remove({ id }, { throwOnError: true })
    },
    [client],
  )

  const refreshMemoryPanelData = useCallback(() => {
    memoryPanelData.current = undefined
    return getMemoryPanelData()
  }, [getMemoryPanelData])

  const getContextData = useCallback(
    async (input: { sessionID?: string; terminalWidth?: number; compactionBoundaryID?: string }) => {
      const current = store.getState()
      const targetSession = input.sessionID
        ? current.sessions.find((session) => session.id === input.sessionID)
        : selectSession(current)
      const model = selectSessionModel(current, input.sessionID)
      const targetSessionID = input.sessionID ?? current.sessionID
      const [memory, config, skills, tools, request, context] = await Promise.all([
        (input.compactionBoundaryID ? getMemoryPanelData() : refreshMemoryPanelData()).catch(() => undefined),
        input.compactionBoundaryID ? Promise.resolve(undefined) : client.config
          .get({}, { throwOnError: true })
          .then((result) => result.data)
          .catch(() => undefined),
        input.compactionBoundaryID ? Promise.resolve(current.skills) : client.v2.skill
          .list({}, { throwOnError: true })
          .then((result) => result.data.data ?? [])
          .catch(() => []),
        model
          ? client.tool
              .list({ provider: model.providerID, model: model.modelID }, { throwOnError: true })
              .then((result) => result.data ?? [])
              .catch((error) => {
                if (input.compactionBoundaryID) throw error
                return []
              })
          : Promise.resolve([]),
        targetSessionID
          ? client.v2.session
              .contextRequest({ sessionID: targetSessionID }, { throwOnError: true })
              .then((result) => (result.data?.data as SessionContextRequest | null) ?? null)
          : Promise.resolve(null),
        input.compactionBoundaryID && targetSessionID
          ? client.v2.session.context({ sessionID: targetSessionID }, { throwOnError: true })
              .then((result) => result.data?.data)
          : Promise.resolve(undefined),
      ])
      const requestModel = request
        ? current.models.find(
            (candidate) =>
              candidate.providerID === request.model.providerID && candidate.modelID === request.model.modelID,
          )
        : undefined
      const contextModel = input.compactionBoundaryID ? requestModel ?? model : model ?? requestModel
      const data = await analyzeContext({
        messages: context?.length ? adaptSessionMessages(context, targetSession)
          : targetSessionID ? (current.messages[targetSessionID] ?? []) : [],
        request: request ?? undefined,
        requestMetadataOnly: Boolean(input.compactionBoundaryID),
        model: contextModel?.model,
        modelName: contextModel?.model.name ?? request?.model.modelID ?? "No model",
        modelID: contextModel?.model.id ?? request?.model.modelID,
        agents: current.agents,
        memoryFiles: memory?.files ?? [],
        skills,
        tools,
        paths: memory?.paths,
        compaction: config?.compaction,
        terminalWidth: input.terminalWidth,
      })
      return { ...data, contextInfo: contextModel?.model.contextInfo }
    },
    [client, getMemoryPanelData, refreshMemoryPanelData, store],
  )

  useEffect(() => {
    let disposed = false
    const estimate = () => {
      const current = store.getState()
      if (!current.sessionID || current.loading) return
      const sessionID = current.sessionID
      const boundary = contextUsageMessage(current.messages[sessionID] ?? [])
      if (!boundary || boundary.contextTokenEstimate ||
        (boundary.contextSummary === undefined && !(boundary.info.role === "assistant" && boundary.info.summary))) return
      const key = JSON.stringify([sessionID, boundary.info.id])
      if (contextEstimateRequests.current.has(key)) return
      const generation = contextRecoveryGeneration.current
      contextEstimateRequests.current.set(key, "pending")
      void getContextData({ sessionID, compactionBoundaryID: boundary.info.id }).then((data) => {
        contextEstimateRequests.current.set(key, "complete")
        store.setState((state) => {
          const latest = contextUsageMessage(state.messages[sessionID] ?? [])
          if (latest?.info.id !== boundary.info.id || latest.contextTokenEstimate) return state
          return { ...state, contextEstimates: {
            ...state.contextEstimates, [sessionID]: { messageID: boundary.info.id, tokens: data.totalTokens },
          } }
        })
      }).catch(() => {
        contextEstimateRequests.current.set(key, "failed")
        // A disconnect can be reported after the new connection is already up.
        // Consume that reconnect once; a failure in the new generation waits again.
        if (disposed || generation === contextRecoveryGeneration.current) return
        contextEstimateRequests.current.delete(key)
        estimate()
      })
    }
    const unsubscribe = store.subscribe(estimate)
    estimate()
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [getContextData, store])

  const updateMemorySettings = useCallback(
    async (config: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean }) => {
      if (
        config.autoMemoryEnabled !== undefined &&
        resolveAutoMemoryEnabled(config.autoMemoryEnabled, process.env.STODEX_DISABLE_AUTO_MEMORY) !== config.autoMemoryEnabled
      )
        throw new Error("Auto-memory is controlled by STODEX_DISABLE_AUTO_MEMORY.")
      await client.global.config.update({ config }, { throwOnError: true })
      const effective = await client.config.get({}, { throwOnError: true })
      const overrides = Object.fromEntries(
        Object.entries(config).filter(
          ([key, value]) => effective.data[key as keyof typeof config] !== undefined && effective.data[key as keyof typeof config] !== value,
        ),
      )
      if (Object.keys(overrides).length > 0) await client.config.update({ config: overrides }, { throwOnError: true })
      const cached = memoryPanelData.current
      memoryPanelData.current = undefined
      const refreshed = getMemoryPanelData()
      if (cached) memoryPanelData.current = cached
      return refreshed.then(
        (data) => {
          if (memoryPanelData.current === cached || memoryPanelData.current === refreshed) {
            memoryPanelData.current = Promise.resolve(data)
          }
          return data
        },
        (error) => {
          if (memoryPanelData.current === cached || memoryPanelData.current === refreshed) {
            memoryPanelData.current = undefined
          }
          throw error
        },
      )
    },
    [client, getMemoryPanelData],
  )

  const updateAgent = useCallback(
    async (
      name: string,
      config: {
        model?: string
        description?: string
        prompt?: string
        mode?: "subagent"
        memory?: "user" | "project" | "local"
      },
    ) => {
      await client.config.update({ config: { agent: { [name]: config } } }, { throwOnError: true })
      await refreshAgents()
    },
    [client, refreshAgents],
  )

  const openSession = useCallback(
    async (target?: string, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      if (target && input.navigateSession && target !== input.args.sessionID) {
        const session =
          store.getState().sessions.find((session) => session.id === target) ??
          (await client.session.get({ sessionID: target }, { throwOnError: true, signal })).data
        if (!session.parentID) {
          await input.navigateSession(target, session.directory, false, undefined, signal, undefined, session)
          return
        }
      }
      setTransientErrorView(store)
      const failure = captureTransientError(store)
      if (target) {
        await Promise.all([sessionRuntime.open(target), loadSession(target)]).catch((error: unknown) => {
          if (!signal?.aborted) failure.set(error)
          throw error
        })
      }
      signal?.throwIfAborted()
      if (store.getState().sessionID !== target) coordinatorRefreshVersion.current++
      const selected = store.getState().sessions.find(session => session.id === target)
      const mode = currentPermissionMode({ args: input.args, session: selected, configured: permissionModeConfig.current })
      store.setState((current) => ({
        ...current,
        sessionID: target,
        permissionMode: sessionPermissionMode(selected?.metadata, mode),
        autoModeNotice: current.sessionID === target && current.autoModeNotice,
        coordinator: current.sessionID === target ? current.coordinator : undefined,
        variant: target
          ? sessionVariant(current, target, current.sessionID === target ? current.variant : undefined)
          : supportedVariant(selectModel(current), current.variant),
      }))
      if (!target) {
        store.setState((current) => ({ ...current, coordinator: undefined }))
        return
      }
      void Promise.all([
        loadTodos(target),
        refreshCoordinator(target),
        syncSessionPermission(target, { ...store.getState(), permissionMode: mode }, failure, false, {}),
      ]).catch(failure.set)
    },
    [
      client,
      input.args.sessionID,
      input.navigateSession,
      loadSession,
      loadTodos,
      refreshCoordinator,
      sessionRuntime,
      store,
      syncSessionPermission,
    ],
  )

  const branchSession = useCallback(
    async (title?: string) => {
      const current = store.getState()
      const sessionID = current.sessionID
      if (!sessionID) return
      const source = current.sessions.find((session) => session.id === sessionID)
      const forked = await client.session.fork({ sessionID }, { throwOnError: true })
      const branchTitle = deriveBranchTitle(source?.title, title)
      await client.session.update({ sessionID: forked.data.id, title: branchTitle }, { throwOnError: true })
      await refreshSessions()
      await openSession(forked.data.id)
    },
    [client, openSession, refreshSessions, store],
  )

  const forkSubtask = useCallback(
    async (prompt: string) => {
      const sessionID = store.getState().sessionID
      if (!sessionID) throw new Error("Start a conversation before forking a subtask")
      if (!prompt.trim()) throw new Error("Provide a task for the forked subagent")
      const key = JSON.stringify([sessionID, prompt])
      const id = subtaskAdmissions.current.get(key) ?? Identifier.ascending("message")
      subtaskAdmissions.current.set(key, id)
      await client.v2.session.prompt(
        {
          sessionID,
          id,
          prompt: {
            text: `/subtask ${prompt}`,
            execution: { interactive: true },
            subtask: { agent: "fork", description: prompt.slice(0, 120), prompt, command: "subtask" },
          },
        },
        { throwOnError: true },
      )
      subtaskAdmissions.current.delete(key)
    },
    [client, store],
  )

  const rewindSession = useCallback(
    async (messageID: string, targetSessionID?: string) => {
      const sessionID = targetSessionID ?? store.getState().sessionID
      if (!sessionID) return
      const staged = await client.v2.session.revert.stage({ sessionID, messageID, boundary: "before", files: false }, { throwOnError: true })
      store.setState(current => ({ ...current, sessions: current.sessions.map(session => session.id === sessionID ? { ...session, revert: staged.data.data } : session) }))
      const current = await client.session.get({ sessionID }, { throwOnError: true })
      store.setState(state => ({ ...state, sessions: upsertSession(state.sessions, current.data) }))
      await loadSession(sessionID, true)
      await refreshSessions()
    },
    [client, loadSession, refreshSessions, store],
  )

  const coreHydrated = useRef(false)
  const sessionBootstrapEvents = useRef(new Map<string, Session | null>())
  const statusBootstrapEvents = useRef(new Map<string, SessionStatus>())
  const sessionEventVersions = useRef(new Map<string, number>())
  const sessionListRequest = useRef(0)
  const sessionStatusRequestVersion = useRef(0)
  const sessionStatusSnapshot = useRef<{ version: number; data: Record<string, SessionStatus> } | undefined>(undefined)
  const compactRequests = useRef(new Map<string, CompactionRequest>())
  const permissionBootstrapEvents = useRef(new Map<string, PermissionRequest | null>())
  const permissionHydrating = useRef(true)
  const v2PermissionIDs = useRef(new Set<string>())
  const v2QuestionIDs = useRef(new Set<string>())
  const questionBootstrapEvents = useRef(new Map<string, QuestionRequest | null>())
  const questionHydrating = useRef(true)

  const reconcileSessionStatus = useCallback(
    async (targetSessionID?: string, checkInactiveTasks = false) => {
      const requestVersion = ++sessionStatusRequestVersion.current
      const versions = new Map(sessionEventVersions.current)
      const before = store.getState()
      const children = new Set(before.sessions.filter((session) => session.parentID).map((session) => session.id))
      const result = await client.session.status().catch(() => undefined)
      if (!result?.data || requestVersion !== sessionStatusRequestVersion.current) return
      sessionStatusSnapshot.current = { version: requestVersion, data: result.data }

      const current = store.getState()
      const sessionIDs = [
        ...new Set([
          ...children,
          ...Object.keys(current.status),
          ...Object.keys(current.liveActivity),
          ...Object.keys(current.compactionProgress ?? {}),
          ...Object.keys(result.data),
        ]),
      ]
      const idle = { type: "idle" } as const
      const reconciled = Object.fromEntries(
        sessionIDs.flatMap((sessionID) =>
          (versions.get(sessionID) ?? 0) === (sessionEventVersions.current.get(sessionID) ?? 0) &&
          before.pendingInputs[sessionID] === current.pendingInputs[sessionID]
            ? [[sessionID, result.data[sessionID] ?? idle] as const]
            : [],
        ),
      )
      if (!coreHydrated.current) {
        Object.entries(reconciled).forEach(([sessionID, status]) =>
          statusBootstrapEvents.current.set(sessionID, status),
        )
      }
      store.setState((state) => {
        const status = { ...state.status, ...reconciled }
        let liveActivity = Object.fromEntries(
          Object.entries(state.liveActivity).filter(
            ([sessionID]) =>
              reconciled[sessionID]?.type !== "idle" || ((!checkInactiveTasks || !children.has(sessionID)) && (state.pendingInputs[sessionID]?.length ?? 0) > 0),
          ),
        )
        for (const [id, confirmed] of Object.entries(reconciled)) {
          if (!liveActivity[id] && confirmed.type !== "idle" && state.messages[id]) {
            liveActivity = restoreSessionActivity({ liveActivity, status }, id, state.messages[id])
          }
        }
        return {
          ...state, status, liveActivity,
          inactiveSessions: {
            ...state.inactiveSessions,
            ...Object.fromEntries(Object.entries(reconciled)
              .filter(([sessionID, status]) => children.has(sessionID) && (checkInactiveTasks || status.type !== "idle"))
              .map(([sessionID, status]) => [sessionID, status.type === "idle"])),
          },
          compactionProgress: Object.fromEntries(
            Object.entries(state.compactionProgress ?? {}).filter(
              ([sessionID]) => reconciled[sessionID]?.type !== "idle" || isPendingCompaction(compactRequests.current.get(sessionID)),
            ),
          ),
        }
      })
      return targetSessionID ? reconciled[targetSessionID] : undefined
    },
    [client, store],
  )

  useEffect(() => {
    if (input.startup) return
    const controller = new AbortController()
    bootstrapController.current = controller
    store.setState(current => ({ ...current, startupPending: !prepared, startupError: undefined }))
    coreHydrated.current = false
    sessionBootstrapEvents.current.clear()
    statusBootstrapEvents.current.clear()
    permissionBootstrapEvents.current.clear()
    questionBootstrapEvents.current.clear()
    permissionHydrating.current = true
    questionHydrating.current = true
    const versions = new Map(sessionEventVersions.current)
    let statusRequestVersion = 0
    const targeted = !prepared && input.args.sessionID && !input.args.fork && !input.args.continue
    const targetSession = targeted && input.args.sessionID
      ? client.session.get({ sessionID: input.args.sessionID }, { throwOnError: true, signal: controller.signal }).then(result => result.data)
      : undefined
    const historyController = new AbortController()
    const preview = input.startupSession
    const early = preview && preview.id === input.args.sessionID && !input.args.fork && !input.args.continue &&
      !preview.parentID && !preview.revert && !preview.metadata?.sessionWorktree && !preview.metadata?.taskIsolation &&
      !preview.metadata?.staticWorkflow && !preview.metadata?.dynamicWorkflow &&
      input.directory && path.resolve(input.directory) === path.resolve(preview.location.directory)
      ? { id: preview.id, directory: preview.location.directory, metadata: preview.metadata,
        agent: preview.agent, model: preview.model }
      : undefined
    const history = (early ? Promise.resolve(early) : targetSession)?.then(session => {
      // Runtime opening may restore isolated placement. Keep that path ordered.
      if (controller.signal.aborted || session.metadata?.sessionWorktree || session.metadata?.taskIsolation ||
        (input.directory && path.resolve(input.directory) !== path.resolve(session.directory))) return
      const before = store.getState().messages[session.id] ?? []
      const publish = early ? (projected: SessionMessage[]) => {
          if (controller.signal.aborted || historyController.signal.aborted || !projected.length) return
          store.setState(current => ({ ...current, sessionID: session.id, messages: {
            ...current.messages,
            [session.id]: mergeSessionMessages(mergeSessionHistory({ projected }, session), current.messages[session.id] ?? [], true, before),
          } }))
        } : undefined
      if (input.startupHistory) publish?.(input.startupHistory)
      return loadSessionMessageHistory(client, input, session.id, input.directory, AbortSignal.any([controller.signal, historyController.signal]), publish)
        .then(items => ({ items, before }))
    })
    // Keep an early rejection observed until the normal startup path awaits it.
    void history?.catch(() => undefined)
    const publication = Promise.withResolvers<void>()
    const reads = (early ? Promise.resolve(early) : targetSession)?.then(session => {
      if (controller.signal.aborted || session.metadata?.sessionWorktree || session.metadata?.taskIsolation ||
        session.metadata?.staticWorkflow || session.metadata?.dynamicWorkflow ||
        ("parentID" in session && session.parentID) || !input.directory ||
        path.resolve(input.directory) !== path.resolve(session.directory)) return
      const startup = { signal: controller.signal, ready: publication.promise }
      const pending = {
        sessionID: session.id,
        dynamicWorkflow: refreshDynamicWorkflow(startup),
        todos: loadTodos(session.id, startup),
        coordinator: refreshCoordinatorOnce(session.id, undefined, startup),
      }
      void pending.todos.catch(() => undefined)
      void pending.coordinator.catch(() => undefined)
      void pending.dynamicWorkflow.catch(() => undefined)
      return pending
    })
    void reads?.catch(() => undefined)
    const load = bootstrap(client, () => { statusRequestVersion = ++sessionStatusRequestVersion.current }, prepared?.core, {
      target: targetSession,
      signal: controller.signal,
      catalog: early && input.startupCatalog?.sessionID === early.id &&
        input.startupCatalog.directory === input.directory ? input.startupCatalog : undefined,
    })
    void load.recentActivity
      .then((result) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({ ...current, recentActivity: result.data ?? [] }))
      })
      .catch(() => undefined)
    void load.commands
      .then((result) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({
          ...current,
          commands: result.data ?? [],
          commandsLoading: false,
          commandError: undefined,
        }))
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({
          ...current,
          commandsLoading: false,
          commandError: errorMessage(error),
        }))
      })
    void load.skills
      .then((result) => {
        if (controller.signal.aborted) return
        store.setState((current) => ({ ...current, skills: result.data.data ?? [] }))
      })
      .catch(() => {
        if (controller.signal.aborted) return
        store.setState((current) => ({ ...current, skills: [] }))
      })
    void (async () => {
      const [providers, agents, sessions, status, permissions, questions, permissionSources] = await load.core
      if (controller.signal.aborted) return
      const nextProviders = providers.data?.providers ?? []
      const nextSessions = (sessions.data ?? []).toSorted((left, right) => right.time.updated - left.time.updated)
      const requested = input.args.sessionID
      const continued = input.args.continue ? nextSessions.find((item) => !item.parentID)?.id : undefined
      const target = requested ?? continued
      coreHydrated.current = true
      const configuredPermissionMode = permissionSources
        .map((result) => result.data.permissionMode)
        .findLast((mode): mode is Exclude<PermissionMode, "auto"> => mode !== undefined)
      const placement = nextSessions.find(session => session.id === target)
      const startupPermissionMode = currentPermissionMode({
        args: input.args,
        configured: configuredPermissionMode,
        session: placement,
      })
      const autoModeNotice = startupPermissionMode === "auto" && !input.args.permissionMode && !input.args.auto &&
        !input.args.fork && !configuredPermissionMode && !placement?.metadata?.permissionMode && input.claimAutoModeNotice?.()
      permissionModeConfig.current = configuredPermissionMode
      const ownerStatus = statusRequestVersion === sessionStatusRequestVersion.current
        ? status.data
        : sessionStatusSnapshot.current?.version === sessionStatusRequestVersion.current
          ? sessionStatusSnapshot.current.data
          : undefined
      store.setState((current) => ({
        ...current,
        loading: false,
        permissionMode: sessionPermissionMode(placement?.metadata, startupPermissionMode),
        autoModeNotice: current.autoModeNotice || autoModeNotice,
        providers: nextProviders,
        models: nextProviders.flatMap((provider) =>
          Object.values(provider.models).map((model) => ({
            providerID: provider.id,
            modelID: model.id,
            providerName: provider.name,
            model,
          })),
        ),
        agents: agents.data ?? [],
        sessions: mergeBootstrapItems(nextSessions, sessionBootstrapEvents.current).toSorted(
          (left, right) => right.time.updated - left.time.updated,
        ),
        dreamSessions: mergeBootstrapItems(nextSessions, sessionBootstrapEvents.current)
          .filter(isDreamSession).reduce(upsertSession, current.dreamSessions),
        status: Object.fromEntries([
          ...Object.entries(ownerStatus ?? current.status),
          ...statusBootstrapEvents.current,
        ]),
        inactiveSessions: {
          ...current.inactiveSessions,
          ...Object.fromEntries(nextSessions
            .filter((session) => session.parentID && ownerStatus &&
              (versions.get(session.id) ?? 0) === (sessionEventVersions.current.get(session.id) ?? 0))
            .map((session) => [session.id, (ownerStatus?.[session.id]?.type ?? "idle") === "idle"])),
        },
        permissions: mergeBootstrapItems(permissions.data ?? [], permissionBootstrapEvents.current),
        questions: mergeBootstrapItems(questions.data ?? [], questionBootstrapEvents.current),
      }))
      void client.v2.permission.request
        .list(input.directory ? { location: { directory: input.directory } } : {}, { throwOnError: true, signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return
          const requests = (result.data?.data ?? []).map(adaptV2PermissionRequest)
          requests.forEach((request) => {
            if (permissionBootstrapEvents.current.get(request.id) !== null) v2PermissionIDs.current.add(request.id)
          })
          store.setState((current) => ({
            ...current,
            permissions: mergeBootstrapItems(requests.reduce(upsertByID, current.permissions), permissionBootstrapEvents.current),
          }))
        })
        .catch(() => undefined)
        .finally(() => {
          if (controller.signal.aborted) return
          permissionHydrating.current = false
          permissionBootstrapEvents.current.clear()
        })
      void client.v2.question.request
        .list(input.directory ? { location: { directory: input.directory } } : {}, { throwOnError: true, signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return
          const requests = (result.data?.data ?? []).map(adaptV2QuestionRequest)
          requests.forEach((request) => {
            if (questionBootstrapEvents.current.get(request.id) !== null) v2QuestionIDs.current.add(request.id)
          })
          store.setState((current) => ({
            ...current,
            questions: mergeBootstrapItems(requests.reduce(upsertByID, current.questions), questionBootstrapEvents.current),
          }))
        })
        .catch(() => undefined)
        .finally(() => {
          if (controller.signal.aborted) return
          questionHydrating.current = false
          questionBootstrapEvents.current.clear()
        })
      void client.global.config
        .get({ throwOnError: true })
        .then((result) => {
          if (controller.signal.aborted) return
          store.setState((current) => ({
            ...current,
            editorMode: (result.data as { editorMode?: string } | undefined)?.editorMode === "vim" ? "vim" : "normal",
            showRecaps: (result.data as { showRecaps?: boolean } | undefined)?.showRecaps !== false,
            showTurnDuration: (result.data as { showTurnDuration?: boolean } | undefined)?.showTurnDuration !== false,
          }))
        })
        .catch(() => undefined)
      sessionBootstrapEvents.current.clear()
      if (prepared) void refreshSessions(controller.signal)
        .then(() => { if (!controller.signal.aborted) return reconcileSessionStatus(target, true) })
        .catch(() => undefined)
      const prefetched = await reads
      const dynamicWorkflow = prefetched?.dynamicWorkflow ?? refreshDynamicWorkflow()
      if (!target) {
        await dynamicWorkflow
        return
      }
      if (input.args.fork) {
        const forked = await client.session.fork({ sessionID: target }, { throwOnError: true })
        if (controller.signal.aborted) return
        if (input.navigateSession && !forked.data.parentID) {
          await input.navigateSession(forked.data.id, forked.data.directory, false, input.args.prompt)
          return
        }
        store.setState((current) => ({
          ...current,
          sessionID: forked.data.id,
          coordinator: undefined,
          variant: supportedVariant(
            current.models.find(
              (model) => model.providerID === forked.data.model?.providerID && model.modelID === forked.data.model.id,
            ),
            forked.data.model?.variant,
          ),
        }))
        baseSessionPermissions.current.set(forked.data.id, [...(forked.data.permission ?? [])])
        await Promise.all([
          dynamicWorkflow,
          refreshSessions(),
          sessionRuntime.open(forked.data.id).then(() => loadSession(forked.data.id)),
          loadTodos(forked.data.id),
          refreshCoordinator(forked.data.id),
          syncSessionPermission(forked.data.id, { ...store.getState(), permissionMode: startupPermissionMode }),
        ])
        return
      }
      if (input.navigateSession && target !== input.args.sessionID && placement && !placement.parentID) {
        await input.navigateSession(target, placement.directory, false, input.args.prompt)
        return
      }
      store.setState((current) => ({
        ...current,
        sessionID: target,
        coordinator: current.sessionID === target ? current.coordinator : undefined,
        variant: sessionVariant({ ...current, sessions: nextSessions }, target),
      }))
      // Reads overlap catalog/configuration loading, but their publication and
      // the execution-ready gate still wait for the resolved target and policy.
      publication.resolve()
      await Promise.all([
        dynamicWorkflow,
        sessionRuntime.open(target).then(() => {
          if (controller.signal.aborted) return
          return loadSession(target, false, false, history ? { history, signal: controller.signal, controller: historyController } : undefined)
        }),
        prefetched?.sessionID === target ? prefetched.todos : loadTodos(target),
        prefetched?.sessionID === target ? prefetched.coordinator : refreshCoordinator(target),
        syncSessionPermission(target, { ...store.getState(), permissionMode: startupPermissionMode }, undefined, false, { confirmed: placement }),
      ])
      if (targeted && !controller.signal.aborted) void refreshSessions(controller.signal)
        .then(() => { if (!controller.signal.aborted) return reconcileSessionStatus(target, true) })
        .catch(() => undefined)
    })().then(() => {
      if (controller.signal.aborted) return
      store.setState(current => ({ ...current, startupPending: false, startupError: undefined }))
    }).catch((error) => {
      if (controller.signal.aborted) return
      if (history || reads) controller.abort()
      const message = cliErrorMessage(error) ?? errorMessage(error)
      if (prepared) {
        store.setState((current) => ({ ...current, loading: false, error: message }))
        return
      }
      store.setState((current) => ({ ...current, loading: false, startupPending: true, startupError: message }))
    }).finally(() => publication.resolve())
    return () => { controller.abort(); publication.resolve() }
  }, [
    client,
    input.startup,
    input.startupSession,
    input.startupCatalog,
    input.startupHistory,
    startupRevision,
    input.args.continue,
    input.args.fork,
    input.args.prompt,
    input.args.sessionID,
    input.navigateSession,
    loadSession,
    loadTodos,
    refreshCoordinator,
    refreshCoordinatorOnce,
    refreshDynamicWorkflow,
    refreshSessions,
    reconcileSessionStatus,
    prepared,
    sessionRuntime,
    store,
    syncSessionPermission,
  ])

  useEffect(() => {
    if (input.startup || closingRuntime.current) return
    const controller = new AbortController()
    let unsubscribe: (() => void) | undefined
    eventStream.current = controller
    let recovery: Promise<void> | undefined
    let providersPending = false
    let providersRefreshing = false
    const refreshCatalog = () => {
      providersPending = true
      // Bootstrap owns the first snapshot. Apply later catalog snapshots only
      // after it finishes, and coalesce updates received during a request.
      if (providersRefreshing || !coreHydrated.current || controller.signal.aborted) return
      providersRefreshing = true
      void (async () => {
        while (providersPending && !controller.signal.aborted) {
          providersPending = false
          await refreshProviders(controller.signal)
        }
      })().catch(() => undefined).finally(() => {
        providersRefreshing = false
        if (providersPending && !controller.signal.aborted) refreshCatalog()
      })
    }
    const unsubscribeProviders = store.subscribe(() => {
      if (providersPending && !providersRefreshing) refreshCatalog()
    })
    const statusReconciliationTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const taskListTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const scheduleStatusReconciliation = (sessionID: string, delay = 250) => {
      const existing = statusReconciliationTimers.get(sessionID)
      if (existing) clearTimeout(existing)
      statusReconciliationTimers.set(
        sessionID,
        setTimeout(() => {
          statusReconciliationTimers.delete(sessionID)
          void reconcileSessionStatus(sessionID).then((status) => {
            if (controller.signal.aborted) return
            const current = store.getState()
            const pending = (current.pendingInputs[sessionID]?.length ?? 0) > 0
            const replies = sessionReplyReconciliations.current.get(sessionID)
            const boundaryPending = sessionDurableBoundaryReconciliations.current.has(sessionID)
            const childHistoryPending = Boolean(
              current.sessions.find((session) => session.id === sessionID)?.parentID &&
                !loadedSessionMessages.current.has(sessionID),
            )
            if (status?.type === "idle" && replies) {
              const messages = current.messages[sessionID] ?? []
              Array.from(replies)
                .filter((messageID) => {
                  const index = messages.findIndex(
                    (message) => message.info.role === "user" && message.info.id === messageID,
                  )
                  return (
                    index >= 0 &&
                    messages
                      .slice(index + 1)
                      .some(
                        (message) =>
                          message.info.role === "assistant" &&
                          (message.info.error !== undefined ||
                            (message.info.finish !== undefined && message.info.finish !== "tool-calls")),
                      )
                  )
                })
                .forEach((messageID) => replies.delete(messageID))
              if (replies.size === 0) sessionReplyReconciliations.current.delete(sessionID)
            }
            const awaitingReply = (sessionReplyReconciliations.current.get(sessionID)?.size ?? 0) > 0
            if (status?.type === "idle" && (pending || awaitingReply || boundaryPending || childHistoryPending)) {
              void loadSession(sessionID, true, true).catch(() => undefined)
            }
            if (status?.type === "idle" && !pending && !awaitingReply && !boundaryPending && !childHistoryPending)
              return
            if (
              !current.liveActivity[sessionID] &&
              !pending &&
              !awaitingReply &&
              !boundaryPending &&
              !childHistoryPending
            )
              return
            scheduleStatusReconciliation(sessionID, 1_000)
          })
        }, delay),
      )
    }
    const recover = () => {
      refreshCatalog()
      contextRecoveryGeneration.current++
      // Retry incomplete context hydration only after an explicit reconnect,
      // not on ordinary transcript/status updates while the connection is down.
      contextEstimateRequests.current.forEach((status, key) => {
        if (status === "failed") contextEstimateRequests.current.delete(key)
      })
      if (recovery) return recovery
      const request = (async () => {
        await refreshSessions().catch(() => undefined)
        if (controller.signal.aborted) return
        const current = store.getState()
        const sessionIDs = [
          ...new Set(
            [
              current.sessionID,
              ...relatedSessionIDs.current,
              ...current.sessions.flatMap((session) => (session.parentID === current.sessionID ? [session.id] : [])),
            ].filter((sessionID): sessionID is string => sessionID !== undefined),
          ),
        ]
        await Promise.all([
          reconcileSessionStatus(current.sessionID, true),
          refreshCoordinator(current.sessionID).catch(() => undefined),
          refreshDynamicWorkflow(),
          ...sessionIDs.flatMap((sessionID) => [
            loadSession(sessionID, true, true).catch(() => undefined),
            loadTodos(sessionID).catch(() => undefined),
          ]),
        ])
      })().finally(() => {
        if (recovery === request) recovery = undefined
      })
      recovery = request
      return request
    }
    statusReconciliationScheduler.current = scheduleStatusReconciliation
    let preparedReconciled = false
    let reconnecting = false
    const reconcilePrepared = () => {
      if (!prepared || preparedReconciled) return
      preparedReconciled = true
      // A tool result or older message can change while the last message stays
      // identical. Reconcile the complete snapshot once the event stream is
      // attached; subsequent durable events use the coalesced refresh path.
      void loadSession(prepared.sessionID, true, true).catch(() => {
        if (!controller.signal.aborted) preparedReconciled = false
      })
    }
    const handle = (global: GlobalEvent) => {
      if (controller.signal.aborted) return
      const event = global.payload
      if (event.type === "server.connected") {
        refreshCatalog()
        if (reconnecting) {
          reconnecting = false
          // Subscribe before reading history, so events published during the
          // recovery snapshot are merged instead of falling into another gap.
          void recover().catch(() => undefined)
          return
        }
        reconcilePrepared()
        return
      }
      if (event.type === "catalog.updated") {
        if (global.directory === undefined || !input.directory || global.directory === input.directory) refreshCatalog()
        return
      }
      // Task lists may be shared across sessions. Match their explicit identity,
      // not the publishing process's current directory.
      if (event.type === "task.list.updated") {
        taskListVersions.current.set(event.properties.listID, (taskListVersions.current.get(event.properties.listID) ?? 0) + 1)
        const current = store.getState()
        const targets = new Set([current.sessionID, ...Object.keys(current.taskLists ?? {})])
        for (const target of targets) {
          if (!target || (current.taskLists?.[target]?.listID ?? target) !== event.properties.listID) continue
          taskListRequests.current.delete(target)
          clearTimeout(taskListTimers.get(target))
          taskListTimers.set(target, setTimeout(() => {
            taskListTimers.delete(target)
            void loadTaskList(target)
          }, 50))
        }
        return
      }
      if (input.directory && global.directory !== input.directory) {
        // V2 events emitted by process-global maintenance fibers may not carry
        // a routed directory. Keep the isolation boundary while accepting
        // child-session events belonging to the active host session.
        if (global.directory !== undefined) return
        const properties = "properties" in event ? event.properties : undefined
        const sessionID =
          typeof properties === "object" && properties !== null && "sessionID" in properties
            ? properties.sessionID
            : undefined
        const state = store.getState()
        const activeSessionID = state.sessionID
        if (relatedRootSessionID.current !== activeSessionID) {
          relatedRootSessionID.current = activeSessionID
          relatedSessionIDs.current.clear()
        }
        const sessions = new Map(state.sessions.map((session) => [session.id, session]))
        const eventInfo =
          typeof properties === "object" &&
          properties !== null &&
          "info" in properties &&
          typeof properties.info === "object" &&
          properties.info !== null
            ? (properties.info as Record<string, unknown>)
            : undefined
        const candidateID =
          typeof sessionID === "string" ? sessionID : typeof eventInfo?.id === "string" ? eventInfo.id : undefined
        const candidateParentID = typeof eventInfo?.parentID === "string" ? eventInfo.parentID : undefined
        const related =
          candidateID !== undefined &&
          (candidateID === activeSessionID ||
            relatedSessionIDs.current.has(candidateID) ||
            (activeSessionID !== undefined && state.agentMembers?.[activeSessionID]?.some(member => member.childID === candidateID)) ||
            (activeSessionID !== undefined && isSessionRelated(candidateID, activeSessionID, sessions)) ||
            (candidateParentID !== undefined &&
              activeSessionID !== undefined &&
              (candidateParentID === activeSessionID ||
                isSessionRelated(candidateParentID, activeSessionID, sessions))))
        if (!related) return
        if (candidateID !== undefined) relatedSessionIDs.current.add(candidateID)
      }
      if (event.type === "sync") return
      if (event.type === "session.next.agent-task.reserved" || event.type === "session.next.agent-task.claimed" ||
          event.type === "session.next.agent-task.settled") {
        const active = store.getState().sessionID
        const members = active ? store.getState().agentMembers?.[active] : undefined
        const owner = event.type === "session.next.agent-task.reserved" ? event.properties.task.source.parentSessionID : event.properties.sessionID
        if (active && (owner === active || members?.some(member => member.childID === owner || member.taskID ===
          (event.type === "session.next.agent-task.reserved" ? event.properties.task.taskID : event.properties.taskID)))) {
          void loadAgentMembers(active)
        }
      }
      if (event.type === "session.next.compaction.started" || event.type === "session.next.compaction.ended" ||
          event.type === "session.next.compaction.failed") {
        const target = event.properties.sessionID
        const notice = store.getState().unconfirmedCompaction?.[target]
        if (compactionErrors.current.get(target)?.previous.has(event.properties.messageID)) return
        if (notice && (event.properties.timestamp < notice.info.time.created ||
            (event.type === "session.next.compaction.started" && notice.info.id === `${event.properties.messageID}_unconfirmed`))) return
        compactReads.current.delete(target)
        if (notice) store.setState(current => ({
          ...current, unconfirmedCompaction: { ...current.unconfirmedCompaction, [target]: undefined },
        }))
      }
      const properties = "properties" in event ? event.properties : undefined
      const eventSessionID =
        typeof properties === "object" && properties !== null && "sessionID" in properties
          ? properties.sessionID
          : undefined
      if (typeof eventSessionID === "string") {
        sessionEventVersions.current.set(eventSessionID, (sessionEventVersions.current.get(eventSessionID) ?? 0) + 1)
      }
      if (event.type === "session.created" || event.type === "session.updated") {
        const id = event.properties.info.id
        const previous = store.getState().sessions.find(session => session.id === id)
        // Mode-only acknowledgements must not replace a queued /add-dir grant.
        // Explicit server rule changes do replace the old permission snapshot.
        if (!isDeepStrictEqual(previous?.permission?.filter(rule => rule.origin !== "mode") ?? [],
          event.properties.info.permission?.filter(rule => rule.origin !== "mode") ?? [])) {
          baseSessionPermissions.current.set(id, [...(event.properties.info.permission ?? [])])
        }
        const mode = sessionPermissionMode(event.properties.info.metadata, store.getState().permissionMode)
        if (!permissionWrites.current.has(id)) {
          confirmedPermissionModes.current.set(id, mode)
          if (permissionSync.current.get(id)?.mode !== mode) permissionSync.current.delete(id)
        }
        sessionEventVersions.current.set(id, (sessionEventVersions.current.get(id) ?? 0) + 1)
        if (!coreHydrated.current) sessionBootstrapEvents.current.set(event.properties.info.id, event.properties.info)
        store.setState((current) => ({
          ...current,
          permissionMode: current.sessionID === id && !permissionWrites.current.has(id) ? mode : current.permissionMode,
          sessions: upsertSession(current.sessions, event.properties.info),
          dreamSessions: isDreamSession(event.properties.info)
            ? upsertSession(current.dreamSessions, event.properties.info)
            : current.dreamSessions,
          variant:
            current.sessionID === event.properties.info.id
              ? current.modelID && current.modelID !== `${event.properties.info.model?.providerID}/${event.properties.info.model?.id}`
                ? current.variant
                : supportedVariant(
                  current.models.find(
                    (model) =>
                      model.providerID === event.properties.info.model?.providerID &&
                      model.modelID === event.properties.info.model.id,
                  ),
                  current.variant ?? event.properties.info.model?.variant,
                )
              : current.variant,
        }))
        return
      }
      if (event.type === "session.next.model.switched") {
        store.setState((current) => ({
          ...current,
          sessions: current.sessions.map((session) => session.id === event.properties.sessionID
            ? { ...session, model: event.properties.model }
            : session),
        }))
        return
      }
      if (event.type === "session.deleted") {
        const id = event.properties.info.id
        sessionEventVersions.current.set(id, (sessionEventVersions.current.get(id) ?? 0) + 1)
        clearCompactionCompletion(store, event.properties.info.id)
        setCompactionProgress(store, event.properties.info.id)
        if (!coreHydrated.current) sessionBootstrapEvents.current.set(event.properties.info.id, null)
        sessionReplyReconciliations.current.delete(event.properties.info.id)
        sessionDurableBoundaryReconciliations.current.delete(event.properties.info.id)
        store.setState((current) => ({
          ...current,
          sessionID: current.sessionID === event.properties.info.id ? undefined : current.sessionID,
          coordinator: current.sessionID === event.properties.info.id ? undefined : current.coordinator,
          sessions: current.sessions.filter((item) => item.id !== event.properties.info.id),
          dreamSessions: isDreamSession(event.properties.info)
            ? upsertSession(current.dreamSessions, event.properties.info)
            : current.dreamSessions,
          todos: Object.fromEntries(Object.entries(current.todos).filter(([id]) => id !== event.properties.info.id)),
          taskLists: Object.fromEntries(Object.entries(current.taskLists ?? {}).filter(([id]) => id !== event.properties.info.id)),
          liveActivity: Object.fromEntries(
            Object.entries(current.liveActivity ?? {}).filter(([id]) => id !== event.properties.info.id),
          ),
          hookActivities: Object.fromEntries(
            Object.entries(current.hookActivities ?? {}).filter(([id]) => id !== event.properties.info.id),
          ),
          pendingInputs: Object.fromEntries(
            Object.entries(current.pendingInputs).filter(([id]) => id !== event.properties.info.id),
          ),
        }))
        return
      }
      if (event.type === "session.status") {
        if (event.properties.status.type !== "idle") clearInactiveSession(store, event.properties.sessionID)
        if (event.properties.status.type === "idle") {
          if (!isPendingCompaction(compactRequests.current.get(event.properties.sessionID))) {
            setCompactionProgress(store, event.properties.sessionID)
          }
          const timer = statusReconciliationTimers.get(event.properties.sessionID)
          if (timer) clearTimeout(timer)
          statusReconciliationTimers.delete(event.properties.sessionID)
          scheduleStatusReconciliation(event.properties.sessionID)
        }
        if (!coreHydrated.current)
          statusBootstrapEvents.current.set(event.properties.sessionID, event.properties.status)
        store.setState((current) => {
          const id = event.properties.sessionID
          const status = { ...current.status, [id]: event.properties.status }
          const liveActivity = !current.liveActivity[id] && event.properties.status.type !== "idle" && current.messages[id]
            ? restoreSessionActivity({ liveActivity: current.liveActivity, status }, id, current.messages[id])
            : current.liveActivity
          return { ...current, status, liveActivity }
        })
        return
      }
      if (event.type === "session.error" && event.properties.sessionID) {
        clearCompactionCompletion(store, event.properties.sessionID)
        const progress = store.getState().compactionProgress?.[event.properties.sessionID]
        setCompactionProgress(store, event.properties.sessionID)
        if (event.properties.error && event.properties.error.name !== "MessageAbortedError") {
          if (isTransientErrorSession(store, event.properties.sessionID)) {
            captureTransientError(store).set(event.properties.error.data, progress ? "Compaction failed: " : "")
          }
        }
      }
      if (event.type === "message.updated") {
        store.setState((current) => ({ ...current, messages: updateMessage(current.messages, event.properties.info) }))
        return
      }
      if (event.type === "message.removed") {
        store.setState((current) => ({
          ...current,
          messages: {
            ...current.messages,
            [event.properties.sessionID]: (current.messages[event.properties.sessionID] ?? []).filter(
              (item) => item.info.id !== event.properties.messageID,
            ),
          },
        }))
        return
      }
      if (event.type === "message.part.updated") {
        if (event.properties.part.type === "compaction") memoryPanelData.current = undefined
        store.setState((current) => ({ ...current, messages: updatePart(current.messages, event.properties.part) }))
        return
      }
      if (event.type === "message.part.delta") {
        store.setState((current) => ({
          ...current,
          messages: appendPartDelta(
            current.messages,
            event.properties.sessionID,
            event.properties.messageID,
            event.properties.partID,
            event.properties.field,
            event.properties.delta,
          ),
        }))
        return
      }
      if (event.type === "session.next.prompt.admitted") {
        if (event.properties.held) return
        store.setState((current) => ({
          ...current,
          pendingInputs: {
            ...current.pendingInputs,
            [event.properties.sessionID]: upsertPendingInput(current.pendingInputs[event.properties.sessionID] ?? [], {
              id: event.properties.messageID,
              delivery: event.properties.delivery,
            }),
          },
        }))
        ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        return
      }
      if (event.type === "session.next.prompt.decided") {
        const request = sessionPromptRequests.current.get(event.properties.messageID)
        if (request?.sessionID === event.properties.sessionID && event.properties.decision === "cancel") request.executionObserved.resolve()
        store.setState((current) => ({
          ...current,
          pendingInputs: removePendingInput(
            current.pendingInputs,
            event.properties.sessionID,
            event.properties.messageID,
          ),
        }))
        return
      }
      if (event.type === "session.next.title.updated") {
        store.setState((current) => ({
          ...current,
          sessions: current.sessions.map((session) =>
            session.id === event.properties.sessionID && session.title === event.properties.previousTitle
              ? { ...session, title: event.properties.title }
              : session,
          ),
        }))
        return
      }
      if (event.type === "session.next.message.copied") {
        void loadSession(event.properties.sessionID).catch(() => undefined)
        return
      }
      if (event.type === "session.next.prompted") {
        const request = sessionPromptRequests.current.get(event.properties.messageID)
        if (request?.sessionID === event.properties.sessionID) request.executionObserved.resolve()
        store.setState((current) => {
          const id = event.properties.sessionID
          const previous = current.sessions.find(session => session.id === id)?.revert
          const committed = previous && typeof event.properties.revertRevision === "string" &&
            (previous.revision ?? "") === event.properties.revertRevision
          return {
            ...current,
            pendingInputs: removePendingInput(current.pendingInputs, id, event.properties.messageID),
            ...(committed ? {
              sessions: current.sessions.map(session => session.id === id ? { ...session, revert: undefined } : session),
              messages: { ...current.messages, [id]: [
                ...visibleSessionMessages(current.messages[id] ?? [], previous).filter(message => message.info.id !== event.properties.messageID),
                ...(current.messages[id] ?? []).filter(message => message.info.id === event.properties.messageID),
              ] },
            } : {}),
          }
        })
        ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        const metadata = event.properties.metadata
        const origin = metadata?.origin
        if (metadata?.ordinaryTaskProgress === true && typeof origin === "object" && origin !== null &&
          "kind" in origin && origin.kind === "agent-message") {
          void loadSession(event.properties.sessionID, true).catch(() => undefined)
        }
        return
      }
      if (event.type === "session.next.step.started") {
        if (store.getState().messages[event.properties.sessionID]?.some(({ info }) =>
          info.id === event.properties.assistantMessageID && info.role === "assistant" && info.time.completed !== undefined,
        )) return
        clearTransientProviderError(store, event.properties.sessionID)
        // Automatic compaction can continue before its completion is painted.
        // Let the UI finish that tail while the next provider turn runs.
        const compact = compactionErrors.current.get(event.properties.sessionID)
        if (compact) compact.superseded = true
        setCompactionProgress(store, event.properties.sessionID)
        const activity = ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        if (activity.assistantMessageID !== event.properties.assistantMessageID) activity.streamingParts = undefined
        activity.assistantMessageID = event.properties.assistantMessageID
        setLiveActivityMode(store, event.properties.sessionID, "requesting", event.properties.timestamp)
        store.setState((current) => ({
          ...current,
          messages: ensureProjectedAssistantMessage(
            current.messages,
            current.sessions,
            event.properties.sessionID,
            event.properties.assistantMessageID,
            event.properties.timestamp,
            event.properties.agent,
            event.properties.model,
          ),
        }))
        return
      }
      if (event.type === "session.next.step.ended") {
        sessionDurableBoundaryReconciliations.current.set(event.properties.sessionID, {
          assistantMessageID: event.properties.assistantMessageID,
          timestamp: event.properties.timestamp,
        })
        store.setState((current) => ({
          ...current,
          liveActivity: current.liveActivity[event.properties.sessionID]?.assistantMessageID === event.properties.assistantMessageID
            ? {
                ...current.liveActivity,
                [event.properties.sessionID]: {
                  ...current.liveActivity[event.properties.sessionID],
                  streamingParts: undefined,
                },
              }
            : current.liveActivity,
          messages: settleProjectedAssistantMessage(
            ensureProjectedAssistantMessage(
              current.messages,
              current.sessions,
              event.properties.sessionID,
              event.properties.assistantMessageID,
              event.properties.timestamp,
            ),
            event.properties.sessionID,
            event.properties.assistantMessageID,
            event.properties.timestamp,
            event.properties.finish,
            event.properties.cost,
            event.properties.tokens,
            event.properties.usageKnown,
            event.properties.costKnown,
          ),
        }))
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        scheduleStatusReconciliation(event.properties.sessionID)
        return
      }
      if (event.type === "session.next.retried") {
        if (event.properties.compactionMessageID) {
          const progress = store.getState().compactionProgress?.[event.properties.sessionID]
          const attempt = compactionErrors.current.get(event.properties.sessionID)
          if (!progress || progress.messageID !== event.properties.compactionMessageID ||
            attempt?.messageID !== event.properties.compactionMessageID || attempt.ended || attempt.superseded ||
            attempt.request?.cancelled || attempt.request?.failureReported) return
          store.setState((current) => ({
            ...current,
            compactionProgress: {
              ...current.compactionProgress,
              [event.properties.sessionID]: {
                ...progress,
                retry: {
                  attempt: event.properties.attempt,
                  maxRetries: event.properties.maxRetries,
                  delayMs: event.properties.delayMs,
                  startedAt: event.properties.timestamp,
                  error: event.properties.error.message,
                },
              },
            },
          }))
          return
        }
        const activity = setLiveActivityMode(
          store,
          event.properties.sessionID,
          "requesting",
          event.properties.timestamp,
        )
        store.setState((current) => ({
          ...current,
          liveActivity: {
            ...current.liveActivity,
            [event.properties.sessionID]: {
              ...activity,
              retry: {
                attempt: event.properties.attempt,
                maxRetries: event.properties.maxRetries,
                delayMs: event.properties.delayMs,
                startedAt: event.properties.timestamp,
                error: event.properties.error.message,
              },
            },
          },
        }))
        return
      }
      if (event.type === "session.next.reasoning.started" || event.type === "session.next.text.started") {
        if (!canStreamText(store.getState(), event.properties)) return
        const kind = event.type === "session.next.reasoning.started" ? "reasoning" : "text"
        const id = "reasoningID" in event.properties ? event.properties.reasoningID : event.properties.textID
        const key = `${kind}:${id}`
        const { sessionID, assistantMessageID, timestamp } = event.properties
        const activity = ensureLiveActivity(store, sessionID, timestamp)
        const parts = activity.streamingParts ?? restoredStreamParts(
          undefined, store.getState().messages[sessionID]?.find(message => message.info.id === assistantMessageID),
        )
        const previous = parts?.get(key)
        if (!previous) activity.fragmentLengths.set(key, 0)
        const hidden = event.type === "session.next.reasoning.started" && redactedReasoning(event.properties.providerMetadata)
        store.setState(current => ({
          ...current,
          liveActivity: {
            ...current.liveActivity,
            [sessionID]: {
              ...activity,
              assistantMessageID,
              mode: event.type === "session.next.reasoning.started" ? "thinking" : "responding",
              retry: undefined,
              streamingParts: new Map(parts).set(key,
                hidden ? { text: "", ended: true, redacted: true } :
                  { ...previous, text: previous?.text ?? "", unverified: false,
                    ...(kind === "reasoning" && { startedAt: previous?.startedAt ?? timestamp }) }),
            },
          },
        }))
        return
      }
      if (event.type === "session.next.reasoning.delta" || event.type === "session.next.text.delta") {
        const { sessionID, assistantMessageID, offset, delta, timestamp } = event.properties
        const key = "reasoningID" in event.properties ? `reasoning:${event.properties.reasoningID}` : `text:${event.properties.textID}`
        const current = store.getState()
        if (!canStreamText(current, event.properties)) {
          // The connection may have missed the transition to a new turn. A
          // refresh started before this delta can also lack its latest prefix.
          if (!current.messages[sessionID]?.some(message => message.info.id === assistantMessageID)) {
            void loadSession(sessionID, true).catch(() => undefined)
          }
          return
        }
        const activity = current.liveActivity[sessionID] ?? ensureLiveActivity(store, sessionID, timestamp)
        const parts = activity.streamingParts ?? restoredStreamParts(
          undefined, current.messages[sessionID]?.find(message => message.info.id === assistantMessageID),
        )
        const previous = parts?.get(key)
        // A delta has no visibility metadata. On reconnect its start may have
        // been missed, even when offset is zero. Only a start or snapshot can
        // authorize painting this reasoning block.
        const unverified = !previous && event.type === "session.next.reasoning.delta"
        const part = appendLiveText(unverified ? { text: "", unverified: true } : previous, delta, offset)
        if (previous === part && parts === activity.streamingParts) return
        activity.responseLengthRef.current += part.text.length - (previous?.text.length ?? 0)
        activity.fragmentLengths.set(key, part.text.length)
        store.setState((current) => ({
          ...current,
          liveActivity: {
            ...current.liveActivity,
            [sessionID]: { ...activity, assistantMessageID, streamingParts: new Map(parts).set(key, part) },
          },
        }))
        if (unverified || (part.pending?.size && !previous?.pending?.size)) {
          queueMicrotask(async () => {
            // A read started before the gap may have captured an older snapshot.
            await sessionMessageLoads.current.get(sessionID)?.catch(() => undefined)
            if (controller.signal.aborted) return
            const live = store.getState().liveActivity[sessionID]
            const block = live?.streamingParts?.get(key)
            if (live?.assistantMessageID === assistantMessageID && (block?.unverified || block?.pending?.size)) {
              void loadSession(sessionID, true).catch(() => undefined)
            }
          })
        }
        return
      }
      if (event.type === "session.next.reasoning.ended" || event.type === "session.next.text.ended") {
        const { sessionID, assistantMessageID, timestamp } = event.properties
        const reasoning = event.type === "session.next.reasoning.ended"
        const id = "reasoningID" in event.properties ? event.properties.reasoningID : event.properties.textID
        const kind = reasoning ? "reasoning" : "text"
        const key = `${kind}:${id}`
        const metadata = reasoning ? event.properties.providerMetadata : undefined
        const snapshot = store.getState()
        const saved = reasoning
          ? snapshot.messages[sessionID]?.find(message => message.info.id === assistantMessageID)?.parts.find(part => part.id === id && part.type === "reasoning")
          : undefined
        const live = snapshot.liveActivity[sessionID]
        const previous = live?.assistantMessageID === assistantMessageID ? live.streamingParts?.get(key) : undefined
        const hidden = reasoning && (
          redactedReasoning(metadata) || previous?.redacted === true ||
          (saved?.type === "reasoning" && redactedReasoningPart(saved.metadata))
        )
        if (reasoning && !hidden && !saved && (!previous || previous.unverified)) {
          // An end can carry a signature without repeating a hidden start.
          // Let the authoritative part supply both the text and the visibility.
          void loadSession(sessionID, true).catch(() => undefined)
          return
        }
        const text = hidden ? "" : event.properties.text
        const activity = canStreamText(snapshot, event.properties)
          ? settleLiveActivityFragment(store, sessionID, key, text, timestamp)
          : undefined
        store.setState((current) => ({
          ...current,
          // Hold the final fragments until the transcript adopts the durable row at step.ended.
          liveActivity: activity ? {
            ...current.liveActivity,
            [sessionID]: { ...activity, assistantMessageID, streamingParts: new Map(activity.streamingParts).set(key, { text, ended: true, redacted: hidden }) },
          } : current.liveActivity,
          messages: setProjectedAssistantPartText(
            ensureProjectedAssistantPart(current.messages, current.sessions, sessionID, assistantMessageID, id, kind, previous?.startedAt ?? timestamp),
            sessionID, assistantMessageID, id, text, reasoning ? timestamp : undefined, metadata, hidden,
          ),
        }))
        return
      }
      if (event.type === "session.next.tool.input.started") {
        if (!canStreamText(store.getState(), event.properties)) return
        const activity = ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        activity.fragmentLengths.set(`tool:${event.properties.callID}`, 0)
        activity.assistantMessageID = event.properties.assistantMessageID
        activity.latestTool = event.properties.name
        setLiveActivityMode(store, event.properties.sessionID, "tool-input", event.properties.timestamp)
        return
      }
      if (event.type === "session.next.tool.input.delta") {
        appendLiveActivityDelta(
          store,
          event.properties.sessionID,
          `tool:${event.properties.callID}`,
          event.properties.delta,
          event.properties.timestamp,
        )
        return
      }
      if (event.type === "session.next.tool.input.ended") {
        settleLiveActivityFragment(
          store,
          event.properties.sessionID,
          `tool:${event.properties.callID}`,
          event.properties.text,
          event.properties.timestamp,
        )
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.tool.called") {
        const activity = ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        activity.activeTools.set(event.properties.callID, event.properties.tool)
        activity.latestTool = event.properties.tool
        setLiveActivityMode(store, event.properties.sessionID, "tool-use", event.properties.timestamp)
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.tool.success" || event.type === "session.next.tool.failed") {
        const activity = ensureLiveActivity(store, event.properties.sessionID, event.properties.timestamp)
        activity.activeTools.delete(event.properties.callID)
        setLiveActivityMode(store, event.properties.sessionID, "tool-use", event.properties.timestamp)
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.hook.started") {
        const phase = event.properties.hookEvent
        if (
          phase === "PreCompact" ||
          phase === "PostCompact" ||
          (phase === "SessionStart" && store.getState().compactionProgress?.[event.properties.sessionID])
        ) {
          setCompactionProgress(store, event.properties.sessionID, phase, event.properties.timestamp)
        }
        store.setState((current) => ({
          ...current,
          hookActivities: {
            ...current.hookActivities,
            [event.properties.sessionID]: upsertHookActivity(current.hookActivities[event.properties.sessionID] ?? [], {
              hookID: event.properties.hookID,
              hookName: event.properties.hookName,
              hookEvent: event.properties.hookEvent,
              ...(event.properties.toolUseID ? { toolUseID: event.properties.toolUseID } : {}),
              resolved: false,
            }),
          },
        }))
        return
      }
      if (event.type === "session.next.hook.progress") {
        store.setState((current) => ({
          ...current,
          hookActivities: {
            ...current.hookActivities,
            [event.properties.sessionID]: upsertHookActivity(current.hookActivities[event.properties.sessionID] ?? [], {
              hookID: event.properties.hookID,
              hookName: event.properties.hookName,
              hookEvent: event.properties.hookEvent,
              ...(event.properties.toolUseID ? { toolUseID: event.properties.toolUseID } : {}),
              resolved: false,
            }),
          },
        }))
        return
      }
      if (event.type === "session.next.hook.response") {
        store.setState((current) => ({
          ...current,
          hookActivities: {
            ...current.hookActivities,
            [event.properties.sessionID]: resolveHookActivity(
              current.hookActivities[event.properties.sessionID] ?? [],
              event.properties.hookID,
            ),
          },
        }))
        return
      }
      if (event.type === "session.next.synthetic") {
        if (!event.properties.text && event.properties.metadata?.checklistPlacement !== undefined) return
        const hook = hookActivityFromMetadata(event.properties.metadata)
        if (hook) {
          store.setState((current) => ({
            ...current,
            hookActivities: {
              ...current.hookActivities,
              [event.properties.sessionID]: upsertHookActivity(
                current.hookActivities[event.properties.sessionID] ?? [],
                hook,
              ),
            },
          }))
        }
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.compaction.started") {
        const previous = compactionErrors.current.get(event.properties.sessionID)
        if (previous?.previous.has(event.properties.messageID)) return
        if (previous?.messageID === event.properties.messageID && previous.ended) return
        if (previous?.messageID !== event.properties.messageID) {
          const candidate = event.properties.requestID
            ? compactionRequestsByID.current.get(event.properties.requestID)
            : undefined
          const request = candidate?.sessionID === event.properties.sessionID ? candidate : undefined
          if (!request && store.getState().messages[event.properties.sessionID]?.some(message =>
            message.info.id === event.properties.messageID && message.parts.some(part => part.type === "compaction"),
          )) return
          clearCompactionCompletion(store, event.properties.sessionID)
          if (request) request.messageID = event.properties.messageID
          compactionErrors.current.set(event.properties.sessionID, {
            messageID: event.properties.messageID,
            previous: new Set([...(previous?.previous ?? []), ...(previous ? [previous.messageID] : [])]),
            superseded: false,
            failure: request?.failure ?? captureTransientError(store),
            request,
          })
          if (request?.settled) compactionRequestsByID.current.delete(request.requestID)
        }
        setCompactionProgress(store, event.properties.sessionID, "compact", event.properties.timestamp, event.properties.messageID)
        return
      }
      if (event.type === "session.next.compaction.delta") {
        const read = compactReads.current.get(event.properties.sessionID)
        if (read && event.properties.responseLength !== undefined) {
          const id = event.properties.messageID
          read.set(id, Math.max(read.get(id) ?? 0, event.properties.responseLength))
        }
        const progress = store.getState().compactionProgress?.[event.properties.sessionID]
        if (progress && progress.messageID === event.properties.messageID && event.properties.text.length > 0) {
          const attempt = compactionErrors.current.get(event.properties.sessionID)
          if (attempt?.messageID === event.properties.messageID) {
            attempt.interruptionFailure?.clear()
            attempt.request?.interruptionFailure?.clear()
          }
          // Only the first chunk changes the phase. Animation reads later counts without rerendering the transcript.
          progress.responseLengthRef.current = event.properties.responseLength === undefined
            ? progress.responseLengthRef.current + event.properties.text.length
            : Math.max(progress.responseLengthRef.current, event.properties.responseLength)
          if (!progress.responding || progress.retry) {
            store.setState((current) => ({
              ...current,
              compactionProgress: {
                ...current.compactionProgress,
                [event.properties.sessionID]: { ...progress, responding: true, retry: undefined },
              },
            }))
          }
        }
        return
      }
      if (event.type === "session.next.compaction.ended") {
        const attempt = compactionErrors.current.get(event.properties.sessionID)
        const progress = store.getState().compactionProgress?.[event.properties.sessionID]
        const request = compactRequests.current.get(event.properties.sessionID)
        const completed = attempt?.messageID === event.properties.messageID &&
          !attempt.ended && !attempt.superseded && !attempt.request?.cancelled && !attempt.request?.failureReported &&
          progress?.messageID === event.properties.messageID && (!isPendingCompaction(request) || request === attempt.request)
        if (attempt?.messageID === event.properties.messageID) {
          // The interrupt response can arrive after the summary is committed.
          attempt.interruptionFailure?.clear()
          attempt.interruptionFailure?.cancel()
          attempt.request?.interruptionFailure?.clear()
          attempt.request?.interruptionFailure?.cancel()
          attempt.ended = true
          if (attempt.request) attempt.request.summaryCommitted = true
        }
        store.setState((current) => {
          const session = current.sessions.find((candidate) => candidate.id === event.properties.sessionID)
          const compacted = adaptSessionMessages([{
            type: "compaction",
            id: event.properties.messageID,
            reason: event.properties.reason,
            summary: event.properties.text,
            recent: event.properties.recent,
            metadata: event.properties.transcriptPath ? { compaction: { transcriptPath: event.properties.transcriptPath } } : undefined,
            time: { created: event.properties.timestamp },
            tokenEstimate: event.properties.tokenEstimate,
          }], session).map((bundle) => ({
            ...bundle,
            info: { ...bundle.info, sessionID: event.properties.sessionID },
            parts: bundle.parts.map((part) => ({ ...part, sessionID: event.properties.sessionID })),
          }))
          const messages = current.messages[event.properties.sessionID] ?? []
          const index = messages.findIndex(message => message.info.id === event.properties.messageID)
          return {
            ...current,
            compactionProgress: progress?.messageID === event.properties.messageID && progress.retry ? {
              ...current.compactionProgress,
              [event.properties.sessionID]: { ...progress, retry: undefined },
            } : current.compactionProgress,
            compactionCompletion: completed ? {
              ...current.compactionCompletion,
              [event.properties.sessionID]: {
                messageID: event.properties.messageID,
                finishedAt: Date.now(),
                startedAt: progress.startedAt,
                responseLengthRef: progress.responseLengthRef,
              },
            } : current.compactionCompletion,
            messages: {
              ...current.messages,
              [event.properties.sessionID]: index < 0 ? mergeLocalMessageOrder(messages, compacted)
                : messages.with(index, mergeSessionMessages(compacted, [messages[index]!], true)[0]!),
            },
          }
        })
        // The summary is durable before restoration hooks finish. Keep their
        // spinner until the next provider turn or terminal session status.
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.compaction.failed") {
        const known = compactionErrors.current.get(event.properties.sessionID)
        if (known?.previous.has(event.properties.messageID)) return
        const attempt = known?.messageID === event.properties.messageID ? known : undefined
        if (attempt?.superseded) return
        const progress = store.getState().compactionProgress?.[event.properties.sessionID]
        if (progress?.messageID && progress.messageID !== event.properties.messageID) return
        clearCompactionCompletion(store, event.properties.sessionID)
        setCompactionProgress(store, event.properties.sessionID)
        const candidate = event.properties.requestID
          ? compactionRequestsByID.current.get(event.properties.requestID)
          : undefined
        const request = attempt?.request ?? (candidate?.sessionID === event.properties.sessionID ? candidate : undefined)
        const failure = attempt?.failure ?? request?.failure ?? captureTransientError(store)
        compactionErrors.current.set(event.properties.sessionID, {
          messageID: event.properties.messageID,
          previous: attempt?.previous ?? new Set([...(known?.previous ?? []), ...(known ? [known.messageID] : [])]),
          superseded: false,
          ended: attempt?.ended,
          reported: true,
          failure,
          request,
        })
        if (request) {
          request.messageID = event.properties.messageID
          request.failureReported = true
          if (request.settled) compactionRequestsByID.current.delete(request.requestID)
        }
        if (!event.properties.interrupted && isTransientErrorSession(store, event.properties.sessionID)) {
          failure.set(event.properties.error, event.properties.committed
            ? "Conversation compacted; cleanup failed: "
            : "Compaction failed: ")
        }
        void loadSession(event.properties.sessionID, true).catch(() => undefined)
        return
      }
      if (event.type === "session.next.revert.staged" || event.type === "session.next.revert.cleared" || event.type === "session.next.revert.committed") {
        const id = event.properties.sessionID
        store.setState(current => {
          const previous = current.sessions.find(session => session.id === id)?.revert
          return {
            ...current,
            sessions: current.sessions.map(session => session.id === id ? { ...session, revert: event.type === "session.next.revert.staged" ? event.properties.revert : undefined } : session),
            // Commit removes durable history; clear only restores visibility from the intact cache.
            ...(event.type === "session.next.revert.committed" && previous && current.messages[id]
              ? { messages: { ...current.messages, [id]: visibleSessionMessages(current.messages[id], previous) } }
              : {}),
          }
        })
        return
      }
      if (
        event.type.startsWith("session.next.") &&
        (event.type.endsWith(".ended") || event.type.endsWith(".success") || event.type.endsWith(".failed")) &&
        "properties" in event &&
        typeof event.properties === "object" &&
        event.properties !== null
      ) {
        const sessionID = "sessionID" in event.properties ? event.properties.sessionID : undefined
        if (typeof sessionID === "string") void loadSession(sessionID, true).catch(() => undefined)
        return
      }
      // SessionV2 deltas are projected into liveActivity above. History is
      // reloaded at durable fragment boundaries only; fetching on every
      // unrecognised event causes one message GET per token and starves the
      // TUI when several child Agents stream concurrently.
      if (event.type === "permission.asked") {
        clearInactiveSession(store, event.properties.sessionID)
        if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(event.properties.id, event.properties)
        store.setState((current) => ({ ...current, permissions: upsertByID(current.permissions, event.properties) }))
        return
      }
      if (event.type === "permission.v2.asked") {
        const request = adaptV2PermissionRequest(event.properties)
        clearInactiveSession(store, request.sessionID)
        v2PermissionIDs.current.add(request.id)
        if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(request.id, request)
        store.setState((current) => ({ ...current, permissions: upsertByID(current.permissions, request) }))
        return
      }
      if (event.type === "permission.replied") {
        if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          permissions: current.permissions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "permission.v2.replied") {
        v2PermissionIDs.current.delete(event.properties.requestID)
        if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          permissions: current.permissions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "question.asked") {
        clearInactiveSession(store, event.properties.sessionID)
        if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(event.properties.id, event.properties)
        store.setState((current) => ({ ...current, questions: upsertByID(current.questions, event.properties) }))
        return
      }
      if (event.type === "question.v2.asked") {
        const request = adaptV2QuestionRequest(event.properties)
        clearInactiveSession(store, request.sessionID)
        v2QuestionIDs.current.add(request.id)
        if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(request.id, request)
        store.setState((current) => ({ ...current, questions: upsertByID(current.questions, request) }))
        return
      }
      if (event.type === "question.replied" || event.type === "question.rejected") {
        if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          questions: current.questions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "question.v2.replied" || event.type === "question.v2.rejected") {
        v2QuestionIDs.current.delete(event.properties.requestID)
        if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(event.properties.requestID, null)
        store.setState((current) => ({
          ...current,
          questions: current.questions.filter((item) => item.id !== event.properties.requestID),
        }))
        return
      }
      if (event.type === "todo.updated") {
        store.setState((current) => ({
          ...current,
          todos: { ...current.todos, [event.properties.sessionID]: event.properties.todos },
        }))
        return
      }
      if (event.type === "coordinator.updated") {
        void refreshCoordinator()
        return
      }
      if (event.type === "dynamic-workflow.updated") {
        void refreshDynamicWorkflow()
        return
      }
      if (event.type === "tui.prompt.append") {
        store.setState((current) => ({
          ...current,
          promptAppend: { id: Date.now(), text: event.properties.text },
        }))
        return
      }
      if (event.type === "tui.session.select") void openSession(event.properties.sessionID).catch(() => undefined)
    }
    void (async () => {
      if (input.events) {
        unsubscribe = await input.events.subscribe(handle, () => {
          if (controller.signal.aborted) return
          void recover().catch(() => undefined)
        })
        if (controller.signal.aborted) {
          unsubscribe()
          return
        }
        refreshCatalog()
        reconcilePrepared()
        await reconcileSessionStatus(store.getState().sessionID)
        return
      }
      while (!controller.signal.aborted) {
        await (async () => {
          const events = await client.global.event({ signal: controller.signal, sseMaxRetryAttempts: 0 })
          await reconcileSessionStatus(store.getState().sessionID)
          for await (const event of events.stream) {
            if (controller.signal.aborted) return
            handle(event)
          }
        })().catch(() => undefined)
        if (controller.signal.aborted) return
        reconnecting = true
        // A local Session host may have exited while this terminal was idle.
        // Reattach the same durable Session instead of retrying its old port
        // forever. Navigation restores history only; never replay a prompt.
        const sessionID = input.args.sessionID
        const session = store.getState().sessions.find(session => session.id === sessionID)
        if (input.host && input.navigateSession && session && store.getState().sessionID === sessionID) {
          await input.host.connect(session.id, session.directory).then(async connection => {
            if (controller.signal.aborted || store.getState().sessionID !== session.id) return
            if (connection.url === input.url &&
              new Headers(connection.headers).get("authorization") === new Headers(input.headers).get("authorization")) return
            await input.navigateSession!(session.id, session.directory, input.args.fromAgentView, undefined,
              controller.signal, input.args.agentViewReturn, session)
          }).catch(() => undefined)
          if (controller.signal.aborted) return
        }
        preparedReconciled = false
        await reconcileSessionStatus(store.getState().sessionID, true)
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    })().catch(() => {})
    return () => {
      unsubscribeProviders()
      controller.abort()
      if (eventStream.current === controller) eventStream.current = undefined
      unsubscribe?.()
      for (const pending of sessionMessageControllers.current.values()) pending.abort()
      sessionMessageControllers.current.clear()
      for (const timer of sessionMessageRefreshTimers.current.values()) clearTimeout(timer)
      sessionMessageRefreshTimers.current.clear()
      sessionMessageRefreshPending.current.clear()
      for (const timer of statusReconciliationTimers.values()) clearTimeout(timer)
      for (const timer of taskListTimers.values()) clearTimeout(timer)
      taskListTimers.clear()
      taskListRequests.current.clear()
      taskListVersions.current.clear()
      statusReconciliationTimers.clear()
      if (statusReconciliationScheduler.current === scheduleStatusReconciliation) {
        statusReconciliationScheduler.current = () => {}
      }
    }
  }, [
    client,
    input.startup,
    input.directory,
    input.events,
    streamRevision,
    input.host,
    input.navigateSession,
    input.args.sessionID,
    input.args.fromAgentView,
    input.args.agentViewReturn,
    input.url,
    input.headers,
    prepared,
    loadSession,
    loadTodos,
    loadTaskList,
    loadAgentMembers,
    openSession,
    reconcileSessionStatus,
    refreshCoordinator,
    refreshDynamicWorkflow,
    refreshSessions,
    refreshProviders,
    store,
  ])

  const send = useCallback(
    async (raw: string, targetSessionID?: string, delivery: "steer" | "queue" = "steer", onAdmitted?: () => void, submission?: PromptSubmission) => {
      const text = raw.trim()
      if (!text) return
      clearTransientError(store)
      const failure = captureTransientError(store)
      try {
        const sessionID = submission?.request?.sessionID ?? targetSessionID ?? store.getState().sessionID
        if (sessionID) {
          // A prompt must not use an optimistic mode before its ordered save succeeds.
          while (true) {
            const pending = permissionWrites.current.get(sessionID)
            if (!pending) break
            await pending
            if (permissionWrites.current.get(sessionID) === pending) break
          }
          if (targetSessionID === undefined && store.getState().sessionID !== sessionID)
            throw new Error("The session changed before this prompt was admitted")
        }
        const current = store.getState()
        const explicitTarget = targetSessionID !== undefined
        const targetSession = explicitTarget
          ? current.sessions.find((session) => session.id === targetSessionID)
          : undefined
        const agent = explicitTarget
          ? (current.agents.find((candidate) => candidate.name === targetSession?.agent) ?? selectAgent(current))
          : current.permissionMode === "plan"
            ? (current.agents.find((candidate) => candidate.name === "plan" && !candidate.hidden) ?? selectAgent(current))
            : selectAgent(current)
        const selectedModel = selectModel(current)
        const model =
          explicitTarget && targetSession?.model
            ? current.models.find(
                (candidate) =>
                  candidate.providerID === targetSession.model?.providerID &&
                  candidate.modelID === targetSession.model.id,
              )
            : selectedModel
        if (!agent) throw new Error("No primary agent is available")
        if (!model) throw new Error(current.modelID || targetSession?.model || selectSession(current)?.model
          ? "The selected model is unavailable. Select a configured model before sending a prompt."
          : "Configure a model API in stodex.json before sending a prompt")
        const first = text.split(/\s+/, 1)[0]
        const command = first?.startsWith("/")
          ? store.getState().commands.find((item) => item.name === first.slice(1))
          : undefined
        const requestedSkill = first?.startsWith("/") ? current.skills.find((skill) => skill.name === first.slice(1)) : undefined
        if (requestedSkill && (!command || command.source === "skill") && (requestedSkill.mode === "off" || requestedSkill.userInvocable === false))
          throw new Error(`Skill ${requestedSkill.name} is disabled for manual invocation. Change its mode in /skills.`)
        const sessionVariant = supportedVariant(model, explicitTarget ? targetSession?.model?.variant : current.variant)
        const variant = !explicitTarget && (!command || command.source === "skill") && requestedSkill?.location === "/builtin/ultracode.md"
          ? ultracodeEffort(panelEffortLevels(model)) ?? sessionVariant
          : sessionVariant
        const created = !explicitTarget && !current.sessionID
          ? (
            await client.session.create(
              {
                agent: agent.name,
                model: { providerID: model.providerID, id: model.modelID, variant },
                metadata: { permissionMode: current.permissionMode },
                permission: permissionModeRules(
                  current.permissionMode,
                  current.agents.some((candidate) => candidate.name === "plan" && !candidate.hidden),
                ),
              },
              { throwOnError: true },
            )
          ).data
          : undefined
        const target = targetSessionID ?? current.sessionID ?? created!.id
        const placement = created ?? current.sessions.find((session) => session.id === target)
        if (
          !explicitTarget &&
          input.navigateSession &&
          placement &&
          !placement.parentID &&
          target !== input.args.sessionID
        ) {
          // Adopt the created root before connecting, so a failed connection retries this same root.
          if (created)
            store.setState((state) => ({
              ...state,
              sessionID: failure.isCurrent() ? target : state.sessionID,
              sessions: upsertSession(state.sessions, created),
            }))
          await input.navigateSession(target, placement.directory, false, raw, undefined, undefined, placement, submission?.handoff)
          return
        }
        if (created) {
          await sessionRuntime.open(target)
          baseSessionPermissions.current.set(target, [])
          permissionSync.current.set(target, { mode: current.permissionMode, promise: Promise.resolve() })
          store.setState((state) => ({
            ...state,
            sessionID: failure.isCurrent() ? target : state.sessionID,
            sessions: upsertSession(state.sessions, state.sessions.find((session) => session.id === target) ?? created),
          }))
        }
        if (!created && !explicitTarget) await sessionRuntime.open(target)
        const permission = explicitTarget
          ? Promise.resolve()
          : current.sessionID
            ? syncSessionPermission(target, current)
            : Promise.resolve()
        if (command) {
          const execute = () => client.session.command({
            runtime: "v2",
            sessionID: target,
            command: command.name,
            arguments: text.slice(first.length).trimStart(),
            agent: agent.name,
            model: `${model.providerID}/${model.modelID}`,
            variant,
          }, { throwOnError: true, headers: { "x-stodex-interactive": "true" } })
          const operation = permission
            .then(async () => {
              if (!explicitTarget && current.sessionID)
                await withSessionModel(target, { providerID: model.providerID, id: model.modelID, variant })
              // This endpoint waits for model completion, unlike V2 prompt
              // admission. Keep steering available while the command runs.
              void execute().catch(failure.set)
            })
          if (submission) await operation
          if (!submission) void operation.catch(failure.set)
          return
        }
        const messageID = submission?.id ?? Identifier.ascending("message")
        const request: { sessionID: string; cancelled: boolean; admission?: Promise<unknown>; executionObserved: PromiseWithResolvers<void> } = {
          sessionID: target, cancelled: false, executionObserved: Promise.withResolvers<void>(),
        }
        sessionPromptRequests.current.set(messageID, request)
        const partID = Identifier.ascending("part")
        const system = explicitTarget ? undefined : permissionModeSystemPrompt(current.permissionMode)
        const existingStatus = store.getState().status[target]
        const optimisticActivity =
          existingStatus?.type === "busy" || existingStatus?.type === "retry"
            ? undefined
            : ensureLiveActivity(store, target)
        if (optimisticActivity) {
          store.setState((state) => ({
            ...state,
            status: { ...state.status, [target]: { type: "busy" } },
          }))
        }
        store.setState((state) => ({
          ...state,
          pendingInputs: {
            ...state.pendingInputs,
            [target]: upsertPendingInput(state.pendingInputs[target] ?? [], { id: messageID, delivery }),
          },
        }))
        if (delivery === "steer" && !store.getState().messages[target]?.some(message => message.info.id === messageID)) {
          queueMicrotask(() => {
            store.setState((state) => ({
              ...state,
              messages: updatePart(
                updateMessage(state.messages, {
                  id: messageID,
                  sessionID: target,
                  role: "user",
                  time: { created: Date.now() },
                  agent: agent.name,
                  model: {
                    providerID: model.providerID,
                    modelID: model.modelID,
                    variant,
                  },
                  ...(system ? { system } : {}),
                }),
                {
                  id: partID,
                  sessionID: target,
                  messageID,
                  type: "text",
                  text,
                },
              ),
            }))
          })
        }
        const operation = permission
          .then(async () => {
            const prompt = async () => {
              if (request.cancelled) return
              await sessionInterruptions.current.get(target)
              if (request.cancelled) return
              const admittedInput = submission?.request ?? {
                  sessionID: target,
                  id: messageID,
                  prompt: { text, execution: { interactive: true as const }, ...(system ? { system } : {}) },
                  delivery,
                }
              if (submission) submission.request = admittedInput
              request.admission = client.v2.session.prompt(
                admittedInput,
                { throwOnError: true },
              )
              return request.admission
            }
            await (!explicitTarget && current.sessionID
              ? withSessionModel(target, { providerID: model.providerID, id: model.modelID, variant }, prompt)
              : prompt())
            if (request.cancelled) return
            const replies = sessionReplyReconciliations.current.get(target) ?? new Set<string>()
            replies.add(messageID)
            sessionReplyReconciliations.current.set(target, replies)
            statusReconciliationScheduler.current(target)
            onAdmitted?.()
          })
          .catch((error) => {
            if (request.cancelled) return
            const replies = sessionReplyReconciliations.current.get(target)
            replies?.delete(messageID)
            if (replies?.size === 0) sessionReplyReconciliations.current.delete(target)
            failure.set(error)
            store.setState((state) => ({
              ...state,
              pendingInputs: removePendingInput(state.pendingInputs, target, messageID),
              status:
                optimisticActivity && state.liveActivity[target] === optimisticActivity
                  ? { ...state.status, [target]: { type: "idle" } }
                  : state.status,
              liveActivity:
                optimisticActivity && state.liveActivity[target] === optimisticActivity
                  ? Object.fromEntries(Object.entries(state.liveActivity ?? {}).filter(([id]) => id !== target))
                  : state.liveActivity,
            }))
            if (submission) throw error
          })
          .finally(() => sessionPromptRequests.current.delete(messageID))
        if (submission) await operation
        if (!submission) void operation
      } catch (error) {
        failure.set(error)
        if (submission) throw error
      }
    },
    [
      client,
      input.args.sessionID,
      input.directory,
      input.fetch,
      input.headers,
      input.url,
      input.navigateSession,
      sessionRuntime,
      store,
      syncSessionPermission,
      withSessionModel,
    ],
  )

  const abortSession = useCallback(
    async (sessionID: string) => {
      if (sessionInterruptions.current.has(sessionID)) {
        await sessionInterruptions.current.get(sessionID)
        return false
      }
      const interruption = Promise.withResolvers<void>()
      sessionInterruptions.current.set(sessionID, interruption.promise)
      try {
        clearTransientError(store)
        clearCompactionCompletion(store, sessionID)
        const failure = captureTransientError(store)
        const compactRequest = compactRequests.current.get(sessionID)
        const wasCancelled = compactRequest?.cancelled
        const progress = store.getState().compactionProgress?.[sessionID]
        const compactAttempt = compactionErrors.current.get(sessionID)
        const compactOwner = progress?.messageID && compactAttempt?.messageID === progress.messageID
          ? compactAttempt : compactRequest
        if (progress && compactOwner) compactOwner.interruptionFailure = failure
        const assistantMessageID = store.getState().liveActivity[sessionID]?.assistantMessageID
        const activityStartedAt = store.getState().liveActivity[sessionID]?.startedAt
        const status = store.getState().status[sessionID]
        const pendingInputs = new Set(store.getState().pendingInputs[sessionID]?.map(input => input.id))
        const pendingReplies = new Set(sessionReplyReconciliations.current.get(sessionID))
        const requests = Array.from(sessionPromptRequests.current).filter(([, request]) => request.sessionID === sessionID)
        const unsent = new Set(requests.filter(([, request]) => !request.admission).map(([id]) => id))
        requests.forEach(([, request]) => { request.cancelled = true })
        store.setState(current => ({
          ...current,
          pendingInputs: Array.from(unsent).reduce((pending, id) => removePendingInput(pending, sessionID, id), current.pendingInputs),
        }))
        // Prevent an unsent request from starting, but keep observing a dispatched
        // compaction until the server confirms interruption.
        if (compactRequest && !compactRequest.dispatched) compactRequest.cancelled = true
        // Viewing history is advisory. Release outstanding reads before sending
        // the interrupt so retries cannot keep obsolete requests alive.
        for (const [target, controller] of sessionMessageControllers.current) {
          if (target !== sessionID && !store.getState().sessions.some((session) => session.id === target && session.parentID === sessionID)) continue
          sessionMessageRefreshPending.current.delete(target)
          controller.abort()
        }
        // A promoted (or cancelled) durable input has crossed the execution
        // boundary even when its HTTP response is stalled. Unknown admissions
        // still need the fence: cancelling their HTTP request cannot prevent a
        // later server-side admission from waking execution.
        await Promise.allSettled(requests.flatMap(([, request]) => request.admission
          ? [Promise.race([request.admission, request.executionObserved.promise])] : []))
        const inputIDs = Array.from(pendingInputs).filter(id => !unsent.has(id))
        const signal = AbortSignal.timeout(5_000)
        const result = await client.v2.session.interrupt({ sessionID, inputIDs }, { signal }).catch(() => undefined)
        if (signal.aborted) {
          failure.set("Timed out waiting for the server to confirm interruption. Press Esc to retry.", "Failed to interrupt: ")
          if (compactRequest) compactRequest.cancelled = wasCancelled === true
          return false
        }
        const cancelled = result?.response.status === 200 && !result.error && Array.isArray(result.data?.cancelled)
          ? result.data.cancelled : undefined
        // SDK HTTP failures resolve with `error`; they do not reject by default.
        // Older servers return 204 without acknowledging any input cancellations.
        if (!cancelled && inputIDs.length > 0) {
          failure.set("Server did not confirm pending input cancellation", "Failed to interrupt: ")
          if (compactRequest) compactRequest.cancelled = wasCancelled === true
          return false
        }
        if (!cancelled && (!result || result.response.status !== 204 || result.error || Array.isArray(result.data))) {
          const { createStodexClient } = await import("@stodex-ai/sdk")
          const stopped = await createStodexClient({
            baseUrl: input.url,
            directory: input.directory,
            fetch: input.fetch,
            headers: input.headers,
            throwOnError: true,
          })
            .session.abort({ path: { id: sessionID }, signal: AbortSignal.timeout(5_000) })
            .then((response) => {
              if (response.data !== true) throw new Error("Server did not confirm interruption")
              return true
            })
            .catch((error) => {
              const currentAttempt = compactionErrors.current.get(sessionID)
              const sameCompact = compactOwner === compactRequest
                ? compactRequests.current.get(sessionID) === compactRequest &&
                  (currentAttempt === compactAttempt || currentAttempt?.request === compactRequest)
                : currentAttempt === compactOwner
              if (!progress || (sameCompact && !currentAttempt?.superseded && !currentAttempt?.reported)) {
                failure.set(error, "Failed to interrupt: ")
              }
              return false
            })
          if (!stopped) {
            if (compactRequest) compactRequest.cancelled = wasCancelled === true
            return false
          }
        }
        if (compactRequest) compactRequest.cancelled = true
        const replies = sessionReplyReconciliations.current.get(sessionID)
        pendingReplies.forEach(id => replies?.delete(id))
        if (replies?.size === 0) sessionReplyReconciliations.current.delete(sessionID)
        store.setState(current => ({
          ...current,
          pendingInputs: (cancelled ?? []).reduce(
            (pending, id) => removePendingInput(pending, sessionID, id),
            current.pendingInputs,
          ),
        }))
        if (compactRequests.current.get(sessionID) === compactRequest &&
          store.getState().compactionProgress?.[sessionID]?.messageID === progress?.messageID) {
          setCompactionProgress(store, sessionID)
          store.setState(current => {
            const sameTurn = current.liveActivity[sessionID]?.assistantMessageID === assistantMessageID &&
              current.liveActivity[sessionID]?.startedAt === activityStartedAt &&
              !current.pendingInputs[sessionID]?.length
            return {
              ...current,
              liveActivity: sameTurn
                ? Object.fromEntries(Object.entries(current.liveActivity).filter(([id]) => id !== sessionID))
                : current.liveActivity,
              status: sameTurn && current.status[sessionID] === status
                ? { ...current.status, [sessionID]: { type: "idle" as const } }
                : current.status,
            }
          })
        }
        // An interrupt can end before an assistant message exists; reconcile even
        // when there is no completion event (or the idle event was missed).
        void reconcileSessionStatus(sessionID, true)
        return true
      } finally {
        sessionInterruptions.current.delete(sessionID)
        interruption.resolve()
      }
    },
    [client, input.directory, input.fetch, input.headers, input.url, reconcileSessionStatus, store],
  )

  const abort = useCallback(async () => {
    const sessionID = store.getState().sessionID
    return sessionID ? abortSession(sessionID) : false
  }, [abortSession, store])

  const compact = useCallback(async (targetSessionID?: string) => {
    clearTransientError(store)
    const failure = captureTransientError(store)
    const current = store.getState()
    const sessionID = targetSessionID ?? current.sessionID
    if (!sessionID) {
      failure.set("No messages to compact")
      return
    }
    clearCompactionCompletion(store, sessionID)
    const request: CompactionRequest = {
      requestID: Identifier.ascending("message"),
      sessionID,
      cancelled: false,
      settled: false,
      failure,
    }
    compactRequests.current.set(sessionID, request)
    compactionRequestsByID.current.set(request.requestID, request)
    clearInactiveSession(store, sessionID)
    // A previous request can still be settling after its summary was committed.
    setCompactionProgress(store, sessionID)
    setCompactionProgress(store, sessionID, "compact")
    // The host picker must not replace a viewed child's persisted model.
    const model = sessionID === current.sessionID ? selectModel(current) : undefined
    const variant = supportedVariant(model, current.variant)
    await (
      model
        ? withSessionModel(
            sessionID,
            { providerID: model.providerID, id: model.modelID, variant },
          )
        : Promise.resolve()
    )
      .then(() => {
        if (request.cancelled) return
        request.dispatched = true
        return client.v2.session.compact({ sessionID, requestID: request.requestID }, { throwOnError: true })
      })
      .then(() => loadSession(sessionID, true))
      .catch((error) => {
        if (compactRequests.current.get(sessionID) === request) clearCompactionCompletion(store, sessionID)
        if (!request.cancelled && !request.failureReported) {
          const insufficient = "Not enough messages to compact. Send a few more messages first, then try again."
          if (errorMessage(error).includes(insufficient)) failure.set(insufficient)
          else failure.set(error, "Compaction failed: ")
        }
      })
      .finally(() => {
        request.settled = true
        // HTTP may finish before Started arrives. Keep an unbound request's
        // original scope until its explicit requestID appears on an event.
        if (!request.dispatched || request.messageID) compactionRequestsByID.current.delete(request.requestID)
        if (compactRequests.current.get(sessionID) !== request) return
        compactRequests.current.delete(sessionID)
        setCompactionProgress(store, sessionID)
      })
  }, [client, loadSession, store, withSessionModel])

  const validateDirectory = useCallback(
    async (directory: string) => {
      const absolute = path.resolve(input.directory ?? process.cwd(), directory.trim())
      const details = await stat(absolute).catch(() => undefined)
      if (!details) throw new Error(`Path ${absolute} was not found.`)
      if (!details.isDirectory()) throw new Error(`${directory.trim()} is not a directory.`)
      const current = store.getState()
      const sessionID = current.sessionID
      if (sessionID) {
        const rules =
          baseSessionPermissions.current.get(sessionID) ??
          current.sessions.find((session) => session.id === sessionID)?.permission ??
          []
        const existing = rules.find((rule) => {
          if (rule.permission !== "external_directory" || rule.action !== "allow") return false
          const root = rule.pattern.endsWith("*") ? rule.pattern.slice(0, -1) : rule.pattern
          const relative = path.relative(path.resolve(root), absolute)
          return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
        })
        if (existing) {
          const root = existing.pattern.endsWith("*") ? existing.pattern.slice(0, -1) : existing.pattern
          throw new Error(
            `${directory.trim()} is already accessible within the existing working directory ${path.resolve(root)}.`,
          )
        }
      }
      return absolute
    },
    [input.directory, store],
  )

  const addDirectory = useCallback(
    async (directory: string, remember = false) => {
      const failure = captureTransientError(store)
      const current = store.getState()
      const sessionID = current.sessionID
      if (!sessionID) throw new Error("No active session")
      const absolute = await validateDirectory(directory)
      const base =
        baseSessionPermissions.current.get(sessionID) ??
        current.sessions.find((session) => session.id === sessionID)?.permission ??
        []
      const pattern = claudeAddDirectoryPattern(absolute)
      const next = [
        ...base.filter((rule) => !(rule.permission === "external_directory" && rule.pattern === pattern)),
        { permission: "external_directory", pattern, action: "allow" as const },
      ]
      baseSessionPermissions.current.set(sessionID, next)
      permissionSync.current.delete(sessionID)
      await syncSessionPermission(sessionID, current, failure)
      store.setState((state) => ({
        ...state,
        sessions: state.sessions.map((session) =>
          session.id === sessionID ? { ...session, permission: next } : session,
        ),
      }))
      if (!remember) return { absolute, saved: false }
      try {
        await updateConfig("project", claudeRememberDirectoryPatch(absolute))
        return { absolute, saved: true }
      } catch (error) {
        return { absolute, saved: false, saveError: error instanceof Error ? error.message : String(error) }
      }
    },
    [store, syncSessionPermission, updateConfig, validateDirectory],
  )

  const replyPermission = useCallback(
    async (
      request: PermissionRequest,
      reply: "once" | "always" | "reject",
      message?: string,
      permissionMode?: PermissionMode,
    ) => {
      if (!store.getState().permissions.some((item) => item.id === request.id)) return
      clearTransientError(store)
      const failure = captureTransientError(store)
      if (reply !== "reject" && permissionMode) {
        const current = store.getState()
        const pending = syncSessionPermission(request.sessionID, { ...current, permissionMode })
        if (!await pending.then(() => true, () => false)) return
      }
      if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(request.id, null)
      store.setState((current) => ({
        ...current,
        permissions: current.permissions.filter((item) => item.id !== request.id),
      }))
      const response = v2PermissionIDs.current.has(request.id)
        ? client.v2.session.permission.reply(
            { sessionID: request.sessionID, requestID: request.id, reply, message },
            { throwOnError: true },
          )
        : client.permission.reply({ requestID: request.id, reply, message }, { throwOnError: true })
      await response.catch((error) => {
        if (errorMessage(error).includes(`Permission request not found: ${request.id}`)) return
        failure.set(error)
        if (!coreHydrated.current || permissionHydrating.current) permissionBootstrapEvents.current.set(request.id, request)
        store.setState((current) => ({
          ...current,
          permissions: upsertByID(current.permissions, request),
        }))
      })
    },
    [client, store, syncSessionPermission],
  )

  const replyQuestion = useCallback(
    async (
      request: QuestionRequest,
      answers: QuestionAnswer[],
      options?: {
        annotations?: Record<string, { preview?: string; notes?: string }>
        attachments?: Array<{
          type: "image"
          data: string
          mediaType: string
          filename?: string
          dimensions?: {
            originalWidth?: number
            originalHeight?: number
            displayWidth?: number
            displayHeight?: number
          }
        }>
        feedback?: string
      },
    ) => {
      if (v2QuestionIDs.current.has(request.id)) {
        await client.v2.session.question.reply(
          { sessionID: request.sessionID, requestID: request.id, questionV2Reply: { answers, ...options } },
          { throwOnError: true },
        )
      } else {
        await client.question.reply({ requestID: request.id, answers, ...options }, { throwOnError: true })
      }
      if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(request.id, null)
      store.setState((current) => ({
        ...current,
        questions: current.questions.filter((item) => item.id !== request.id),
      }))
    },
    [client, store],
  )

  const rejectQuestion = useCallback(
    async (request: QuestionRequest) => {
      if (v2QuestionIDs.current.has(request.id)) {
        await client.v2.session.question.reject(
          { sessionID: request.sessionID, requestID: request.id },
          { throwOnError: true },
        )
      } else {
        await client.question.reject({ requestID: request.id }, { throwOnError: true })
      }
      if (!coreHydrated.current || questionHydrating.current) questionBootstrapEvents.current.set(request.id, null)
      store.setState((current) => ({
        ...current,
        questions: current.questions.filter((item) => item.id !== request.id),
      }))
    },
    [client, store],
  )

  const coordinatorControl = useCallback(
    async (payload: Omit<CoordinatorControlPayload, "sessionID">) => {
      const result = await client.experimental.coordinator.control({
        coordinatorControlPayload: { ...payload, sessionID: store.getState().sessionID },
      }, { throwOnError: true })
      if (!result.data?.ok) throw new Error(result.data?.reason ?? "Static Workflow control failed")
      await refreshCoordinator()
    },
    [client, refreshCoordinator, store],
  )

  const dynamicWorkflowControl = useCallback(
    async (payload: Omit<DynamicWorkflowControlPayload, "sessionID">) => {
      const sessionID = store.getState().sessionID
      if (!sessionID) throw new Error("Workflow host session was not found")
      const result = await client.experimental.dynamicWorkflow.control(
        { dynamicWorkflowControlPayload: { ...payload, sessionID } },
        { throwOnError: true },
      )
      if (!result.data?.ok) throw new Error(result.data?.reason ?? "Dynamic Workflow control failed")
      await refreshDynamicWorkflow()
    },
    [client, refreshDynamicWorkflow, store],
  )

  const actions = useMemo<AppActions>(
    () => ({
      relaunchDynamicWorkflow: async (payload) => {
        if (payload.sessionID !== store.getState().sessionID) throw new Error("Workflow host session changed")
        const result = await client.experimental.dynamicWorkflow.relaunch(
          { dynamicWorkflowRelaunchPayload: payload }, { throwOnError: true },
        )
        if (!result.data?.ok || !result.data.runId) throw new Error(result.data?.reason ?? "Workflow launch failed")
        await refreshDynamicWorkflow()
        return result.data.runId
      },
      backgroundTasks: async (sessionID) =>
        (await client.v2.session.backgroundTasks({ sessionID }, { throwOnError: true })).data.data,
      listShells: async (sessionID, signal) => {
        const result = await client.v2.session.shells({ sessionID }, { throwOnError: true, signal })
        return result.data.data.map((task) => ({ ...task, type: "local_bash" as const }))
      },
      readShellOutput: async (task, signal) => {
        const result = await client.v2.session.shellOutput({ sessionID: task.sessionID, taskID: task.id }, { throwOnError: true, signal })
        return result.data
      },
      stopShell: async (task) => {
        const result = await client.v2.session.stopShell({ sessionID: task.sessionID, taskID: task.id }, { throwOnError: true })
        return { ...result.data.data, type: "local_bash" as const }
      },
      clearCompletedTasks,
      setModel: (model) =>
        store.setState((current) => {
          const selected = model ?? selectModel({ ...current, modelID: undefined })
          return {
            ...current,
            modelID: model ? `${model.providerID}/${model.modelID}` : undefined,
            variant: selected ? switchedEffort(selected, current.variant) : undefined,
          }
        }),
      setAgentModel: (name, model) =>
        updateAgent(name, {
          model: model ? `${model.providerID}/${model.modelID}` : "inherit",
        }),
      createAgent: (input) =>
        updateAgent(input.name, {
          description: input.description,
          prompt: input.prompt,
          mode: "subagent",
          ...(input.model ? { model: `${input.model.providerID}/${input.model.modelID}` } : {}),
          ...(input.memory ? { memory: input.memory } : {}),
        }),
      refreshAgents,
      refreshCommands,
      refreshSkills,
      setSkillMode,
      reloadPlugins,
      setVariant: (variant) => {
        clearTransientError(store)
        const failure = captureTransientError(store)
        const current = store.getState()
        const model = selectModel(current)
        const next = supportedVariant(model, variant)
        store.setState((state) => ({ ...state, variant: next }))
        if (!current.sessionID || !model) return
        void withSessionModel(
          current.sessionID,
          { providerID: model.providerID, id: model.modelID, variant: next },
        ).catch(failure.set)
      },
      cyclePermissionMode: (target) => {
        const current = store.getState()
        const mode = permissionSync.current.get(target ?? current.sessionID ?? "")?.mode ?? selectSessionPermissionMode(current, target)
        changePermissionMode(nextPermissionMode(mode), target)
      },
      toggleEditorMode,
      openSession,
      agentView: {
        list: async () => [...(await client.v2.agentView.list({ throwOnError: true })).data.data],
        dispatch: async (text, admission, override) => {
          const current = store.getState()
          const model = override ?? selectModel(current)
          if (!model) throw new Error("Configure a model before starting a background session")
          const messageID = admission?.messageID ?? Identifier.ascending("message")
          const previous = backgroundAdmissions.current.get(messageID)
          if (previous && (previous.prompt !== text || previous.sessionID !== admission?.sessionID))
            throw new Error("The background admission ID belongs to a different request")
          // Preserve the whole launch contract when retrying an uncertain response.
          const payload: AgentViewDispatch = previous ?? {
            sessionID: admission?.sessionID ?? Identifier.descending("session"),
            messageID,
            directory: input.directory ?? process.cwd(),
            prompt: text,
            model: { providerID: model.providerID, id: model.modelID, variant: supportedVariant(model, current.variant) },
            agent: selectAgent(current)?.name,
            permissionMode: current.permissionMode,
            permissions: permissionModeRules(
              current.permissionMode,
              current.agents.some((agent) => agent.name === "plan"),
            ).map((rule) => ({ action: rule.permission, resource: rule.pattern, effect: rule.action, origin: rule.origin })),
          }
          backgroundAdmissions.current.set(messageID, payload)
          const result = (
            await client.v2.agentView.dispatch(
              {
                agentViewDispatch: payload,
              },
              { throwOnError: true },
            )
          ).data.data
          backgroundAdmissions.current.delete(messageID)
          return result
        },
        background: async (sessionID) =>
          (await client.v2.agentView.background({ sessionID }, { throwOnError: true })).data.data,
        peek: async (sessionID) => (await client.v2.agentView.peek({ sessionID }, { throwOnError: true })).data.data,
        reply: async (sessionID, text, messageID) => {
          await client.v2.agentView.reply(
            { sessionID, messageID: messageID ?? Identifier.ascending("message"), text },
            { throwOnError: true },
          )
        },
        stop: async (sessionID) => {
          await client.v2.agentView.stop({ sessionID }, { throwOnError: true })
        },
        update: async (sessionID, values) => {
          await client.v2.agentView.update({ sessionID, ...values }, { throwOnError: true })
          if (values.removed && sessionID === input.args.sessionID)
            await input.host?.connect(sessionID, input.directory ?? process.cwd())
        },
        answer: async (sessionID, answer) => {
          await client.v2.agentView.answer({ sessionID, answer }, { throwOnError: true })
        },
        fork: async (sessionID, prompt) => {
          const key = JSON.stringify([sessionID, prompt])
          const admission = forkAdmissions.current.get(key) ?? {
            id: Identifier.descending("session"),
            messageID: Identifier.ascending("message"),
          }
          forkAdmissions.current.set(key, admission)
          const result = (
            await client.v2.agentView.fork(
              {
                sessionID,
                agentViewFork: {
                  id: admission.id,
                  ...(prompt?.trim() ? { prompt, messageID: admission.messageID } : {}),
                },
              },
              { throwOnError: true },
            )
          ).data.data
          forkAdmissions.current.delete(key)
          return result
        },
      },
      closeRuntime: async () => {
        // A deliberate host disconnect must not start the crash-recovery loop.
        closingRuntime.current = true
        eventStream.current?.abort()
        try {
          await sessionRuntime.close()
        } catch (error) {
          closingRuntime.current = false
          setStreamRevision((revision) => revision + 1)
          throw error
        }
      },
      retryStartup,
      cancelStartup,
      loadSession,
      newSession: () => {
        setTransientErrorView(store)
        coordinatorRefreshVersion.current++
        store.setState((current) => ({
          ...current,
          sessionID: undefined,
          autoModeNotice: false,
          permissionMode: currentPermissionMode({ args: input.args, configured: permissionModeConfig.current }),
          coordinator: undefined,
          variant: supportedVariant(selectModel(current), current.variant),
        }))
      },
      compact,
      send,
      sideQuestion,
      saveTurnRecap,
      getInsightsHistory,
      abort,
      abortSession,
      refreshSessions,
      searchFiles: async (query) => {
        const current = store.getState()
        const directory = current.sessions.find(session => session.id === current.sessionID)?.directory ?? input.directory
        const normalized = query.replaceAll("\\", "/")
        if (path.isAbsolute(normalized) || normalized.split("/").includes("..")) return []
        const split = normalized.lastIndexOf("/")
        const prefix = normalized === "." ? "" : normalized.slice(split + 1).toLowerCase()
        const listed = await client.file.list({ directory, path: split < 0 ? "." : normalized.slice(0, split) || "." })
        const matches = (listed.data ?? [])
          .filter(entry => entry.name !== ".git" && entry.name.toLowerCase().startsWith(prefix))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(entry => entry.path.replace(/[\\/]+$/, "").split("/").join(path.sep) + (entry.type === "directory" ? path.sep : ""))
        if (!prefix || matches.length) return matches
        const result = await client.find.files({ directory, query: normalized, limit: 100 })
        return (result.data ?? []).map(file => file.split("/").join(path.sep))
      },
      replyPermission,
      replyQuestion,
      rejectQuestion,
      coordinatorControl,
      refreshCoordinator,
      loadWorkflowHistory: () => refreshCoordinator(store.getState().sessionID, "include"),
      refreshDynamicWorkflow,
      dynamicWorkflowControl,
      saveWorkflow: async (kind, payload) => {
        const sessionID = store.getState().sessionID
        if (!sessionID) throw new Error("Workflow host session was not found")
        const input = { ...payload, sessionID }
        const result = kind === "static"
          ? await client.experimental.coordinator.save({ workflowSavePayload: input }, { throwOnError: true })
          : await client.experimental.dynamicWorkflow.save({ workflowSavePayload: input }, { throwOnError: true })
        if (!result.data?.ok || !result.data.path) throw new Error(result.data?.reason ?? "Workflow save failed")
        // Keep command completion current without treating a refresh failure as a failed file save.
        void refreshCommands().catch(() => undefined)
        return result.data.path
      },
      getWorkflowSavePaths: async () => {
        const result = await client.path.get({}, { throwOnError: true })
        return { home: result.data.home, config: result.data.config }
      },
      getSessionUsage: async (sessionIDs) => {
        const result = await client.session.usage({ sessionIDs, mode: "context" }, { throwOnError: true })
        return result.data ?? {}
      },
      getMemoryPanelData,
      refreshMemoryPanelData,
      getContextData,
      getConfig,
      renderStatusLine,
      getDoctorDiagnostic,
      getDoctorPermissionSources,
      getSettingsConfig,
      getOutputStyles,
      updateConfig,
      getMcpStatus,
      getMcpProject,
      approveMcpProject,
      enableMcp,
      getMcpConfigDirectory,
      connectMcp,
      disconnectMcp,
      authenticateMcp,
      removeMcpAuthentication,
      connectIde,
      disconnectIde,
      getTeams,
      getSessionDiff,
      setPermissionMode: changePermissionMode,
      getPlan,
      renameSession,
      getResumeSessionMetadata,
      getResumeSessions,
      updateSessionMetadata,
      getGoal,
      goalCommand,
      getPromptHistory,
      branchSession,
      forkSubtask,
      rewindSession,
      validateDirectory,
      addDirectory,
      getPermissionData,
      removeSavedPermission,
      updateMemorySettings,
    }),
    [
      abort,
      abortSession,
      clearCompletedTasks,
      client,
      compact,
      coordinatorControl,
      dynamicWorkflowControl,
      getContextData,
      getConfig,
      renderStatusLine,
      getDoctorDiagnostic,
      getDoctorPermissionSources,
      getSettingsConfig,
      getOutputStyles,
      getMcpStatus,
      getMcpProject,
      approveMcpProject,
      enableMcp,
      getMcpConfigDirectory,
      getPermissionData,
      getMemoryPanelData,
      getInsightsHistory,
      loadSession,
      openSession,
      refreshAgents,
      refreshCommands,
      refreshSkills,
      setSkillMode,
      reloadPlugins,
      refreshCoordinator,
      refreshDynamicWorkflow,
      refreshMemoryPanelData,
      refreshSessions,
      removeSavedPermission,
      rejectQuestion,
      replyPermission,
      replyQuestion,
      send,
      sideQuestion,
      saveTurnRecap,
      sessionRuntime,
      retryStartup,
      cancelStartup,
      store,
      syncSessionPermission,
      changePermissionMode,
      withSessionModel,
      toggleEditorMode,
      updateAgent,
      updateConfig,
      connectMcp,
      disconnectMcp,
      authenticateMcp,
      removeMcpAuthentication,
      connectIde,
      disconnectIde,
      getTeams,
      getSessionDiff,
      getPlan,
      renameSession,
      getResumeSessionMetadata,
      getResumeSessions,
      updateSessionMetadata,
      branchSession,
      forkSubtask,
      rewindSession,
      updateMemorySettings,
      getGoal,
      goalCommand,
      getPromptHistory,
    ],
  )

  return (
    <HasAppStateContext.Provider value>
      <AppStoreContext.Provider value={store}>
        <AppActionsContext.Provider value={actions}>{children}</AppActionsContext.Provider>
      </AppStoreContext.Provider>
    </HasAppStateContext.Provider>
  )
}

async function loadLegacySessionMessages(input: TuiInput, sessionID: string, directory = input.directory, signal?: AbortSignal) {
  const fetcher = input.fetch ?? fetch
  const url = new URL(`/session/${encodeURIComponent(sessionID)}/message`, input.url)
  if (directory) url.searchParams.set("directory", directory)
  const response = await fetcher(new Request(url, { headers: input.headers, signal }))
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`Could not load conversation history (${response.status})`)
  const value: unknown = await response.json()
  if (!Array.isArray(value)) return []
  return value.filter(isMessageBundle)
}

export async function loadSessionMessageHistory(
  client: ReturnType<typeof createStodexClient>,
  input: TuiInput,
  sessionID: string,
  directory = input.directory,
  signal?: AbortSignal,
  onProjected?: (messages: SessionMessage[]) => void,
) {
  const [projected, legacy] = await Promise.all([
    loadProjectedSessionMessages(client, sessionID, signal).then(messages => {
      if (messages && !signal?.aborted) onProjected?.(messages)
      return messages
    }),
    loadLegacySessionMessages(input, sessionID, directory, signal),
  ])
  return { projected: projected ?? [], legacy: legacy ?? [], missing: projected === undefined && legacy === undefined }
}

async function loadProjectedSessionMessages(
  client: ReturnType<typeof createStodexClient>,
  sessionID: string,
  signal?: AbortSignal,
) {
  const projected: SessionMessage[] = []
  let cursor: string | undefined
  do {
    const result = await client.v2.session
      .messages({ sessionID, limit: 200, ...(cursor ? { cursor } : { order: "asc" }) }, { throwOnError: true, signal })
      .catch((error) => {
        if (isSessionNotFoundError(error, sessionID)) return undefined
        throw error
      })
    if (!result) return undefined
    if (Array.isArray(result.data)) return []
    projected.push(...(result.data?.data ?? []))
    cursor = result.data?.cursor?.next
  } while (cursor)
  // Local commands and notifications may be projected before an older chat
  // has any V2 conversation rows. Both stores can therefore contain history.
  return projected
}

export function mergeSessionHistory(
  history: { projected: SessionMessage[]; legacy?: MessageBundle[] },
  session: Pick<Session, "id" | "agent" | "model" | "directory"> | undefined,
) {
  const projected = adaptSessionMessages(history.projected, session)
  if (!history.legacy?.length) return projected
  const ids = new Set(history.projected.map((message) => message.id))
  // Projection order is the durable event order. Restoration files and queued
  // prompts can carry a creation time earlier than the summary they follow.
  return mergeLocalMessageOrder(projected, history.legacy.filter(message => !ids.has(message.info.id)),
    (left, right) => left.info.time.created - right.info.time.created)
}

function isMessageBundle(value: unknown): value is MessageBundle {
  if (typeof value !== "object" || value === null) return false
  if (!("info" in value) || !("parts" in value)) return false
  const info = value.info
  const parts = value.parts
  return typeof info === "object" && info !== null && typeof parts === "object" && Array.isArray(parts)
}

function useAppStore() {
  const store = useContext(AppStoreContext)
  if (!store) throw new ReferenceError("useAppState/useSetAppState cannot be called outside of an <AppStateProvider />")
  return store
}

export function useAppState<T>(selector: (state: AppState) => T) {
  const store = useAppStore()
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const snapshotRef = useRef<{ state: AppState; selector: (state: AppState) => T; value: T } | undefined>(undefined)
  const getSnapshot = useCallback(() => {
    const state = store.getState()
    if (snapshotRef.current?.state === state && snapshotRef.current.selector === selectorRef.current)
      return snapshotRef.current.value
    const value = selectorRef.current(state)
    snapshotRef.current = { state, selector: selectorRef.current, value }
    return value
  }, [store])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}

export function useSetAppState() {
  return useAppStore().setState
}

export function useAppStateStore() {
  return useAppStore()
}

export function useAppActions() {
  const actions = useContext(AppActionsContext)
  if (!actions) throw new ReferenceError("useAppActions cannot be called outside of an <AppStateProvider />")
  return actions
}

// The store retains this attempt for late restoration hooks. Once its summary
// animation is dismissed, the footer belongs to the normal session activity.
export function selectVisibleCompaction(state: AppState, sessionID?: string) {
  if (!sessionID) return
  const progress = state.compactionProgress?.[sessionID]
  const completion = state.compactionCompletion?.[sessionID]
  if (completion?.dismissed && progress?.phase === "compact" && completion.messageID === progress.messageID) return
  return progress
}

export function selectSessionPermissionMode(state: AppState, target?: string) {
  if (!target || target === state.sessionID) return state.permissionMode
  return sessionPermissionMode(state.sessions.find(session => session.id === target)?.metadata, "default")
}

export function selectSession(state: AppState) {
  return state.sessions.find((session) => session.id === state.sessionID)
}

export function selectAgent(state: AppState) {
  return (
    state.agents.find((agent) => agent.name === state.agentName) ??
    state.agents.find((agent) => !agent.hidden && agent.mode !== "subagent")
  )
}

export function selectModel(state: AppState) {
  const session = selectSession(state)
  if (state.modelID) return state.models.find((model) => `${model.providerID}/${model.modelID}` === state.modelID)
  if (session?.model)
    return state.models.find(
      (model) => model.providerID === session?.model?.providerID && model.modelID === session.model.id,
    )
  return state.models[0]
}

export function selectSessionModel(state: AppState, sessionID?: string) {
  if (!sessionID || sessionID === state.sessionID) return selectModel(state)
  const session = state.sessions.find((candidate) => candidate.id === sessionID)
  if (!session?.model) return selectModel(state)
  return state.models.find(
    (model) => model.providerID === session.model?.providerID && model.modelID === session.model.id,
  )
}

export function selectVariant(state: AppState) {
  if (state.variant !== undefined || state.modelID !== undefined) return state.variant
  return selectSession(state)?.model?.variant ?? selectAgent(state)?.variant
}

export function supportedVariant(model: ModelChoice | undefined, variant: string | undefined) {
  if (!variant || variant === "default") return variant
  if (["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(variant)) {
    return variant
  }
  const variants = model?.model.variants
  const options = variants && Object.hasOwn(variants, variant) ? variants[variant] : undefined
  return options && options.disabled !== true ? variant : undefined
}

function sessionVariant(state: AppState, sessionID: string, selected?: string) {
  const session = state.sessions.find((candidate) => candidate.id === sessionID)
  const model = state.models.find(
    (candidate) => candidate.providerID === session?.model?.providerID && candidate.modelID === session.model.id,
  )
  return supportedVariant(model, selected ?? session?.model?.variant)
}

function upsertSession(items: Session[], item: Session) {
  return [item, ...items.filter((existing) => existing.id !== item.id)].toSorted(
    (left, right) => right.time.updated - left.time.updated,
  )
}

function isDreamSession(session: Session) {
  return session.metadata?.memoryInternal === "dream"
}

export function mergeSessionMessages(remote: MessageBundle[], live: MessageBundle[], projected: boolean, before?: MessageBundle[]) {
  if (!remote.length) return live
  const liveByID = new Map(live.map(message => [message.info.id, message]))
  const ordered = reconcileMessageOrder(remote, live, liveByID)
  const previousByID = new Map(before?.map(message => [message.info.id, message]))
  if (projected) {
    // EventV2 completion can reach the TUI before the durable projector catches up.
    // A refresh may add remote data, but it must not regress completed live fragments.
    const merged = [
      ...ordered.map((message) => {
        const current = liveByID.get(message.info.id)
        if (current && isDeepStrictEqual(message, current)) return current
        if (!current || message.info.role !== "assistant" || current.info.role !== "assistant") return message
        const preserveCompleted = current.info.time.completed !== undefined && message.info.time.completed === undefined
        const remotePartIDs = new Set(message.parts.map((part) => part.id))
        const liveParts = new Map(current.parts.map(part => [part.id, part]))
        const previous = previousByID.get(message.info.id)
        const previousParts = new Map(previous?.parts.map(part => [part.id, part]))
        return {
          ...current,
          ...message,
          info: preserveCompleted || (before && current.info !== previous?.info) ? current.info : message.info,
          parts: [
            ...message.parts.map((part) => {
              const local = liveParts.get(part.id)
              if (part.type === "reasoning" && redactedReasoningPart(part.metadata)) return part
              if (local?.type === "reasoning" && redactedReasoningPart(local.metadata)) return local
              if (local?.type === "reasoning" && part.type === "reasoning" &&
                  local.time.end !== undefined && part.time.end === undefined) return local
              if (preserveCompleted && local) return local
              // Events delivered during the read are newer than its snapshot,
              // including tool state transitions before the assistant completes.
              if (before && local && local !== previousParts.get(part.id)) return local
              if (part.type !== "text" && part.type !== "reasoning") return part
              if (local?.type !== part.type || part.text || !local.text) return part
              return local
            }),
            ...current.parts.filter(
              (part) =>
                !remotePartIDs.has(part.id) &&
                (preserveCompleted || (part.type === "reasoning" && redactedReasoningPart(part.metadata)) ||
                  (before && part !== previousParts.get(part.id)) ||
                  ((part.type === "text" || part.type === "reasoning") && Boolean(part.text))),
            ),
          ],
        }
      }),
    ]
    // Resume reconciles history after attaching the event stream. An unchanged
    // snapshot must not invalidate the transcript's full-history adaptation.
    return merged.length === live.length && merged.every((message, index) => message === live[index]) ? live : merged
  }
  const merged = [
    ...ordered.map((message) => {
      const current = liveByID.get(message.info.id)
      if (!current || current === message) return message
      // Preserve events received during this read, but do not preserve an old
      // preloaded legacy snapshot over a newer authoritative response.
      const previous = previousByID.get(message.info.id)
      if (current === previous) return isDeepStrictEqual(message, current) ? current : message
      const remotePartIDs = new Set(message.parts.map((part) => part.id))
      const liveParts = new Map(current.parts.map(part => [part.id, part]))
      const previousParts = new Map(previous?.parts.map(part => [part.id, part]))
      return {
        ...message,
        ...current,
        info: current.info === previous?.info ? message.info : current.info,
        parts: [
          ...message.parts.map((part) => {
            const local = liveParts.get(part.id)
            return local && local !== previousParts.get(part.id) ? local : part
          }),
          ...current.parts.filter((part) => !remotePartIDs.has(part.id)),
        ],
      }
    }),
  ]
  return merged.length === live.length && merged.every((message, index) => message === live[index]) ? live : merged
}

function reconcileMessageOrder(remote: MessageBundle[], live: MessageBundle[], liveByID: ReadonlyMap<string, MessageBundle>) {
  const remoteIDs = new Set(remote.map(message => message.info.id))
  const retained = live.filter(message => !remoteIDs.has(message.info.id))
  if (!retained.length) return remote
  // Shared messages anchor both sequences. Creation time only places a row
  // between messages whose relative order has never been observed together.
  const ordered: MessageBundle[] = []
  let i = 0
  for (const message of remote) {
    const shared = liveByID.has(message.info.id)
    while (i < live.length && !remoteIDs.has(live[i]!.info.id) && (shared || compareMessageCreation(live[i]!, message) < 0)) {
      ordered.push(live[i++]!)
    }
    if (shared) {
      if (live[i]?.info.id !== message.info.id) return mergeLocalMessageOrder(remote, retained)
      i++
    }
    ordered.push(message)
  }
  return ordered.concat(live.slice(i))
}

function compareMessageCreation(left: MessageBundle, right: MessageBundle) {
  return left.info.time.created - right.info.time.created || left.info.id.localeCompare(right.info.id)
}

function mergeLocalMessageOrder(remote: MessageBundle[], local: MessageBundle[], compare = compareMessageCreation) {
  if (!local.length) return remote
  const pending = local.toSorted(compare)
  const result: MessageBundle[] = []
  let index = 0
  // A cancelled optimistic prompt may never enter durable history. Keep it
  // (and any interruption anchored to it) in time order across completion
  // refreshes, without changing the server's ordering of its own messages.
  for (const message of remote) {
    while (index < pending.length && compare(pending[index]!, message) <= 0) result.push(pending[index++]!)
    result.push(message)
  }
  return [...result, ...pending.slice(index)]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function adaptClaudeFileReadResult(tool: string, structured: Record<string, unknown>) {
  if (tool.toLowerCase() !== "read" || structured.encoding !== "base64") return structured
  const base64 = structured.content
  const mime = structured.mime
  if (
    typeof base64 !== "string" ||
    (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/gif" && mime !== "image/webp")
  ) {
    return structured
  }
  return {
    type: "image",
    file: {
      base64,
      type: mime,
      originalSize: Buffer.byteLength(base64, "base64"),
    },
  }
}

function hookActivityFromMetadata(metadata: unknown): SessionHookActivity | undefined {
  if (!isRecord(metadata) || !isRecord(metadata.hook)) return undefined
  const hook = metadata.hook
  if (typeof hook.hookID !== "string" || typeof hook.hookName !== "string" || typeof hook.event !== "string") {
    return undefined
  }
  return {
    hookID: hook.hookID,
    hookName: hook.hookName,
    hookEvent: hook.event,
    ...(typeof hook.toolUseID === "string" ? { toolUseID: hook.toolUseID } : {}),
    resolved: hook.phase === "response" || typeof hook.outcome === "string",
  }
}

function deriveHookActivities(messages: SessionMessage[]) {
  return messages.flatMap((message) => {
    if (message.type !== "synthetic") return []
    const activity = hookActivityFromMetadata(message.metadata)
    return activity ? [activity] : []
  })
}

function upsertHookActivity(items: SessionHookActivity[], item: SessionHookActivity) {
  const existing = items.find((candidate) => candidate.hookID === item.hookID)
  if (!existing) return [...items, item]
  return items.map((candidate) =>
    candidate.hookID === item.hookID
      ? {
          ...candidate,
          ...item,
          toolUseID: item.toolUseID ?? candidate.toolUseID,
          resolved: candidate.resolved || item.resolved,
        }
      : candidate,
  )
}

function resolveHookActivity(items: SessionHookActivity[], hookID: string) {
  return items.map((item) => (item.hookID === hookID ? { ...item, resolved: true } : item))
}

function mergeHookActivities(current: SessionHookActivity[], remote: SessionHookActivity[]) {
  return remote.reduce(upsertHookActivity, current)
}

export function adaptSessionMessages(messages: SessionMessage[], session: Pick<Session, "id" | "agent" | "model" | "directory"> | undefined): MessageBundle[] {
  const fallbackModel = session?.model
    ? { providerID: session.model.providerID, modelID: session.model.id, variant: session.model.variant }
    : { providerID: "unknown", modelID: "unknown" }
  return messages.flatMap((message): MessageBundle[] => {
    // V2 system messages are model-only ContextUpdated instructions, including
    // auto-memory. Match Claude's hidden meta messages at this display boundary;
    // durable history and the provider's system messages remain intact.
    if (message.type === "system") return []
    // Agent and model switches are durable control events, not conversation
    // messages, including when restoring history.
    if (message.type === "agent-switched" || message.type === "model-switched") return []
    // The interaction already has a durable visible record. Its queued model
    // input contains reporting instructions and must not become a second user bubble.
    if (message.type === "user" && message.id.startsWith("msg_workflow_notification_") &&
      message.metadata?.workflowNotification === true && message.metadata.taskNotification === true &&
      message.metadata.workflowInteractionNotification === true && isRecord(message.metadata.origin) &&
      message.metadata.origin.kind === "task-notification") return []
    if (message.type === "user" || (message.type === "synthetic" && message.metadata?.displayRole === "user")) {
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? (message.type === "synthetic" ? message.sessionID : ""),
        role: "user",
        time: message.time,
        agent: session?.agent ?? "general",
        model: fallbackModel,
      }
      const parts: Part[] = [
        {
          id: `${message.id}:text`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: message.text,
          synthetic:
            message.type === "synthetic" &&
            message.metadata?.memoryCommandOutput !== true &&
            message.metadata?.taskNotification !== true,
          metadata: message.metadata,
        },
        ...(message.type === "user" ? message.files ?? [] : []).map((file, index) => ({
          id: `${message.id}:file:${index}`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "file" as const,
          mime: file.mime,
          filename: file.name,
          url: file.uri,
        })),
      ]
      return [{ info, parts }]
    }
    if (message.type === "synthetic") {
      if (!message.text && message.metadata?.checklistPlacement !== undefined) return []
      const text = message.text
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? (message.type === "synthetic" ? message.sessionID : ""),
        role: "assistant",
        time: message.metadata?.memoryCommandOutput === true
          ? { ...message.time, completed: message.time.created }
          : message.time,
        parentID: typeof message.metadata?.parentID === "string" ? message.metadata.parentID : "",
        modelID: fallbackModel.modelID,
        providerID: fallbackModel.providerID,
        mode: "",
        agent: session?.agent ?? "general",
        path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      return [
        {
          info,
          parts: [
            {
              id: `${message.id}:text`,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "text",
              text,
              synthetic: message.type === "synthetic" && message.metadata?.memoryCommandOutput !== true,
              metadata: {
                ...message.metadata,
                ...(message.metadata?.memoryCommandOutput === true
                  ? {}
                  : { claudeType: message.type === "synthetic" ? "synthetic" : "system" }),
              },
            },
          ],
        },
      ]
    }
    if (message.type === "shell") {
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? "",
        role: "user",
        time: { created: message.time.created },
        agent: session?.agent ?? "general",
        model: fallbackModel,
      }
      const parts: Part[] = [
        {
          id: `${message.id}:command`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: message.command,
          metadata: { ...message.metadata, claudeType: "bash-input" },
        },
      ]
      if (message.output || message.stderr) {
        parts.push({
          id: `${message.id}:output`,
          sessionID: info.sessionID,
          messageID: info.id,
          type: "text",
          text: [message.output, message.stderr].filter(Boolean).join("\n"),
          metadata: {
            ...message.metadata,
            claudeType: "bash-output",
            exitCode: message.exitCode,
            interrupted: message.interrupted,
          },
        })
      }
      return [{ info, parts }]
    }
    if (message.type === "compaction") {
      const info: Message = {
        id: message.id,
        sessionID: session?.id ?? "",
        role: "assistant",
        time: message.time,
        parentID: "",
        modelID: fallbackModel.modelID,
        providerID: fallbackModel.providerID,
        mode: "",
        agent: session?.agent ?? "general",
        path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      return [
        {
          info,
          contextSummary: message.summary,
          ...(typeof message.metadata?.compaction === "object" && message.metadata.compaction !== null &&
            "transcriptPath" in message.metadata.compaction && typeof message.metadata.compaction.transcriptPath === "string"
            ? { contextTranscriptPath: message.metadata.compaction.transcriptPath } : {}),
          ...(message.recent ? { contextRecent: message.recent } : {}),
          ...(message.tokenEstimate ? { contextTokenEstimate: message.tokenEstimate } : {}),
          parts: [
            {
              id: `${message.id}:compaction`,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "compaction",
              auto: message.reason === "auto",
            },
          ],
        },
      ]
    }
    if (message.type !== "assistant") return []
    const info: Message = {
      id: message.id,
      sessionID: session?.id ?? "",
      role: "assistant",
      time: message.time,
      parentID: "",
      modelID: message.model.id,
      providerID: message.model.providerID,
      mode: "",
      agent: message.agent,
      path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
      cost: message.cost ?? 0,
      tokens: message.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...(message.usageKnown === undefined ? {} : { usageKnown: message.usageKnown }),
      ...(message.costKnown === undefined ? {} : { costKnown: message.costKnown }),
      ...(message.error
        ? {
            error:
              message.error.type === "unknown"
                ? { name: "APIError" as const, data: { message: message.error.message, isRetryable: false } }
                : { name: "UnknownError" as const, data: { message: message.error.message } },
          }
        : {}),
      ...(message.finish ? { finish: message.finish } : {}),
    }
    const parts = message.content.flatMap((part): Part[] => {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.type === "text")
          return [{ id: part.id, sessionID: info.sessionID, messageID: info.id, type: "text", text: part.text }]
        const hidden = redactedReasoning(part.providerMetadata)
        const time = part.time ?? message.time
        return [
          {
            id: part.id,
            sessionID: info.sessionID,
            messageID: info.id,
            type: "reasoning",
            text: hidden ? "" : part.text,
            time: { start: time.created, end: time.completed },
            ...(hidden ? { metadata: { redacted: true } } : part.providerMetadata ? { metadata: { providerMetadata: part.providerMetadata } } : {}),
          },
        ]
      }
      if (part.type === "tool") {
        const started = part.time.created
        if (part.state.status === "pending")
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: { status: "pending", input: {}, raw: part.state.input },
            },
          ]
        if (part.state.status === "running")
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: {
                status: "running",
                input: part.state.input,
                title: part.name,
                metadata: part.state.structured,
                time: { start: started },
              },
            },
          ]
        if (part.state.status === "completed") {
          const content = part.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
          const metadata = adaptClaudeFileReadResult(part.name, part.state.structured)
          return [
            {
              id: part.id,
              sessionID: info.sessionID,
              messageID: info.id,
              type: "tool",
              callID: part.id,
              tool: part.name,
              state: {
                status: "completed",
                input: part.state.input,
                output:
                  metadata.type === "image"
                    ? content || "Image read successfully"
                    : typeof part.state.result === "string"
                      ? part.state.result
                      : content || JSON.stringify(part.state.result ?? part.state.content),
                title: part.name,
                metadata,
                time: { start: started, end: part.time.completed ?? Date.now() },
                ...(part.state.attachments
                  ? {
                      attachments: part.state.attachments.map((file, index) => ({
                        id: `${part.id}:attachment:${index}`,
                        sessionID: info.sessionID,
                        messageID: info.id,
                        type: "file" as const,
                        mime: file.mime,
                        filename: file.name,
                        url: file.uri,
                      })),
                    }
                  : {}),
              },
            },
          ]
        }
        return [
          {
            id: part.id,
            sessionID: info.sessionID,
            messageID: info.id,
            type: "tool",
            callID: part.id,
            tool: part.name,
            state: {
              status: "error",
              input: part.state.input,
              error: part.state.error.message,
              metadata: isInterruptedMessage(part.state.error.message) ? { interrupted: true } : undefined,
              time: { start: started, end: part.time.completed ?? Date.now() },
            },
          },
        ]
      }
      return []
    })
    return [{ info, parts }]
  })
}

function mergeBootstrapItems<T extends { id: string }>(items: T[], events: ReadonlyMap<string, T | null>) {
  return Array.from(events).reduce<T[]>(
    (next, [id, item]) => (item ? upsertByID(next, item) : next.filter((candidate) => candidate.id !== id)),
    items,
  )
}

function isSessionRelated(sessionID: string, rootID: string, sessions: Map<string, Session>) {
  const seen = new Set<string>()
  let current: string | undefined = sessionID
  while (current !== undefined && !seen.has(current)) {
    if (current === rootID) return true
    seen.add(current)
    current = sessions.get(current)?.parentID
  }
  return false
}

function adaptV2PermissionRequest(request: PermissionV2Request): PermissionRequest {
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: request.resources,
    metadata: request.metadata ?? {},
    always: request.save ?? [],
    ...(request.source?.type === "tool"
      ? { tool: { messageID: request.source.messageID, callID: request.source.callID } }
      : {}),
  }
}

function adaptV2QuestionRequest(request: QuestionV2Request): QuestionRequest {
  return {
    id: request.id,
    sessionID: request.sessionID,
    questions: request.questions,
    ...(request.tool ? { tool: request.tool } : {}),
  }
}

function upsertByID<T extends { id: string }>(items: T[], item: T) {
  return [...items.filter((existing) => existing.id !== item.id), item]
}

function upsertPendingInput(items: SessionPendingInput[], input: SessionPendingInput) {
  const index = items.findIndex((item) => item.id === input.id)
  if (index < 0) return [...items, input]
  return items.map((item, itemIndex) => (itemIndex === index ? input : item))
}

function removePendingInput(pendingInputs: AppState["pendingInputs"], sessionID: string, messageID: string) {
  const next = (pendingInputs[sessionID] ?? []).filter((input) => input.id !== messageID)
  if (next.length > 0) return { ...pendingInputs, [sessionID]: next }
  return Object.fromEntries(Object.entries(pendingInputs).filter(([id]) => id !== sessionID))
}

function clearCompactionCompletion(store: AppStateStore, sessionID: string) {
  if (!store.getState().compactionCompletion?.[sessionID]) return
  store.setState(current => ({
    ...current,
    compactionCompletion: Object.fromEntries(Object.entries(current.compactionCompletion ?? {}).filter(([id]) => id !== sessionID)),
  }))
}

function isPendingCompaction(request: CompactionRequest | undefined) {
  return request !== undefined && !request.cancelled && !request.failureReported && !request.summaryCommitted
}

function setCompactionProgress(
  store: AppStateStore,
  sessionID: string,
  phase?: CompactionProgress["phase"],
  timestamp = Date.now(),
  messageID?: string,
) {
  const previous = store.getState().compactionProgress?.[sessionID]
  const resetResponse = messageID !== undefined && messageID !== previous?.messageID
  if (previous?.phase === phase && !resetResponse) return
  store.setState((current) => ({
    ...current,
    compactionProgress: phase
      ? {
          ...current.compactionProgress,
          [sessionID]: {
            phase,
            messageID: messageID ?? previous?.messageID,
            startedAt: resetResponse && previous?.messageID ? timestamp : previous?.startedAt ?? timestamp,
            responseLengthRef: resetResponse ? { current: 0 } : (previous?.responseLengthRef ?? { current: 0 }),
            responding: !resetResponse && previous?.responding === true,
          },
        }
      : Object.fromEntries(Object.entries(current.compactionProgress ?? {}).filter(([id]) => id !== sessionID)),
  }))
}

function newLiveActivity(timestamp: number): SessionLiveActivity {
  return {
    mode: "requesting",
    startedAt: timestamp,
    responseLengthRef: { current: 0 },
    fragmentLengths: new Map(),
    activeTools: new Map(),
  }
}

function ensureLiveActivity(store: AppStateStore, sessionID: string, timestamp = Date.now()) {
  clearInactiveSession(store, sessionID)
  const existing = store.getState().liveActivity?.[sessionID]
  if (existing) return existing
  const activity = newLiveActivity(timestamp)
  store.setState((current) => ({
    ...current,
    liveActivity: { ...(current.liveActivity ?? {}), [sessionID]: activity },
  }))
  return activity
}

function clearInactiveSession(store: AppStateStore, sessionID: string) {
  if (!store.getState().inactiveSessions?.[sessionID]) return
  store.setState((current) => ({
    ...current,
    inactiveSessions: { ...current.inactiveSessions, [sessionID]: false },
  }))
}

function setLiveActivityMode(store: AppStateStore, sessionID: string, mode: SpinnerMode, timestamp = Date.now()) {
  const activity = ensureLiveActivity(store, sessionID, timestamp)
  const next = { ...activity, mode, retry: undefined }
  store.setState((current) => ({
    ...current,
    liveActivity: { ...(current.liveActivity ?? {}), [sessionID]: next },
  }))
  return next
}

type LiveTextPart = { text: string; startedAt?: number; pending?: Map<number, string>; ended?: boolean; redacted?: boolean; unverified?: boolean }

function restoreSessionActivity(
  state: Pick<AppState, "liveActivity" | "status">,
  sessionID: string,
  messages: MessageBundle[],
) {
  const activity = state.liveActivity[sessionID]
  const status = state.status[sessionID]?.type
  if (!activity && status !== "busy" && status !== "retry") return state.liveActivity
  // Context restoration rows are projected as assistant bundles, but they
  // never own a provider stream. A compact boundary still ends the old one.
  const latest = messages.findLast(message => message.info.role === "assistant" && (
    message.info.summary || !message.parts.length ||
    message.parts.some(part => part.type !== "text" || (!part.synthetic && !part.ignored))
  ))
  if (!latest || latest.info.role !== "assistant") return state.liveActivity
  const owner = activity?.assistantMessageID
  // A just-started local turn may not have reached the snapshot yet.
  if (owner && owner !== latest.info.id && !messages.some(message => message.info.id === owner)) return state.liveActivity
  if (latest.info.time.completed !== undefined || latest.info.error || latest.info.summary ||
    latest.parts.some(part => part.type === "compaction")) {
    if (!activity?.streamingParts) return state.liveActivity
    return { ...state.liveActivity, [sessionID]: { ...activity, streamingParts: undefined } }
  }
  const previous = owner === latest.info.id ? activity?.streamingParts : undefined
  const parts = restoredStreamParts(previous, latest)
  if (activity && owner === latest.info.id && parts === previous) return state.liveActivity
  return {
    ...state.liveActivity,
    [sessionID]: {
      ...(activity ?? newLiveActivity(latest.info.time.created)),
      assistantMessageID: latest.info.id,
      streamingParts: parts,
    },
  }
}

// Reconcile durable UTF-16 prefixes with deltas that arrived before the history read.
function restoredStreamParts(parts: SessionLiveActivity["streamingParts"], message?: MessageBundle) {
  if (!message || message.info.role !== "assistant") return parts
  if (message.info.time.completed !== undefined || message.info.summary || message.contextSummary !== undefined) return undefined
  const merged = new Map<string, LiveTextPart>()
  for (const part of message.parts) {
    if (part.type !== "text" && part.type !== "reasoning") continue
    if (part.type === "text" && (part.synthetic || part.ignored)) continue
    const key = `${part.type}:${part.id}`
    const previous = parts?.get(key)
    if (part.type === "reasoning" && redactedReasoningPart(part.metadata)) {
      merged.set(key, previous?.redacted ? previous : { text: "", redacted: true, ended: true })
      continue
    }
    const visible = previous?.unverified ? { ...previous, unverified: false } : previous
    merged.set(key, appendLiveText(visible, part.text, 0))
  }
  if (!merged.size) return parts
  for (const [key, part] of parts ?? []) if (!merged.has(key)) merged.set(key, part)
  return merged
}

function canStreamText(state: AppState, part: { sessionID: string; assistantMessageID: string }) {
  const live = state.liveActivity[part.sessionID]
  if (live?.assistantMessageID && live.assistantMessageID !== part.assistantMessageID) return false
  return !!live?.streamingParts || !state.messages[part.sessionID]?.some(({ info }) =>
    info.id === part.assistantMessageID && info.role === "assistant" && info.time.completed !== undefined
  )
}

function appendLiveText(previous: LiveTextPart | undefined, delta: string, offset?: number): LiveTextPart {
  const part = previous ?? { text: "" }
  if (part.ended || !delta) return part
  const start = offset ?? part.text.length
  if (!Number.isSafeInteger(start) || start < 0 || start + delta.length <= part.text.length) return part
  if (start > part.text.length) {
    if ((part.pending?.get(start)?.length ?? 0) >= delta.length) return part
    return { ...part, pending: new Map(part.pending).set(start, delta) }
  }
  let text = part.text + delta.slice(part.text.length - start)
  if (!part.pending) return { ...part, text }
  const pending = new Map(part.pending)
  for (const [index, chunk] of [...pending].sort((a, b) => a[0] - b[0])) {
    if (index > text.length) break
    text += chunk.slice(text.length - index)
    pending.delete(index)
  }
  return { ...part, text, pending: pending.size ? pending : undefined }
}

function appendLiveActivityDelta(
  store: AppStateStore,
  sessionID: string,
  fragmentID: string,
  delta: string,
  timestamp = Date.now(),
) {
  const activity = ensureLiveActivity(store, sessionID, timestamp)
  activity.fragmentLengths.set(fragmentID, (activity.fragmentLengths.get(fragmentID) ?? 0) + delta.length)
  activity.responseLengthRef.current += delta.length
  return activity
}

function settleLiveActivityFragment(
  store: AppStateStore,
  sessionID: string,
  fragmentID: string,
  text: string,
  timestamp = Date.now(),
) {
  const activity = ensureLiveActivity(store, sessionID, timestamp)
  activity.responseLengthRef.current += Math.max(0, text.length - (activity.fragmentLengths.get(fragmentID) ?? 0))
  activity.fragmentLengths.set(fragmentID, text.length)
  return activity
}

function updateMessage(messages: AppState["messages"], info: Message) {
  const list = messages[info.sessionID] ?? []
  const index = list.findIndex(item => item.info.id === info.id)
  return {
    ...messages,
    [info.sessionID]: index < 0 ? mergeLocalMessageOrder(list, [{ info, parts: [] }])
      : list.with(index, { ...list[index]!, info }),
  }
}

function updatePart(messages: AppState["messages"], part: Part) {
  const list = messages[part.sessionID] ?? []
  return {
    ...messages,
    [part.sessionID]: list.map((message) =>
      message.info.id === part.messageID
        ? {
            ...message,
            parts: upsertByID(message.parts, part).toSorted((left, right) => left.id.localeCompare(right.id)),
          }
        : message,
    ),
  }
}

function appendPartDelta(
  messages: AppState["messages"],
  sessionID: string,
  messageID: string,
  partID: string,
  field: string,
  delta: string,
) {
  return {
    ...messages,
    [sessionID]: (messages[sessionID] ?? []).map((message) => {
      if (message.info.id !== messageID) return message
      return {
        ...message,
        parts: message.parts.map((part) => {
          if (part.id !== partID || field !== "text") return part
          if (part.type !== "text" && part.type !== "reasoning") return part
          return { ...part, text: part.text + delta }
        }),
      }
    }),
  }
}

function ensureProjectedAssistantMessage(
  messages: AppState["messages"],
  sessions: Session[],
  sessionID: string,
  messageID: string,
  timestamp: number,
  agent?: string,
  model?: { providerID: string; id: string },
) {
  if (messages[sessionID]?.some((message) => message.info.id === messageID)) return messages
  const session = sessions.find((candidate) => candidate.id === sessionID)
  return updateMessage(messages, {
    id: messageID,
    sessionID,
    role: "assistant",
    time: { created: timestamp },
    parentID: "",
    modelID: model?.id ?? session?.model?.id ?? "unknown",
    providerID: model?.providerID ?? session?.model?.providerID ?? "unknown",
    mode: "",
    agent: agent ?? session?.agent ?? "general",
    path: { cwd: session?.directory ?? "", root: session?.directory ?? "" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  })
}

function ensureProjectedAssistantPart(
  messages: AppState["messages"],
  sessions: Session[],
  sessionID: string,
  messageID: string,
  partID: string,
  type: "text" | "reasoning",
  timestamp: number,
) {
  const next = ensureProjectedAssistantMessage(messages, sessions, sessionID, messageID, timestamp)
  const message = next[sessionID]?.find((candidate) => candidate.info.id === messageID)
  if (message?.parts.some((part) => part.id === partID)) return next
  const part: Part =
    type === "text"
      ? { id: partID, sessionID, messageID, type, text: "" }
      : { id: partID, sessionID, messageID, type, text: "", time: { start: timestamp } }
  // V2 provider IDs identify blocks but do not sort chronologically (e.g. rs_ then msg_).
  return { ...next, [sessionID]: next[sessionID]!.map(item =>
    item === message ? { ...item, parts: [...item.parts, part] } : item) }
}

export function settleProjectedAssistantMessage(
  messages: AppState["messages"],
  sessionID: string,
  messageID: string,
  timestamp: number,
  finish: string,
  cost: number,
  tokens: {
    input: number
    output: number
    reasoning: number
    cache: { read: number; write: number }
  },
  usageKnown?: boolean,
  costKnown?: boolean,
) {
  return {
    ...messages,
    [sessionID]: (messages[sessionID] ?? []).map((message) => {
      if (message.info.id !== messageID || message.info.role !== "assistant") return message
      return {
        ...message,
        info: {
          ...message.info,
          time: { ...message.info.time, completed: timestamp },
          finish,
          cost,
          tokens,
          ...(usageKnown === undefined ? {} : { usageKnown }),
          ...(costKnown === undefined ? {} : { costKnown }),
        },
      }
    }),
  }
}

function setProjectedAssistantPartText(
  messages: AppState["messages"],
  sessionID: string,
  messageID: string,
  partID: string,
  text: string,
  completedAt?: number,
  providerMetadata?: unknown,
  redacted = false,
) {
  return {
    ...messages,
    [sessionID]: (messages[sessionID] ?? []).map((message) => {
      if (message.info.id !== messageID) return message
      return {
        ...message,
        parts: message.parts.map((part) => {
          if (part.id !== partID || (part.type !== "text" && part.type !== "reasoning")) return part
          if (part.type === "text") return { ...part, text }
          return {
            ...part,
            text,
            ...(completedAt === undefined ? {} : { time: { ...part.time, end: completedAt } }),
            ...(redacted ? { metadata: { redacted: true } } : providerMetadata === undefined ? {} : { metadata: { providerMetadata } }),
          }
        }),
      }
    }),
  }
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

function isSessionNotFoundError(error: unknown, sessionID: string) {
  const cause = error instanceof Error ? error.cause : undefined
  if (typeof cause === "object" && cause !== null && "body" in cause) {
    const body = cause.body
    if (
      typeof body === "object" &&
      body !== null &&
      "_tag" in body &&
      body._tag === "SessionNotFoundError" &&
      "sessionID" in body &&
      body.sessionID === sessionID
    ) {
      return true
    }
  }
  return errorMessage(error) === `Session not found: ${sessionID}`
}

function normalizeDynamicWorkflowState(state: DynamicWorkflowState | unknown): DynamicWorkflowViewState {
  const value = typeof state === "object" && state !== null ? (state as { named?: unknown; runs?: unknown }) : {}
  const named = Array.isArray(value.named) ? value.named.filter((item): item is string => typeof item === "string") : []
  const runs = Array.isArray(value.runs) ? value.runs : []
  return {
    named,
    runs: runs.flatMap((value): DynamicWorkflowRun[] => {
      if (typeof value !== "object" || value === null) return []
      const run = value as DynamicWorkflowRun
      if (typeof run.runId !== "string" || typeof run.workflowName !== "string") return []
      const agents = run.agents.flatMap((agent): DynamicWorkflowAgent[] => {
        if (typeof agent.id !== "number") return []
        return [
          {
            ...agent,
            id: agent.id,
            tokenCount: typeof agent.tokenCount === "number" ? agent.tokenCount : undefined,
            toolCount: typeof agent.toolCount === "number" ? agent.toolCount : undefined,
          },
        ]
      })
      return [
        {
          ...run,
          currentPhase: run.currentPhase ?? null,
          agents,
          agentCount: typeof run.agentCount === "number" ? run.agentCount : agents.length,
          startedAt: typeof run.startedAt === "number" ? run.startedAt : 0,
          updatedAt: typeof run.updatedAt === "number" ? run.updatedAt : 0,
        },
      ]
    }),
  }
}
