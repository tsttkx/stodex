import { Box, Text, useInput, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { CoordinatorRunSnapshot, CoordinatorState, Message, Part } from "@opencode-ai/sdk/v2"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { Transcript } from "../transcript"
import type { AppState, DynamicWorkflowAgent, DynamicWorkflowRun, MessageBundle } from "../state"
import { useAppActions, useAppState } from "../state"
import { filterActiveRuns } from "./selectors"
import { staticWorkflowStatus, WORKFLOW_STATUS_COLOR, WORKFLOW_STATUS_GLYPH } from "./status"
import type { WorkflowStatus } from "./status"
import { FullscreenLayout } from "../../src-claude/components/FullscreenLayout"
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
  dynamic?: DynamicWorkflowRun
}

type WorkflowAgent = {
  id: string
  label: string
  role: string
  status: WorkflowStatus
  state: string
  phase?: string
  model?: string
  tokenCount?: number
  toolCount?: number
  sessionId?: string
}

type AgentDetail = {
  workflowName: string
  workflowKind: WorkflowItem["kind"]
  agent: WorkflowAgent
}

export type WorkflowPanelPage = "list" | "detail" | "agent"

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
  page,
  setPage,
  selectedWorkflow,
  setSelectedWorkflow,
  selectedAgent,
  setSelectedAgent,
  onDone,
  onBackToBackgroundTasks,
}: {
  page: WorkflowPanelPage
  setPage: (page: WorkflowPanelPage) => void
  selectedWorkflow: number
  setSelectedWorkflow: React.Dispatch<React.SetStateAction<number>>
  selectedAgent: number
  setSelectedAgent: React.Dispatch<React.SetStateAction<number>>
  onDone: LocalJSXCommandOnDone
  onBackToBackgroundTasks?: () => void
}) {
  const actions = useAppActions()
  const terminal = useTerminalSize()
  const coordinator = useAppState((state) => state.coordinator)
  const dynamic = useAppState((state) => state.dynamicWorkflow)
  const permissions = useAppState((state) => state.permissions)
  const sessions = useAppState((state) => state.sessions)
  const messages = useAppState((state) => state.messages)
  const sessionStatus = useAppState((state) => state.status)
  const agentScrollRef = useRef<ScrollBoxHandle>(null)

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
        filterActiveRuns(dynamic?.runs ?? []),
        permissionRunIDs,
        permissionSessionIDs,
        sessions,
        messages,
        sessionStatus,
      ),
    [coordinator, dynamic?.runs, messages, permissionRunIDs, permissionSessionIDs, sessionStatus, sessions],
  )
  const [usage, setUsage] = useState<Record<string, { tokenCount: number; toolCount: number }>>({})
  const sessionTimes = useMemo(() => new Map(sessions.map((session) => [session.id, session.time.updated])), [sessions])
  const usageKey = JSON.stringify(items.flatMap((workflow) => workflow.agents.flatMap((agent) =>
    agent.sessionId ? [[
      agent.sessionId,
      sessionTimes.get(agent.sessionId),
      agent.status,
      agent.tokenCount,
      agent.toolCount,
    ]] : [],
  )))
  useEffect(() => {
    let cancelled = false
    const targets = [...new Set((JSON.parse(usageKey) as [string, ...unknown[]][]).map(([id]) => id))]
    const timer = setTimeout(() => {
      void (async () => {
        for (let offset = 0; offset < targets.length && !cancelled; offset += 100) {
          const result = await actions.getSessionUsage(targets.slice(offset, offset + 100)).catch(() => undefined)
          if (result && !cancelled) setUsage((previous) => ({ ...previous, ...result }))
        }
      })()
    }, 200)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [actions, usageKey])
  const workflows = useMemo(() => items.map((workflow) => {
    const agents = workflow.agents.map((agent) => {
      const persisted = agent.sessionId ? usage[agent.sessionId] : undefined
      if (!persisted) return agent
      // Live events may only have populated the latest turn. Never replace a
      // durable cumulative counter with that partial in-memory history.
      return {
        ...agent,
        tokenCount: Math.max(persisted.tokenCount, agent.tokenCount ?? 0),
        toolCount: Math.max(persisted.toolCount, agent.toolCount ?? 0),
      }
    })
    return { ...workflow, agents, tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0) }
  }), [items, usage])
  const workflowIndex = clampSelected(selectedWorkflow, workflows.length)
  const focused = workflows[workflowIndex]
  const agents = focused?.agents ?? []
  const agentIndex = clampSelected(selectedAgent, agents.length)
  const agent = agents[agentIndex]
  const agentDetail =
    page === "agent" && focused && agent ? { workflowName: focused.name, workflowKind: focused.kind, agent } : undefined
  const agentPage: boolean = page === "agent"

  const ccbRuns = useMemo(() => workflows.map(toCCBRun), [workflows])
  const workflowAdapter = useMemo<WorkflowPanelAdapter>(
    () => ({
      runs: ccbRuns,
      activeRunId: focused?.id,
      activeAgentSessionId: agent?.sessionId,
      load: async () => {
        await Promise.all([actions.refreshCoordinator(), actions.refreshDynamicWorkflow()])
      },
      kill: async (runId) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow) return
        await stopWorkflow(workflow, actions)
      },
      killAgent: async (runId, agentId) => {
        const workflow = workflows.find((item) => item.id === runId)
        if (!workflow || workflow.kind !== "dynamic") return false
        await actions.dynamicWorkflowControl({ action: "kill_agent", runId, agentId })
        return true
      },
      resume: async (run) => {
        const workflow = workflows.find((item) => item.id === run.runId)
        if (!workflow) return
        if (workflow.kind === "static") {
          await actions.coordinatorControl({
            action: "resume",
            executionID: workflow.id,
            reason: "Resume from Workflow panel",
            allowUnchanged: true,
          })
          return
        }
        onDone(`Dynamic Workflow "${workflow.name}" can be resumed from the main session.`)
      },
      onWorkflowOpen: (run) => {
        const workflowIndex = workflows.findIndex((item) => item.id === run.runId)
        if (workflowIndex < 0) return
        setSelectedWorkflow(workflowIndex)
        setSelectedAgent(0)
      },
      onAgentOpen: (run, selected) => {
        if (!selected.sessionId) return
        const workflowIndex = workflows.findIndex((item) => item.id === run.runId)
        const selectedIndex = workflows[workflowIndex]?.agents.findIndex(
          (candidate) => candidate.sessionId === selected.sessionId,
        )
        if (workflowIndex < 0 || selectedIndex === undefined || selectedIndex < 0) return
        setSelectedWorkflow(workflowIndex)
        setSelectedAgent(selectedIndex)
        setPage("agent")
      },
    }),
    [actions, agent?.sessionId, ccbRuns, focused?.id, onDone, setPage, setSelectedAgent, setSelectedWorkflow, workflows],
  )

  useEffect(() => {
    if (page !== "agent" || !agent?.sessionId) return
    void actions.loadSession(agent.sessionId).catch(() => undefined)
  }, [actions, agent?.sessionId, page])

  useInput((input, key, event) => {
    if (page === "detail" && key.escape) {
      event.stopImmediatePropagation()
      if (onBackToBackgroundTasks) onBackToBackgroundTasks()
      else setPage("list")
      return
    }
    if (!agentPage) return
    if (key.leftArrow || key.escape) {
      event.stopImmediatePropagation()
      setPage("detail")
      return
    }
    const amount = key.pageUp
      ? -10
      : key.pageDown
        ? 10
        : key.upArrow || key.wheelUp
          ? -3
          : key.downArrow || key.wheelDown
            ? 3
            : undefined
    if (amount === undefined) return
    event.stopImmediatePropagation()
    agentScrollRef.current?.scrollBy(amount)
  })

  if (agentPage && agentDetail) {
    return <WorkflowAgentDetail key={agentDetail.agent.sessionId} detail={agentDetail} scrollRef={agentScrollRef} />
  }

  return (
    <>
      {page === "detail" ? <Text bold>Workflow detail</Text> : null}
      <WorkflowsPanel onDone={onDone} adapter={workflowAdapter} availableRows={page === "detail" ? terminal.rows - 3 : undefined} />
    </>
  )
}

