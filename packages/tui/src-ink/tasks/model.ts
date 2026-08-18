import type { Session } from "@opencode-ai/sdk/v2"
import type { AppState, MessageBundle } from "../state"
import { staticWorkflowStatus } from "../workflow/status"
import type { LocalAgentTask, LocalDreamTask, LocalWorkflowTask, TaskStatus, TaskViewModel } from "./types"

export const PANEL_GRACE_MS = 30_000

export function buildTaskViewModel(
  state: AppState,
  now: number,
  stoppedAgentIDs: ReadonlySet<string> = new Set(),
  dismissedAgentIDs: ReadonlySet<string> = new Set(),
  retainedAgentID?: string,
): TaskViewModel {
  const rootID = rootSessionID(state)
  const sessionByID = new Map(state.sessions.map((session) => [session.id, session]))
  const workflowSessionIDs = new Set([
    ...(state.coordinator?.jobs.map((job) => job.id) ?? []),
    ...(state.dynamicWorkflow?.runs.flatMap((run) =>
      run.agents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : [])),
    ) ?? []),
  ])
  const agents = rootID
    ? Object.values(state.messages)
        .flatMap((messages) =>
          messages.flatMap((message) =>
            localAgent(
              message,
              state,
              rootID,
              sessionByID,
              workflowSessionIDs,
              now,
              stoppedAgentIDs,
              dismissedAgentIDs,
              retainedAgentID,
            ),
          ),
        )
        .filter(uniqueTask())
        .toSorted((left, right) => left.startTime - right.startTime)
    : []
  const workflows = workflowTasks(state)
  const dreams = dreamTasks(state, now, retainedAgentID)
  return {
    agents,
    workflows,
    dreams,
    dialogTasks: [...agents.filter((task) => task.isBackgrounded), ...workflows, ...dreams],
  }
}

function dreamTasks(state: AppState, now: number, retainedTaskID?: string): LocalDreamTask[] {
  return (state.dreamSessions ?? [])
    .flatMap((session): LocalDreamTask[] => {
      const metadata = recordValue(session.metadata?.memoryDream)
      if (!metadata) return []
      const status = dreamStatus(stringValue(metadata.status), state.status[session.id])
      if (!status) return []
      const endTime = status === "running" ? undefined : numberValue(metadata.endTime) || session.time.updated
      if (session.id !== retainedTaskID && endTime && now - endTime > PANEL_GRACE_MS) return []
      const messages = state.messages[session.id] ?? []
      const turns = messages
        .flatMap((message) => {
          if (message.info.role !== "assistant") return []
          const text = message.parts
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("")
            .trim()
          const toolUseCount = message.parts.filter((part) => part.type === "tool").length
          if (!text && toolUseCount === 0) return []
          return [{ text, toolUseCount }]
        })
        .slice(-30)
      const filesTouched = Array.from(
        new Set(
          messages.flatMap((message) =>
            message.parts.flatMap((part) => {
              if (part.type !== "tool" || !["edit", "write"].includes(normalizeTool(part.tool))) return []
              const filePath = stringValue(part.state.input.filePath) ?? stringValue(part.state.input.file_path)
              return filePath ? [filePath] : []
            }),
          ),
        ),
      )
      return [
        {
          type: "dream",
          id: session.id,
          description: "dreaming",
          status,
          phase: filesTouched.length > 0 ? "updating" : "starting",
          sessionsReviewing: numberValue(metadata.sessionsReviewing),
          filesTouched,
          turns,
          startTime: numberValue(metadata.startTime) || session.time.created,
          endTime,
          ...(stringValue(metadata.error) ? { error: stringValue(metadata.error) } : {}),
        },
      ]
    })
    .toSorted((left, right) => left.startTime - right.startTime)
}

function localAgent(
  message: MessageBundle,
  state: AppState,
  rootID: string,
  sessionByID: Map<string, Session>,
  workflowSessionIDs: Set<string>,
  now: number,
  stoppedAgentIDs: ReadonlySet<string>,
  dismissedAgentIDs: ReadonlySet<string>,
  retainedAgentID?: string,
) {
  if (!isRelated(message.info.sessionID, rootID, sessionByID)) return []
  return message.parts.flatMap((part): LocalAgentTask[] => {
    if (part.type !== "tool" || normalizeTool(part.tool) !== "task" || part.state.status === "pending") return []
    const metadata = "metadata" in part.state ? part.state.metadata : undefined
    if (!isRecord(metadata)) return []
    const isBackgrounded = metadata.background === true
    if (typeof metadata.coordinator_execution === "string") return []
    const id = stringValue(metadata.sessionId) ?? stringValue(metadata.jobId)
    if (!id || dismissedAgentIDs.has(id) || workflowSessionIDs.has(id)) return []
    const session = sessionByID.get(id)
    if (session && (workflowID(session, "dynamicWorkflow") || workflowID(session, "staticWorkflow"))) return []
    const messages = state.messages[id] ?? []
    const running = part.state.status === "running" || isSessionRunning(state.status[id])
    if (!isBackgrounded && !running) return []
    const error = messageError(messages)
    const status: TaskStatus = stoppedAgentIDs.has(id) ? "killed" : error ? "failed" : running ? "running" : "completed"
    const endTime = status === "running" ? undefined : (session?.time.updated ?? part.state.time.start)
    if (id !== retainedAgentID && endTime && now - endTime > PANEL_GRACE_MS) return []
    return [
      {
        type: "local_agent",
        id,
        isBackgrounded,
        name: stringValue(part.state.input.subagent_type) ?? session?.agent ?? roleFromTitle(session?.title ?? ""),
        description:
          ("title" in part.state ? stringValue(part.state.title) : undefined) ??
          stringValue(part.state.input.description) ??
          session?.title ??
          "Agent",
        status,
        startTime: part.state.time.start ?? session?.time.created ?? now,
        endTime,
        tokenCount: tokenCount(messages),
        queuedCount: 0,
        ...(error ? { error } : {}),
      },
    ]
  })
}

