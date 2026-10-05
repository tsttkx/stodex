import { useTerminalSize } from "@anthropic/ink"
import type { CoordinatorRunSnapshot, CoordinatorState, Message, Part } from "@opencode-ai/sdk/v2"
import React, { useCallback, useEffect, useMemo, useState } from "react"
import { toolPresentation } from "../tool-message"
import type { AppState, DynamicWorkflowAgent, DynamicWorkflowRun, MessageBundle } from "../state"
import { useAppActions, useAppState } from "../state"
import { staticWorkflowAgentStatus, staticWorkflowPlanningStatus, staticWorkflowStatus } from "./status"
import { useWorkflowUsage, workflowContextTokens } from "./usage"
import { sessionWorkflowRuns } from "./session"
import { workflowAgentActivity } from "./activity"
import type { WorkflowStatus } from "./status"
import { WorkflowsPanel, type WorkflowPanelAdapter } from "../../src-ccb/workflow/panel/WorkflowsPanel"
import type { RunProgress } from "../../src-ccb/workflow/progress/store"
import type { LocalJSXCommandOnDone } from "../../src-claude/types/command"

type WorkflowItem = {
  id: string
  kind: "static" | "dynamic"
  name: string
  status: WorkflowStatus
  agentDone: number
  agentTotal: number
  tokens: number
  startedAt: number
  updatedAt: number
  agents: WorkflowAgent[]
  declaredPhases?: string[]
  phaseNames?: Record<string, string>
  dynamic?: DynamicWorkflowRun
  description?: string
  waiting?: string
}

type WorkflowAgent = {
  id: string
  label: string
  role: string
  attempt?: number
  scope?: string
  taskStatus?: string
  status: WorkflowStatus
  state: string
  /** Grouping key: Static phase ID or Dynamic phase title, separate from display names. */
  phase?: string
  model?: string
  tokenCount?: number
  toolCount?: number
  sessionId?: string
  startedAt?: number
  finishedAt?: number
  taskID?: string
  createdAt?: number
  error?: string
}

export function clampSelected(selected: number, length: number) {
  if (length === 0) return 0
  const value = Math.trunc(selected)
  if (Number.isNaN(value) || value < 0) return 0
  return Math.min(value, length - 1)
}

export function isRunTerminatedTransition(
  previous: Pick<DynamicWorkflowRun, "runId" | "status"> | null,
  current: Pick<DynamicWorkflowRun, "runId" | "status"> | null,
) {
  if (!previous || !current || previous.runId !== current.runId || previous.status !== "running") return false
  return current.status === "completed" || current.status === "failed" || current.status === "killed"
}