function WorkflowAgentDetail({
  detail,
  scrollRef,
}: {
  detail: AgentDetail
  scrollRef: React.RefObject<ScrollBoxHandle | null>
}) {
  const [transcript, setTranscript] = useState(false)
  const [showAll, setShowAll] = useState(false)
  useInput((input, key, event) => {
    if (key.ctrl && input === "o") {
      event.stopImmediatePropagation()
      setTranscript((value) => !value)
    }
    if (transcript && key.ctrl && input === "e") {
      event.stopImmediatePropagation()
      setShowAll((value) => !value)
    }
  })
  return (
    <FullscreenLayout
      forceFullscreen
      scrollRef={scrollRef}
      scrollable={
        <Box flexDirection="column" width="100%">
          <Box justifyContent="space-between">
            <Text bold>{detail.workflowName}</Text>
            <Text color={statusColor(detail.agent.status)}>
              {statusGlyph(detail.agent.status)} {detail.agent.state}
            </Text>
          </Box>
          <Text color="subtle">
            {detail.workflowKind === "static" ? "Static Workflow" : "Dynamic Workflow"} · {detail.agent.role} · {detail.agent.label}
          </Text>
          <Transcript
            screen={transcript ? "transcript" : "prompt"}
            showAllInTranscript={showAll}
            sessionID={detail.agent.sessionId}
            scrollRef={scrollRef}
            hideLogo
          />
        </Box>
      }
      bottom={
        <Box marginTop={1} paddingX={1}>
          <Text color="subtle">
            ↑/↓ or wheel scroll · Ctrl+O {transcript ? "collapse" : "transcript"}{transcript ? " · Ctrl+E show all" : ""} · ← back
          </Text>
        </Box>
      }
    />
  )
}

