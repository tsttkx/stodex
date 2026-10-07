// Ported from the Stodex CCB Workflow panel adapter. UI transport changes only;
// Static/Dynamic status, role, phase and attempt semantics remain shared with the CLI.
import type {
  CoordinatorRunSnapshot,
  CoordinatorState,
  DynamicWorkflowAgentProgress,
  DynamicWorkflowRunProgress,
  Message,
  Part,
  Session,
  SessionStatus,
} from "@stodex-ai/sdk/v2"

export type MessageBundle = { info: Message; parts: Part[] }
type AppState = {
  sessions: Session[]
  messages: Record<string, MessageBundle[]>
  status: Record<string, SessionStatus>
}
type DynamicWorkflowAgent = Omit<DynamicWorkflowAgentProgress, "id" | "tokenCount" | "toolCount"> & {
  id: number
  tokenCount?: number
  toolCount?: number
}
type DynamicWorkflowRun = Omit<DynamicWorkflowRunProgress, "agents" | "agentCount" | "startedAt" | "updatedAt"> & {
  agents: DynamicWorkflowAgent[]
  agentCount: number
  startedAt: number
  updatedAt: number
}

// The legacy HTTP schema permits non-finite numbers as strings; normalize at the boundary.
export function workflowRuns(runs: DynamicWorkflowRunProgress[]): DynamicWorkflowRun[] {
  const finite = (value: number | string | undefined) =>
    value === undefined || !Number.isFinite(Number(value)) ? undefined : Number(value)
  return runs.map((run) => ({
    ...run,
    agentCount: finite(run.agentCount) ?? 0,
    startedAt: finite(run.startedAt) ?? 0,
    updatedAt: finite(run.updatedAt) ?? 0,
    agents: run.agents.flatMap((agent) => {
      const id = finite(agent.id)
      if (id === undefined || !Number.isSafeInteger(id) || id < 0) return []
      return [{ ...agent, id, tokenCount: finite(agent.tokenCount), toolCount: finite(agent.toolCount) }]
    }),
  }))
}
export type WorkflowStatus = "running" | "completed" | "paused" | "failed" | "stopped" | "permission"
export type WorkflowItem = {
  id: string
  kind: "static" | "dynamic"
  name: string
  status: WorkflowStatus
  agentDone: number
  agentTotal: number
  tokens?: number
  startedAt: number
  updatedAt: number
  agents: WorkflowAgent[]
  declaredPhases?: string[]
  phaseNames?: Record<string, string>
  dynamic?: DynamicWorkflowRun
  description?: string
  waiting?: string
}