export function WorkflowPanel({
  selectedWorkflowID,
  onDone,
  onBackToBackgroundTasks,
  onSaveOpenChange,
  onViewingWorkflowChange,
  onListOpenChange,
  reservedCommandNames,
}: {
  selectedWorkflow: number
  selectedWorkflowID?: string
  onDone: LocalJSXCommandOnDone
  onBackToBackgroundTasks?: () => void
  onSaveOpenChange?: (open: boolean) => void
  onViewingWorkflowChange?: (runId?: string) => void
  onListOpenChange?: (open: boolean) => void
  reservedCommandNames?: ReadonlySet<string>
}) {
  const actions = useAppActions()
  const terminal = useTerminalSize()
  const coordinator = useAppState((state) => state.coordinator)
  const dynamic = useAppState((state) => state.dynamicWorkflow)
  const sessionID = useAppState((state) => state.sessionID)
  const permissions = useAppState((state) => state.permissions)
  const sessions = useAppState((state) => state.sessions)
  const messages = useAppState((state) => state.messages)
  const sessionStatus = useAppState((state) => state.status)
  const liveActivity = useAppState((state) => state.liveActivity)
  const [detailSessionID, setDetailSessionID] = useState<string>()
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<string>()
  const [viewingRunID, setViewingRunID] = useState(selectedWorkflowID)
  const viewingRunChanged = useCallback((id?: string) => {
    setViewingRunID(id)
    onViewingWorkflowChange?.(id)
  }, [onViewingWorkflowChange])

  const permissionRunIDs = useMemo(
    () =>
      new Set(
        permissions.flatMap((request) => {
          const value = request.metadata.workflowID
          return typeof value === "string" ? [value] : []
        }),
      ),
    [permissions],
  )
  const permissionSessionIDs = useMemo(() => new Set(permissions.map((request) => request.sessionID)), [permissions])
  const items = useMemo(
    () =>
      workflowItems(
        coordinator,
        sessionWorkflowRuns(dynamic?.runs ?? [], sessionID, sessions, messages),
        permissionRunIDs,
        permissionSessionIDs,
        sessions,
        messages,
        sessionStatus,
        selectedWorkflowID,
      ),
    [
      coordinator,
      dynamic?.runs,
      sessionID,
      messages,
      permissionRunIDs,
      permissionSessionIDs,
      sessionStatus,
      sessions,
      selectedWorkflowID,
    ],
  )
  const usage = useWorkflowUsage(items.filter((workflow) =>
    ["running", "paused", "permission"].includes(workflow.status) || workflow.id === viewingRunID,
  ).flatMap((workflow) => workflow.agents))
  const workflows = useMemo(
    () =>
      items.map((workflow) => {
        const agents = workflow.agents.map((agent) => {
          const persisted = agent.sessionId ? usage[agent.sessionId] : undefined
          if (!persisted) return agent
          return {
            ...agent,
            tokenCount: persisted.tokenCount,
            toolCount: Math.max(persisted.toolCount, agent.toolCount ?? 0),
          }
        })
        return { ...workflow, agents, tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0) }
      }),
    [items, usage],
  )
  const sessionByID = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions])
  const history = detailSessionID ? messages[detailSessionID] : undefined
  const detail = useMemo(() => transcriptDetails(history ?? []), [history])
  const ccbRuns = useMemo(
    () =>
      workflows.map((workflow) =>
        toCCBRun(workflow, messages, sessionByID, detail, detailSessionID, detailLoading, detailError, sessionStatus, liveActivity, permissionSessionIDs),
      ),
    [workflows, messages, sessionByID, detail, detailSessionID, detailLoading, detailError, sessionStatus, liveActivity, permissionSessionIDs],
  )
  useEffect(() => {
    if (!detailSessionID) return
    let cancelled = false
    setDetailLoading(true)
    setDetailError(undefined)
    void actions
      .loadSession(detailSessionID)
      .catch((error) => {
        if (!cancelled) setDetailError(String(error))
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [actions, detailSessionID])
  const workflowAdapter = useMemo<WorkflowPanelAdapter>(
    () => ({
      runs: ccbRuns,
      startAtList: !selectedWorkflowID,
      onListOpenChange,
      activeRunId: selectedWorkflowID,
      retainedRunId: selectedWorkflowID,
      onBack: onBackToBackgroundTasks,
      onSaveOpenChange,
      onViewingRunChange: viewingRunChanged,
      loadHistory: actions.loadWorkflowHistory,
      relaunch: async (runId, mode) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow || workflow.kind !== "dynamic" || !sessionID)
          throw new Error("Dynamic Workflow was not found in this session")
        return actions.relaunchDynamicWorkflow({ runId, sessionID, mode })
      },
      save: {
        paths: actions.getWorkflowSavePaths,
        write: async (input) => {
          if (reservedCommandNames?.has(input.name))
            throw new Error(`Command /${input.name} already exists. Choose another workflow name.`)
          return actions.saveWorkflow(input.kind, { runId: input.runId, name: input.name, scope: input.scope })
        },
      },
      load: async () => {
        await Promise.all([actions.refreshCoordinator(), actions.refreshDynamicWorkflow()])
      },
      kill: async (runId) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow) return
        await stopWorkflow(workflow, actions)
      },
      killAgent: async (runId, agentId, sessionId) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow) return false
        if (workflow.kind === "static") {
          const agent = workflow.agents.find((item) => item.sessionId === sessionId)
          if (!agent?.taskID) throw new Error("This Static Agent has no controllable task")
          if (agent.status !== "running" && agent.status !== "permission" && agent.status !== "paused")
            throw new Error("Agent is no longer running")
          await actions.coordinatorControl({
            action: "cancel_task",
            executionID: runId,
            taskID: agent.taskID,
            expectedJobID: sessionId,
            reason: "Stopped from Workflow panel",
          })
          return true
        }
        const controlAgentID = dynamicControlAgentID(workflow, sessionId, agentId)
        if (controlAgentID === undefined) {
          if (!sessionId) throw new Error("This Dynamic Agent has no controllable identity")
          return actions.abortSession(sessionId)
        }
        await actions.dynamicWorkflowControl({ action: "kill_agent", runId, agentId: controlAgentID })
        return true
      },
      restartAgent: async (runId, agentId, sessionId) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow) throw new Error("Workflow is no longer active")
        if (workflow.kind === "static") {
          const agent = workflow.agents.find((item) => item.sessionId === sessionId)
          if (!agent?.taskID || agent.status !== "running") throw new Error("Agent is no longer running")
          await actions.coordinatorControl({
            action: "retry_task",
            executionID: runId,
            taskID: agent.taskID,
            expectedJobID: sessionId,
          })
          return
        }
        const controlAgentID = dynamicControlAgentID(workflow, sessionId, agentId)
        if (controlAgentID === undefined) throw new Error("This Dynamic Agent has no restartable identity")
        await actions.dynamicWorkflowControl({ action: "restart_agent", runId, agentId: controlAgentID })
      },
      pause: async (run) => {
        const workflow = workflows.find((item) => item.id === run.runId)
        if (!workflow) return
        const action = run.status === "paused" ? "resume" : "pause"
        if (workflow.kind === "static") {
          await actions.coordinatorControl({
            action,
            executionID: workflow.id,
            reason: `${action} from Workflow panel`,
            allowUnchanged: true,
          })
          return
        }
        await actions.dynamicWorkflowControl({ action, runId: workflow.id })
      },
      onAgentOpen: (_run, selected) => setDetailSessionID(selected.sessionId),
    }),
    [
      actions,
      ccbRuns,
      onDone,
      onBackToBackgroundTasks,
      onSaveOpenChange,
      viewingRunChanged,
      onListOpenChange,
      reservedCommandNames,
      workflows,
      selectedWorkflowID,
      sessionID,
    ],
  )
  return <WorkflowsPanel onDone={onDone} adapter={workflowAdapter} availableRows={terminal.rows - 2} />
}