function workflowTasks(state: AppState): LocalWorkflowTask[] {
  const staticRuns = state.coordinator?.executions?.length
    ? state.coordinator.executions
    : state.coordinator?.execution
      ? [{ execution: state.coordinator.execution, tasks: state.coordinator.tasks, jobs: state.coordinator.jobs }]
      : []
  const statics = staticRuns.flatMap((run): LocalWorkflowTask[] => {
    const jobIDs = new Set(run.jobs.map((job) => job.id))
    const sessions = state.sessions.filter(
      (session) => staticWorkflowExecutionID(session) === run.execution.id && !jobIDs.has(session.id),
    )
    const status = staticWorkflowStatus(
      run.execution.status,
      run.execution.graphRevision,
      run.jobs.some(
        (job) => ["claimed", "running"].includes(job.status) || isSessionRunning(state.status[job.id]),
      ) ||
        sessions.some(
          (session) =>
            isSessionRunning(state.status[session.id]) ||
            (isRecord(session.metadata?.staticWorkflow) && session.metadata.staticWorkflow.status === "running"),
        ),
    )
    if (status !== "running" && status !== "paused") return []
    const completed =
      run.jobs.filter((job) => ["completed", "done"].includes(job.status)).length +
      sessions.filter((session) => !isSessionRunning(state.status[session.id])).length
    const agentCount = run.jobs.length + sessions.length
    return [
      {
        type: "local_workflow",
        id: run.execution.id,
        workflowName: run.execution.label ?? "delivery-pipeline",
        workflowKind: "static",
        description: "Static workflow · user-defined",
        summary: `${completed}/${agentCount} agents`,
        status,
        startTime: numberValue(run.execution.createdAt),
        agentCount,
      },
    ]
  })
  const dynamics = (state.dynamicWorkflow?.runs ?? []).flatMap((run): LocalWorkflowTask[] => {
    if (run.status !== "running") return []
    const permission = state.permissions.some(
      (request) =>
        isRecord(request.metadata) &&
        request.metadata.dynamicWorkflow === true &&
        request.metadata.workflowID === run.runId,
    )
    const completed = run.agents.filter((agent) => agent.status === "done").length
    return [
      {
        type: "local_workflow",
        id: run.runId,
        workflowName: run.workflowName,
        workflowKind: "dynamic",
        description: "Dynamic workflow · model-generated",
        summary: `${completed}/${Math.max(run.agentCount, run.agents.length)} agents`,
        status: permission ? "permission" : "running",
        startTime: run.startedAt,
        agentCount: Math.max(run.agentCount, run.agents.length),
        ...(run.error ? { error: run.error } : {}),
      },
    ]
  })
  return [...statics, ...dynamics]
}

function rootSessionID(state: AppState) {
  const initial = state.sessionID
  if (!initial) return
  const byID = new Map(state.sessions.map((session) => [session.id, session]))
  const seen = new Set<string>()
  const visit = (id: string): string => {
    if (seen.has(id)) return id
    seen.add(id)
    const parent = byID.get(id)?.parentID
    return parent ? visit(parent) : id
  }
  return visit(initial)
}

function isRelated(sessionID: string, rootID: string, sessions: Map<string, Session>) {
  const seen = new Set<string>()
  const visit = (id: string): boolean => {
    if (id === rootID) return true
    if (seen.has(id)) return false
    seen.add(id)
    const parent = sessions.get(id)?.parentID
    return parent ? visit(parent) : false
  }
  return visit(sessionID)
}

function isSessionRunning(status: AppState["status"][string]) {
  return status?.type === "busy" || status?.type === "retry"
}

function dreamStatus(status: string | undefined, sessionStatus: AppState["status"][string]) {
  if (status === "completed" || status === "failed" || status === "killed") return status
  if (status === "running" || isSessionRunning(sessionStatus)) return "running" as const
}

function workflowID(session: Session, key: "dynamicWorkflow" | "staticWorkflow") {
  const metadata = session.metadata?.[key]
  return isRecord(metadata) && (typeof metadata.workflowID === "string" || typeof metadata.executionID === "string")
}

function staticWorkflowExecutionID(session: Session) {
  const metadata = session.metadata?.staticWorkflow
  return isRecord(metadata) && typeof metadata.executionID === "string" ? metadata.executionID : undefined
}

function tokenCount(messages: MessageBundle[]) {
  const assistants = messages.flatMap((message) => (message.info.role === "assistant" ? [message.info] : []))
  const latest = assistants.at(-1)
  return (
    (latest ? latest.tokens.input + latest.tokens.cache.read + latest.tokens.cache.write : 0) +
    assistants.reduce((total, message) => total + message.tokens.output + message.tokens.reasoning, 0)
  )
}

function messageError(messages: MessageBundle[]) {
  const message = messages.findLast((message) => message.info.role === "assistant" && message.info.error)
  const error = message?.info.role === "assistant" ? message.info.error : undefined
  if (!error) return
  if ("message" in error.data && typeof error.data.message === "string") return error.data.message
  return error.name
}

function roleFromTitle(title: string) {
  return title.match(/@(\w+) subagent/)?.[1]
}

function uniqueTask() {
  const ids = new Set<string>()
  return (task: LocalAgentTask) => {
    if (ids.has(task.id)) return false
    ids.add(task.id)
    return true
  }
}

function normalizeTool(tool: string) {
  return tool.toLowerCase().replaceAll("_", "").replaceAll("-", "")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function recordValue(value: unknown) {
  return isRecord(value) ? value : undefined
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}