export type WorkflowAgent = {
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

export function workflowItems(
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
    const agents = staticWorkflowAgents(run, sessions, messages, sessionStatus).map((agent) =>
      ["active", "pausing", "paused"].includes(run.execution.status) &&
      agent.status === "running" &&
      agent.sessionId &&
      permissionSessionIDs.has(agent.sessionId)
        ? { ...agent, status: "permission" as const }
        : agent,
    )
    const status = staticWorkflowStatus(
      run.execution.status,
      run.execution.graphRevision,
      agents.some(
        (agent) =>
          !agent.taskID && ["coordinator", "intake", "architect"].includes(agent.role) && agent.status === "running",
      ),
      agents.some((agent) => agent.sessionId !== undefined && permissionSessionIDs.has(agent.sessionId)),
      staticWorkflowPlanningStatus(run.execution.id, sessions),
    )
    return [
      {
        id: run.execution.id,
        kind: "static",
        name: run.execution.label ?? "delivery-pipeline",
        description: run.execution.description,
        waiting:
          !agents.some((agent) => agent.status === "running") && ["running", "paused", "permission"].includes(status)
            ? [...new Set(run.tasks.flatMap((task) => (task.waitReason ? [task.waitReason] : [])))].join(" · ") ||
              undefined
            : undefined,
        status,
        agentDone: agents.filter((agent) => agent.status === "completed").length,
        agentTotal: agents.length,
        tokens: workflowTokens(agents),
        startedAt: numberValue(run.execution.createdAt),
        updatedAt:
          run.execution.finishedAt ??
          Math.max(
            numberValue(run.execution.createdAt),
            ...run.jobs.map((job) => numberValue(job.finishedAt ?? job.startedAt ?? 0)),
            ...sessions
              .filter((session) => staticWorkflowExecutionID(session) === run.execution.id)
              .map((session) => session.time.updated),
          ),
        agents,
        declaredPhases: [
          ...new Set([
            ...run.tasks.flatMap((task) => (typeof task.phase === "number" ? [String(task.phase)] : [])),
            ...agents.flatMap((agent) => (agent.phase ? [agent.phase] : [])),
          ]),
        ],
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
      ).map((agent) =>
        run.status === "running" &&
        agent.status === "running" &&
        agent.sessionId &&
        permissionSessionIDs.has(agent.sessionId)
          ? { ...agent, status: "permission" as const }
          : agent,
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
        tokens: workflowTokens(agents, Math.max(run.agentCount, agents.length)),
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

export function workflowTokens(agents: WorkflowAgent[], total = agents.length) {
  if (agents.length < total || agents.some((agent) => agent.tokenCount === undefined)) return undefined
  return agents.reduce((sum, agent) => sum + agent.tokenCount!, 0)
}

function staticWorkflowAgents(
  coordinator: CoordinatorRunSnapshot,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
  sessionStatus: AppState["status"],
): WorkflowAgent[] {
  const jobs = coordinator.jobs.toSorted(
    (left, right) =>
      numberValue(left.createdAt ?? 0) - numberValue(right.createdAt ?? 0) || left.id.localeCompare(right.id),
  )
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
      label:
        task?.title ??
        (phase
          ? (coordinator.tasks.find((candidate) => String(candidate.phase) === phase)?.phaseName ?? `Phase ${phase}`)
          : job.role),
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
  const finishedAt =
    coordinator.execution.finishedAt ??
    Math.max(
      numberValue(coordinator.execution.createdAt),
      ...agents.map(
        (agent) => agent.finishedAt ?? sessions.find((session) => session.id === agent.sessionId)?.time.updated ?? 0,
      ),
    )
  return agents.map((agent) =>
    ["running", "paused", "permission"].includes(agent.status)
      ? { ...agent, status: "stopped" as const, state: "cancelled", finishedAt }
      : agent.status === "stopped" && agent.finishedAt === undefined
        ? { ...agent, finishedAt }
        : agent,
  )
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
  const agentID =
    isRecord(metadata) &&
    typeof metadata.agentID === "number" &&
    Number.isSafeInteger(metadata.agentID) &&
    metadata.agentID >= 0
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

export function staticWorkflowStatus(
  status: string,
  graphRevision: number | string,
  hasRunningPlanningAgent: boolean,
  waitingPermission = false,
  planningStatus?: string,
): WorkflowStatus {
  // A failed planning result is durable even though the execution's confirmation gate stays paused.
  if (status === "paused" && Number(graphRevision) === 0 && planningStatus === "failed") return "failed"
  if (waitingPermission && ["active", "pausing", "paused"].includes(status)) return "permission"
  // Publishing a graph does not finish planning or its confirmation gate.
  if (status === "paused") return hasRunningPlanningAgent ? "running" : "paused"
  if (["active", "pausing", "cancelling"].includes(status)) return "running"
  if (["completed", "succeeded"].includes(status)) return "completed"
  if (["failed", "blocked"].includes(status)) return "failed"
  return "stopped"
}

export function staticWorkflowPlanningStatus(executionID: string, sessions: AppState["sessions"]) {
  const latest = sessions
    .filter((session) => {
      const metadata = session.metadata?.staticWorkflow
      return (
        metadata &&
        typeof metadata === "object" &&
        "executionID" in metadata &&
        metadata.executionID === executionID &&
        "role" in metadata &&
        metadata.role === "coordinator"
      )
    })
    .reduce<AppState["sessions"][number] | undefined>(
      (latest, session) => (!latest || session.time.created > latest.time.created ? session : latest),
      undefined,
    )
  const metadata = latest?.metadata?.staticWorkflow
  return metadata && typeof metadata === "object" && "status" in metadata && typeof metadata.status === "string"
    ? metadata.status
    : undefined
}

export function staticWorkflowAgentStatus(status: string | undefined, sessionRunning = false): WorkflowStatus {
  // A durable terminal result wins over delayed session busy/retry events.
  if (!status) return sessionRunning ? "running" : "completed"
  if (["completed", "done"].includes(status)) return "completed"
  if (["failed", "blocked", "error", "orphaned"].includes(status)) return "failed"
  if (["cancelled", "superseded"].includes(status)) return "stopped"
  if (["paused", "pending", "pending_review", "waiting"].includes(status)) return "paused"
  return "running"
}

export function workflowContextTokens(messages: MessageBundle[]) {
  const latest = messages.findLast((message) => message.info.role === "assistant" && hasUsage(message.info))?.info
  if (latest?.role !== "assistant") return undefined
  return (
    latest.tokens.input +
    latest.tokens.output +
    latest.tokens.reasoning +
    latest.tokens.cache.read +
    latest.tokens.cache.write
  )
}

function hasUsage(message: Extract<MessageBundle["info"], { role: "assistant" }>) {
  const known = "usageKnown" in message ? message.usageKnown : undefined
  if (known === true) return true
  if (known === false) return false
  return (
    message.tokens.input +
      message.tokens.output +
      message.tokens.reasoning +
      message.tokens.cache.read +
      message.tokens.cache.write >
    0
  )
}

export function sessionWorkflowRuns(
  runs: DynamicWorkflowRun[],
  sessionID: string | undefined,
  sessions: AppState["sessions"],
  messages: AppState["messages"],
) {
  if (!sessionID) return []
  // Older snapshots predate hostSessionID. Recover ownership only from real
  // child metadata or the host's Workflow tool result, never from the directory.
  const known = new Set(
    sessions.flatMap((session) => {
      const metadata = session.metadata?.dynamicWorkflow
      if (!metadata || typeof metadata !== "object") return []
      if (!("workflowID" in metadata) || typeof metadata.workflowID !== "string") return []
      if (("hostSessionID" in metadata ? metadata.hostSessionID : session.parentID) !== sessionID) return []
      return [metadata.workflowID]
    }),
  )
  for (const message of messages[sessionID] ?? []) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.tool.toLowerCase() !== "workflow" || !("metadata" in part.state)) continue
      const id = part.state.metadata?.runId
      if (typeof id === "string") known.add(id)
    }
  }
  return runs.filter((run) =>
    run.hostSessionID
      ? run.hostSessionID === sessionID
      : known.has(run.runId) ||
        run.agents.some((agent) =>
          sessions.some((session) => session.id === agent.sessionId && session.parentID === sessionID),
        ),
  )
}