function workflowItems(
  coordinator: CoordinatorState | undefined,
  dynamic: DynamicWorkflowRun[],
  permissionRunIDs: Set<string>,
  permissionSessionIDs: Set<string>,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
  selectedWorkflowID?: string,
): WorkflowItem[] {
  // CCB 的面板消费有序 run 列表。旧服务端只有单 execution 字段时保留兼容回退。
  const staticRuns: CoordinatorRunSnapshot[] = coordinator?.executions?.length
    ? coordinator.executions
    : coordinator?.execution
      ? [{ execution: coordinator.execution, tasks: coordinator.tasks, jobs: coordinator.jobs }]
      : []
  const selected = coordinator?.execution
  const staticItems = [
    ...staticRuns,
    ...(selected &&
    coordinator &&
    selected.id === selectedWorkflowID &&
    !staticRuns.some((run) => run.execution.id === selectedWorkflowID)
      ? [{ execution: selected, tasks: coordinator.tasks, jobs: coordinator.jobs }]
      : []),
  ].flatMap((run): WorkflowItem[] => {
    const agents = staticWorkflowAgents(run, sessions, messages, sessionStatus)
    const status = staticWorkflowStatus(
      run.execution.status,
      run.execution.graphRevision,
      agents.some((agent) => !agent.taskID && ["coordinator", "intake", "architect"].includes(agent.role) && agent.status === "running"),
      agents.some((agent) => agent.sessionId !== undefined && permissionSessionIDs.has(agent.sessionId)),
      staticWorkflowPlanningStatus(run.execution.id, sessions),
    )
    return [
      {
        id: run.execution.id,
        kind: "static",
        name: run.execution.label ?? "delivery-pipeline",
        description: run.execution.description,
        waiting: !agents.some((agent) => agent.status === "running") && ["running", "paused", "permission"].includes(status)
          ? [...new Set(run.tasks.flatMap((task) => task.waitReason ? [task.waitReason] : []))].join(" · ") || undefined
          : undefined,
        status,
        agentDone: agents.filter((agent) => agent.status === "completed").length,
        agentTotal: agents.length,
        tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0),
        startedAt: numberValue(run.execution.createdAt),
        updatedAt: run.execution.finishedAt ?? Math.max(
          numberValue(run.execution.createdAt),
          ...run.jobs.map((job) => numberValue(job.finishedAt ?? job.startedAt ?? 0)),
          ...sessions.filter((session) => staticWorkflowExecutionID(session) === run.execution.id)
            .map((session) => session.time.updated),
        ),
        agents,
        declaredPhases: [...new Set([
          ...run.tasks.flatMap((task) => typeof task.phase === "number" ? [String(task.phase)] : []),
          ...agents.flatMap((agent) => agent.phase ? [agent.phase] : []),
        ])],
        phaseNames: Object.fromEntries(
          run.tasks.flatMap((task) =>
            typeof task.phase === "number"
              ? [
                  [
                    String(task.phase),
                    typeof task.phaseName === "string" && task.phaseName.trim()
                      ? task.phaseName.trim()
                      : `Phase ${task.phase}`,
                  ] as const,
                ]
              : [],
          ),
        ),
      },
    ]
  })
  return [
    ...staticItems,
    ...dynamic.map((run): WorkflowItem => {
      const agents = dynamicWorkflowAgents(
        run,
        sessions.filter((session) => dynamicWorkflowRunID(session) === run.runId),
        messages,
        sessionStatus,
      )
      return {
        id: run.runId,
        kind: "dynamic",
        name: run.workflowName,
        status:
          run.status !== "running"
            ? dynamicStatus(run.status)
            : run.paused
              ? "paused"
              : permissionRunIDs.has(run.runId)
                ? "permission"
                : "running",
        agentDone: agents.filter((agent) => agent.status === "completed").length,
        agentTotal: Math.max(run.agentCount, agents.length),
        tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        agents,
        declaredPhases: run.declaredPhases,
        description: run.description,
        dynamic: run,
      }
    }),
  ]
}