function workflowItems(
  coordinator: CoordinatorState | undefined,
  dynamic: DynamicWorkflowRun[],
  permissionRunIDs: Set<string>,
  permissionSessionIDs: Set<string>,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowItem[] {
  // CCB 的面板消费有序 run 列表。旧服务端只有单 execution 字段时保留兼容回退。
  const staticRuns: CoordinatorRunSnapshot[] = coordinator?.executions?.length
    ? coordinator.executions
    : coordinator?.execution
      ? [{ execution: coordinator.execution, tasks: coordinator.tasks, jobs: coordinator.jobs }]
      : []
  const staticItems = staticRuns.flatMap((run): WorkflowItem[] => {
    const actualAgents = staticWorkflowAgents(run, sessions, messages, sessionStatus)
    const status = staticWorkflowStatus(
      run.execution.status,
      run.execution.graphRevision,
      actualAgents.some((agent) => agent.status === "running"),
      actualAgents.some((agent) => agent.sessionId !== undefined && permissionSessionIDs.has(agent.sessionId)),
    )
    if (!["running", "paused", "permission"].includes(status)) return []
    const agents = actualAgents.map((agent) =>
      status === "paused" && agent.status === "running"
        ? { ...agent, status: "paused" as const, state: "paused" }
        : agent,
    )
    return [
      {
        id: run.execution.id,
        kind: "static",
        name: run.execution.label ?? "delivery-pipeline",
        status,
        agentDone: agents.filter((agent) => agent.status === "completed").length,
        agentTotal: agents.length,
        tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0),
        startedAt: numberValue(run.execution.createdAt),
        updatedAt: run.jobs.reduce(
          (latest, job) => Math.max(latest, numberValue(job.finishedAt ?? job.startedAt ?? 0)),
          numberValue(run.execution.createdAt),
        ),
        agents,
        declaredPhases: [...new Set(agents.flatMap((agent) => (agent.phase ? [agent.phase] : [])))],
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
        status: permissionRunIDs.has(run.runId) ? "permission" : dynamicStatus(run.status),
        agentDone: agents.filter((agent) => agent.status === "completed").length,
        agentTotal: Math.max(run.agentCount, agents.length),
        tokens: agents.reduce((total, agent) => total + (agent.tokenCount ?? 0), 0),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        agents,
        declaredPhases: run.declaredPhases,
        dynamic: run,
      }
    }),
  ]
}

function toCCBRun(workflow: WorkflowItem): RunProgress {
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
    workflowName: workflow.name,
    status,
    phases: workflow.dynamic?.phases ?? [],
    declaredPhases:
      workflow.declaredPhases ?? [...new Set(workflow.agents.flatMap((agent) => (agent.phase ? [agent.phase] : [])))],
    currentPhase: workflow.agents.find((agent) => agent.status === "running")?.phase ?? null,
    agents: workflow.agents.map((agent, index) => ({
      id: Number.isFinite(Number(agent.id)) ? Number(agent.id) : index,
      label: agent.label,
      phase: agent.phase,
      status:
        agent.status === "running"
          ? "running"
          : agent.status === "paused" || agent.status === "permission"
            ? "paused"
            : "done",
      resultKind: agent.status === "completed" ? "ok" : agent.status === "running" ? undefined : "dead",
      tokenCount: agent.tokenCount,
      toolCount: agent.toolCount,
      model: agent.model,
      sessionId: agent.sessionId,
    })),
    agentCount: workflow.agentTotal,
    startedAt: workflow.startedAt,
    updatedAt: workflow.updatedAt,
    description: workflow.kind === "static" ? "Static Workflow" : "Dynamic Workflow",
  }
}