function toCCBRun(
  workflow: WorkflowItem,
  messages: AppState["messages"],
  sessions: Map<string, AppState["sessions"][number]>,
  detail: ReturnType<typeof transcriptDetails>,
  detailSessionID?: string,
  loading = false,
  error?: string,
  sessionStatus: AppState["status"] = {},
  liveActivity: AppState["liveActivity"] = {},
  permissionSessionIDs: ReadonlySet<string> = new Set(),
): RunProgress {
  const status: RunProgress["status"] =
    workflow.status === "paused"
      ? "paused"
      : workflow.status === "permission"
        ? "permission"
        : workflow.status === "completed"
          ? "completed"
          : workflow.status === "failed"
            ? "failed"
            : workflow.status === "stopped"
              ? "killed"
              : "running"
  return {
    runId: workflow.id,
    kind: workflow.kind,
    workflowName: workflow.name,
    status,
    phases: workflow.dynamic?.phases ?? [],
    declaredPhases: workflow.declaredPhases ?? [
      ...new Set(workflow.agents.flatMap((agent) => (agent.phase ? [agent.phase] : []))),
    ],
    phaseNames: workflow.phaseNames,
    currentPhase: workflow.agents.find((agent) => agent.status === "running")?.phase ?? null,
    agents: workflow.agents.map((agent, index) => {
      const details = agentDetails(agent, messages, sessions)
      return {
      id: workflow.kind === "static" ? index : Number.isFinite(Number(agent.id)) ? Number(agent.id) : -(index + 1),
      label: agent.label,
      role: workflow.kind === "static" ? agent.role : undefined,
      attempt: agent.attempt,
      scope: agent.scope,
      taskStatus: agent.taskStatus,
      phase: agent.phase,
      status:
        agent.status === "running"
          ? "running"
          : agent.status === "paused" || agent.status === "permission"
            ? "paused"
            : "done",
      resultKind:
        agent.status === "completed"
          ? "ok"
          : agent.status === "running"
            ? undefined
            : agent.status === "stopped"
              ? "stopped"
              : "dead",
      tokenCount: agent.tokenCount,
      toolCount: agent.toolCount,
      model: agent.model,
      sessionId: agent.sessionId,
      ...details,
      error: agent.error,
      ...workflowAgentActivity({
        running: agent.status === "running" || agent.status === "permission",
        permission: agent.sessionId !== undefined && permissionSessionIDs.has(agent.sessionId),
        starting: agent.state === "claimed",
        status: agent.sessionId ? sessionStatus[agent.sessionId] : undefined,
        live: agent.sessionId ? liveActivity[agent.sessionId] : undefined,
        createdAt: agent.createdAt,
        startedAt: agent.state === "claimed" ? undefined : details.startedAt,
        finishedAt: details.finishedAt,
        history: agent.sessionId ? messages[agent.sessionId] ?? [] : [],
      }),
      ...(agent.sessionId === detailSessionID
        ? {
            ...detail,
            outcome: agent.status === "running" ? undefined : detail.outcome,
            loading,
            error: error ?? detail.error ?? agent.error,
          }
        : {}),
      }
    }),
    agentCount: workflow.agentTotal,
    startedAt: workflow.startedAt,
    updatedAt: workflow.updatedAt,
    description: workflow.description ?? (workflow.kind === "static" ? "Static Workflow" : "Dynamic Workflow"),
    waiting: workflow.waiting,
  }
}

function agentDetails(
  agent: WorkflowAgent,
  messages: AppState["messages"],
  sessions: Map<string, AppState["sessions"][number]>,
) {
  const session = agent.sessionId ? sessions.get(agent.sessionId) : undefined
  const history = agent.sessionId ? (messages[agent.sessionId] ?? []) : []
  const timestamps = history
    .flatMap((message) => [
      message.info.time.created,
      ...(message.info.role === "assistant" ? [message.info.time.completed] : []),
      ...message.parts.flatMap((part) =>
        part.type === "tool" && "time" in part.state
          ? [part.state.time.start, ...("end" in part.state.time ? [part.state.time.end] : [])]
          : [],
      ),
    ])
    .filter((time): time is number => typeof time === "number" && Number.isFinite(time))
  const updatedAt = Math.max(session?.time.updated ?? 0, ...timestamps) || undefined
  const times = {
    startedAt: agent.startedAt ?? session?.time.created ?? history[0]?.info.time.created,
    finishedAt: agent.status === "running" ? undefined : (agent.finishedAt ?? updatedAt),
    updatedAt,
  }
  return times
}

function transcriptDetails(history: MessageBundle[]) {
  const assistants = history.filter((message) => message.info.role === "assistant")
  const prompt = history
    .find((message) => message.info.role === "user")
    ?.parts.flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
    .join("\n")
  const activity = history.flatMap((message) =>
    message.parts.flatMap((part) => {
      if (part.type !== "tool") return []
      const presentation = toolPresentation(part)
      return [
        {
          label: `${presentation.name}${presentation.summary ? `(${presentation.summary})` : ""}`,
          status: part.state.status === "error" ? "failed" : part.state.status,
          input: part.state.input,
          output:
            part.state.status === "completed"
              ? part.state.output
              : part.state.status === "error"
                ? part.state.error
                : undefined,
        },
      ]
    }),
  )
  const outcome = assistants
    .findLast((message) => message.parts.some((part) => part.type === "text"))
    ?.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
  const failure = assistants.findLast((message) => message.info.role === "assistant" && message.info.error)?.info
  const parts = assistants.flatMap((message) => message.parts)
  const planningFailureIndex = parts.findLastIndex((part) =>
    part.type === "tool" && part.tool === "coordinator_planning" && part.state.status === "completed" &&
    (part.state.metadata?.status === undefined || part.state.metadata.status === "failed") &&
    part.state.input.action === "notify_main" && part.state.input.kind === "failed" &&
    typeof part.state.input.message === "string",
  )
  const planningFailure = parts[planningFailureIndex]
  const toolFailure = parts.slice(planningFailureIndex + 1).findLast((part) =>
    part.type === "tool" && part.state.status === "error",
  )
  const error =
    failure?.role === "assistant" && failure.error
      ? "data" in failure.error && failure.error.data && "message" in failure.error.data
        ? String(failure.error.data.message)
        : failure.error.name
      : planningFailure && toolFailure?.type === "tool" && toolFailure.state.status === "error"
        ? toolFailure.state.error
        : planningFailure?.type === "tool" && typeof planningFailure.state.input.message === "string"
          ? planningFailure.state.input.message
          : undefined
  return { prompt, activity, outcome, error }
}