function staticWorkflowAgents(
  coordinator: CoordinatorRunSnapshot,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent[] {
  const jobAgents = coordinator.jobs.map((job) => {
    const task = coordinator.tasks.find((candidate) => candidate.id === job.taskID)
    const metrics = sessionMetrics(job.id, messages)
    const status =
      isSessionRunning(sessionStatus[job.id]) || ["claimed", "running"].includes(job.status)
        ? "running"
        : agentStatus(job.status)
    const attempt =
      coordinator.jobs
        .filter((candidate) => candidate.taskID === job.taskID)
        .findIndex((candidate) => candidate.id === job.id) + 1
    return {
      id: job.id,
      label: `${job.taskID} · ${job.role} #${attempt}`,
      role: job.role,
      status,
      state: job.status,
      phase: typeof task?.phase === "number" ? `Phase ${task.phase}` : undefined,
      tokenCount: metrics?.tokenCount,
      toolCount: metrics?.toolCount,
      sessionId: job.id,
    }
  })
  const jobSessionIDs = new Set(coordinator.jobs.map((job) => job.id))
  return [
    ...sessions
      .filter(
        (session) => staticWorkflowExecutionID(session) === coordinator.execution.id && !jobSessionIDs.has(session.id),
      )
      .toSorted((left, right) => left.time.created - right.time.created)
      .map((session) => staticSessionAgent(session, messages, sessionStatus)),
    ...jobAgents,
  ]
}

function staticSessionAgent(
  session: AppState["sessions"][number],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent {
  const metrics = sessionMetrics(session.id, messages)
  const metadata = staticWorkflowMetadata(session)
  const status = isSessionRunning(sessionStatus[session.id])
    ? "running"
    : metadata?.status
      ? agentStatus(metadata.status)
      : "completed"
  return {
    id: session.id,
    label: sessionLabel(session.title) || metadata?.role || "Static Workflow Agent",
    role: metadata?.role ?? session.agent ?? roleFromTitle(session.title) ?? "worker",
    status,
    state: metadata?.status ?? status,
    tokenCount: metrics?.tokenCount,
    toolCount: metrics?.toolCount,
    model: session.model?.id,
    sessionId: session.id,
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
    const matched = exact ?? available.find((session) => !used.has(session.id) && sessionLabel(session.title) === label)
    const session = matched
    if (session) used.add(session.id)
    return dynamicAgent(agent, session, messages, sessionStatus)
  })
  return [
    ...progress,
    ...available
      .filter((session) => !used.has(session.id))
      .map((session, index) => dynamicSessionAgent(session, run.agents.length + index, messages, sessionStatus)),
  ]
}

function dynamicAgent(
  agent: DynamicWorkflowAgent,
  session: AppState["sessions"][number] | undefined,
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent {
  const sessionID = session?.id ?? agent.sessionId
  const metrics = sessionID ? sessionMetrics(sessionID, messages) : undefined
  const status =
    agent.status === "running" || (session && isSessionRunning(sessionStatus[session.id]))
      ? "running"
      : agent.resultKind === "ok"
        ? "completed"
        : "failed"
  return {
    id: String(agent.id),
    label: agent.label ?? `Agent ${agent.id + 1}`,
    role: agent.agentType ?? session?.agent ?? roleFromTitle(session?.title ?? "") ?? "general",
    status,
    state: status,
    phase: agent.phase,
    tokenCount: metrics || agent.tokenCount !== undefined ? Math.max(metrics?.tokenCount ?? 0, agent.tokenCount ?? 0) : undefined,
    toolCount: metrics || agent.toolCount !== undefined ? Math.max(metrics?.toolCount ?? 0, agent.toolCount ?? 0) : undefined,
    model: agent.model ?? session?.model?.id,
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
  return {
    id: session.id,
    label: sessionLabel(session.title) || `Agent ${index + 1}`,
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
    tokenCount: assistants.reduce((total, message) => total + message.info.tokens.input +
      message.info.tokens.output + message.info.tokens.reasoning +
      message.info.tokens.cache.read + message.info.tokens.cache.write, 0),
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

function dynamicStatus(status: DynamicWorkflowRun["status"]): WorkflowStatus {
  if (status === "completed") return "completed"
  if (status === "failed") return "failed"
  if (status === "killed") return "stopped"
  return "running"
}

function agentStatus(status: string): WorkflowStatus {
  if (["completed", "done"].includes(status)) return "completed"
  if (["failed", "blocked", "error", "orphaned"].includes(status)) return "failed"
  if (["cancelled", "superseded"].includes(status)) return "stopped"
  if (["paused", "pending", "pending_review", "waiting"].includes(status)) return "paused"
  return "running"
}

function statusGlyph(status: WorkflowStatus) {
  return WORKFLOW_STATUS_GLYPH[status]
}

function statusColor(status: WorkflowStatus) {
  return WORKFLOW_STATUS_COLOR[status]
}

function numberValue(value: number | string) {
  if (typeof value === "number") return value
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}