function staticWorkflowAgents(
  coordinator: CoordinatorRunSnapshot,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent[] {
  const jobs = coordinator.jobs.toSorted((left, right) => numberValue(left.createdAt ?? 0) - numberValue(right.createdAt ?? 0) || left.id.localeCompare(right.id))
  const attempts = new Map<string, number>()
  const jobAgents = jobs.map((job) => {
    const task = coordinator.tasks.find((candidate) => candidate.id === job.taskID)
    const phase = job.role === "architect" ? /^phase-(\d+)$/.exec(job.taskID)?.[1] : undefined
    const attemptKey = `${job.taskID}:${job.role}`
    const attempt = (attempts.get(attemptKey) ?? 0) + 1
    attempts.set(attemptKey, attempt)
    const metrics = sessionMetrics(job.id, messages)
    const status = staticWorkflowAgentStatus(job.status, isSessionRunning(sessionStatus[job.id]))
    return {
      id: job.id,
      taskID: job.taskID,
      label: task?.title ?? (phase ? coordinator.tasks.find((candidate) => String(candidate.phase) === phase)?.phaseName ?? `Phase ${phase}` : job.role),
      role: job.role,
      attempt,
      scope: phase ? "Phase review" : job.role === "reviewer" ? "Task review" : undefined,
      taskStatus: task?.status,
      status,
      state: job.status,
      // Names may repeat or equal the synthetic "All" selector; only IDs identify Static phases.
      phase: typeof task?.phase === "number" ? String(task.phase) : phase,
      tokenCount: metrics?.tokenCount,
      toolCount: metrics?.toolCount,
      sessionId: job.id,
      startedAt: job.startedAt ? numberValue(job.startedAt) : undefined,
      finishedAt: job.finishedAt ? numberValue(job.finishedAt) : undefined,
      createdAt: typeof job.createdAt === "number" && Number.isFinite(job.createdAt) ? job.createdAt : undefined,
      error: job.error,
      model: metrics?.model ?? sessions.find((session) => session.id === job.id)?.model?.id,
    }
  })
  const jobSessionIDs = new Set(coordinator.jobs.map((job) => job.id))
  const agents = [
    ...sessions
      .filter(
        (session) => staticWorkflowExecutionID(session) === coordinator.execution.id && !jobSessionIDs.has(session.id),
      )
      .toSorted((left, right) => left.time.created - right.time.created)
      .map((session) => staticSessionAgent(session, messages, sessionStatus)),
    ...jobAgents,
  ]
  if (!["cancelled", "completed"].includes(coordinator.execution.status)) return agents
  const finishedAt = coordinator.execution.finishedAt ?? Math.max(
    numberValue(coordinator.execution.createdAt),
    ...agents.map((agent) => agent.finishedAt ?? sessions.find((session) => session.id === agent.sessionId)?.time.updated ?? 0),
  )
  return agents.map((agent) => ["running", "paused", "permission"].includes(agent.status)
    ? { ...agent, status: "stopped" as const, state: "cancelled", finishedAt }
    : agent.status === "stopped" && agent.finishedAt === undefined ? { ...agent, finishedAt } : agent)
}

function staticSessionAgent(
  session: AppState["sessions"][number],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent {
  const metrics = sessionMetrics(session.id, messages)
  const metadata = staticWorkflowMetadata(session)
  const status = staticWorkflowAgentStatus(metadata?.status, isSessionRunning(sessionStatus[session.id]))
  return {
    id: session.id,
    label: metadata?.role || sessionLabel(session.title) || "Static Workflow Agent",
    role: metadata?.role ?? session.agent ?? roleFromTitle(session.title) ?? "worker",
    status,
    state: metadata?.status ?? status,
    tokenCount: metrics?.tokenCount,
    toolCount: metrics?.toolCount,
    model: session.model?.id,
    sessionId: session.id,
    startedAt: session.time.created,
  }
}

function dynamicWorkflowAgents(
  run: DynamicWorkflowRun,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent[] {
  const available = sessions.toSorted((left, right) => left.time.created - right.time.created)
  const used = new Set<string>()
  const progress = run.agents.map((agent) => {
    const exact = agent.sessionId ? available.find((session) => session.id === agent.sessionId) : undefined
    const label = agent.label ?? `Workflow agent ${agent.id + 1}`
    const identified = available.findLast((session) => {
      const metadata = session.metadata?.dynamicWorkflow
      return isRecord(metadata) && metadata.agentID === agent.id
    })
    const matched =
      exact ??
      identified ??
      available.findLast((session) => !used.has(session.id) && sessionLabel(session.title) === label)
    const session = matched
    if (session) used.add(session.id)
    return dynamicAgent(agent, session, messages)
  })
  return [
    ...progress,
    ...available
      .filter((session) => !used.has(session.id))
      .filter((session) => {
        const metadata = session.metadata?.dynamicWorkflow
        return (
          !isRecord(metadata) ||
          typeof metadata.agentID !== "number" ||
          !run.agents.some((agent) => agent.id === metadata.agentID)
        )
      })
      .map((session, index) => dynamicSessionAgent(session, run.agents.length + index, messages, sessionStatus)),
  ]
}

function dynamicAgent(
  agent: DynamicWorkflowAgent,
  session: AppState["sessions"][number] | undefined,
  messages: AppState["messages"],
): WorkflowAgent {
  const sessionID = session?.id ?? agent.sessionId
  const metrics = sessionID ? sessionMetrics(sessionID, messages) : undefined
  const status =
    agent.status === "running"
      ? "running"
      : agent.resultKind === "ok"
        ? "completed"
        : agent.resultKind === "stopped"
          ? "stopped"
          : "failed"
  return {
    id: String(agent.id),
    label:
      agent.label ??
      agent.agentType ??
      session?.agent ??
      (session ? roleFromTitle(session.title) : undefined) ??
      (session ? sessionLabel(session.title) : undefined) ??
      `Agent ${agent.id + 1}`,
    role: agent.agentType ?? session?.agent ?? roleFromTitle(session?.title ?? "") ?? "general",
    status,
    state: status,
    phase: agent.phase,
    tokenCount: metrics?.tokenCount ?? (sessionID ? undefined : agent.tokenCount),
    toolCount:
      metrics || agent.toolCount !== undefined ? Math.max(metrics?.toolCount ?? 0, agent.toolCount ?? 0) : undefined,
    model: agent.model ?? metrics?.model ?? session?.model?.id,
    sessionId: sessionID,
  }
}

function dynamicSessionAgent(
  session: AppState["sessions"][number],
  index: number,
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent {
  const metrics = sessionMetrics(session.id, messages)
  const status = isSessionRunning(sessionStatus[session.id]) ? "running" : "completed"
  const metadata = session.metadata?.dynamicWorkflow
  const agentID = isRecord(metadata) && typeof metadata.agentID === "number" &&
    Number.isSafeInteger(metadata.agentID) && metadata.agentID >= 0
    ? metadata.agentID
    : undefined
  return {
    id: agentID === undefined ? session.id : String(agentID),
    label: session.agent ?? roleFromTitle(session.title) ?? (sessionLabel(session.title) || `Agent ${index + 1}`),
    role: session.agent ?? roleFromTitle(session.title) ?? "general",
    status,
    state: status,
    tokenCount: metrics?.tokenCount,
    toolCount: metrics?.toolCount,
    model: session.model?.id,
    sessionId: session.id,
  }
}

function dynamicWorkflowRunID(session: AppState["sessions"][number]) {
  const metadata = session.metadata?.dynamicWorkflow
  if (!isRecord(metadata)) return
  return typeof metadata.workflowID === "string" ? metadata.workflowID : undefined
}

function staticWorkflowExecutionID(session: AppState["sessions"][number]) {
  return staticWorkflowMetadata(session)?.executionID
}

function staticWorkflowMetadata(session: AppState["sessions"][number]) {
  const metadata = session.metadata?.staticWorkflow
  if (!isRecord(metadata) || typeof metadata.executionID !== "string") return
  return {
    executionID: metadata.executionID,
    role: typeof metadata.role === "string" ? metadata.role : undefined,
    status: typeof metadata.status === "string" ? metadata.status : undefined,
  }
}

function sessionMetrics(sessionID: string, messages: AppState["messages"]) {
  const list = messages[sessionID]
  if (!list) return undefined
  const assistants = list.filter(
    (message): message is MessageBundle & { info: Extract<Message, { role: "assistant" }> } =>
      message.info.role === "assistant",
  )
  return {
    tokenCount: workflowContextTokens(list),
    model: assistants.at(-1)?.info.modelID,
    toolCount: list
      .flatMap((message) => message.parts)
      .filter((part): part is Extract<Part, { type: "tool" }> => part.type === "tool" && part.tool !== "todowrite")
      .length,
  }
}

function sessionLabel(title: string) {
  return title.replace(/\s*\(@[\w-]+ subagent\)\s*$/, "").trim()
}

function roleFromTitle(title: string) {
  return title.match(/@([\w-]+) subagent/)?.[1]
}

function isSessionRunning(status: AppState["status"][string] | undefined) {
  return status?.type === "busy" || status?.type === "retry"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stopWorkflow(workflow: WorkflowItem | undefined, actions: ReturnType<typeof useAppActions>) {
  if (!workflow) return Promise.resolve()
  if (workflow.kind === "static")
    return actions.coordinatorControl({ action: "cancel_execution", executionID: workflow.id })
  return actions.dynamicWorkflowControl({ action: "kill", runId: workflow.id })
}

function dynamicControlAgentID(workflow: WorkflowItem, sessionId: string | undefined, fallback: number) {
  const id = (sessionId ? workflow.agents.find((agent) => agent.sessionId === sessionId)?.id : undefined) ??
    String(fallback)
  if (id === undefined || !/^\d+$/.test(id)) return
  const value = Number(id)
  return Number.isSafeInteger(value) ? value : undefined
}

function dynamicStatus(status: DynamicWorkflowRun["status"]): WorkflowStatus {
  if (status === "completed") return "completed"
  if (status === "failed") return "failed"
  if (status === "killed") return "stopped"
  return "running"
}

function numberValue(value: number | string) {
  if (typeof value === "number") return value
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}
