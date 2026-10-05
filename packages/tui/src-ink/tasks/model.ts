import type { Session } from "@opencode-ai/sdk/v2"
import type { AppState, MessageBundle, TeamInfo } from "../state"
import { toolPresentation } from "../tool-message"
import { teamMemberName, visibleTeamMember } from "../team-member"
import { staticWorkflowAgentStatus, staticWorkflowPlanningStatus, staticWorkflowStatus } from "../workflow/status"
import { agentProgressTokens, workflowContextTokens } from "../workflow/usage"
import { sessionWorkflowRuns } from "../workflow/session"
import type { LocalAgentTask, LocalDreamTask, LocalWorkflowTask, TaskStatus, TaskViewModel } from "./types"

export const PANEL_GRACE_MS = 30_000

export function buildTaskViewModel(
  state: AppState,
  now: number,
  stoppedAgentIDs: ReadonlySet<string> = new Set(),
  dismissedAgentIDs: ReadonlySet<string> = new Set(),
  retainedAgentID?: string,
  teams: readonly TeamInfo[] = [],
): TaskViewModel {
  const rootID = rootSessionID(state)
  const sessionByID = new Map(state.sessions.map((session) => [session.id, session]))
  const workflowSessionIDs = new Set([
    ...(state.coordinator?.jobs.map((job) => job.id) ?? []),
    ...(state.dynamicWorkflow?.runs.flatMap((run) =>
      run.agents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : [])),
    ) ?? []),
  ])
  const projectedAgents = rootID
    ? Object.values(state.messages).flatMap((messages) =>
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
    : []
  // A completed Task row may have aged out of the panel. Its child must not
  // reappear through the session-only fallback while history is unloaded.
  const projectedAgentIDs = new Set(
    Object.values(state.messages).flatMap((messages) =>
      messages.flatMap((message) =>
        rootID && isRelated(message.info.sessionID, rootID, sessionByID)
          ? message.parts.flatMap((part) => {
              if (part.type !== "tool" || normalizeTool(part.tool) !== "task" || part.state.status === "pending")
                return []
              const metadata = "metadata" in part.state ? part.state.metadata : undefined
              const id = isRecord(metadata) ? taskAgentID(metadata) : undefined
              return id ? [id] : []
            })
          : [],
      ),
    ),
  )
  const ordinary = rootID
    ? [
        ...projectedAgents,
        ...registeredSessionAgents(
          state,
          rootID,
          sessionByID,
          workflowSessionIDs,
          projectedAgentIDs,
          now,
          stoppedAgentIDs,
          dismissedAgentIDs,
          retainedAgentID,
        ),
      ]
        .filter(uniqueTask())
        .toSorted((left, right) => left.startTime - right.startTime)
    : []
  const members = teams
    .filter((team) => team.leadSessionID === rootID)
    .flatMap((team) =>
      team.members.filter(
        (member) => member.sessionID && member.sessionID !== rootID && !workflowSessionIDs.has(member.sessionID),
      ),
    )
  const memberIDs = new Set(members.map((member) => member.sessionID))
  const teammates = members.flatMap((member): LocalAgentTask[] => {
    const id = member.sessionID!
    if (dismissedAgentIDs.has(id)) return []
    const session = sessionByID.get(id)
    // Old Team rosters may contain internal maintenance forks registered before the boundary was fixed.
    if (!visibleTeamMember(member, session)) return []
    const messages = state.messages[id] ?? []
    const stopped = stoppedAgentIDs.has(id) || member.status === "stopped"
    const live = !stopped && (isSessionRunning(state.status[id]) || member.status === "active")
    const projected = ordinary.find((task) => task.id === id)
    const error = live ? undefined : (messageError(messages) ?? projected?.error)
    const toolParts = messages.flatMap((message) => message.parts.filter((part) => part.type === "tool"))
    return [
      {
        type: "local_agent",
        id,
        isBackgrounded: true,
        name: teamMemberName(member, session, projected?.name),
        description: session?.title ?? member.agentType,
        model: member.model,
        status: live
          ? "running"
          : error || projected?.status === "failed"
            ? "failed"
            : stopped
              ? "killed"
              : "completed",
        startTime: Number(member.joinedAt),
        endTime: live ? undefined : latestActivityTime(messages, session?.time.updated ?? Number(member.joinedAt)),
        tokenCount: tokenCount(messages),
        toolUseCount: toolParts.length,
        prompt: sessionPrompt(messages),
        result: agentResult(messages),
        queuedCount: state.pendingInputs?.[id]?.length ?? 0,
        ...(error ? { error } : {}),
      },
    ]
  })
  const allAgents = [...ordinary.filter((task) => !memberIDs.has(task.id)), ...teammates]
  const panelWorking = allAgents.some((task) => task.status === "running" || task.status === "permission")
  const lastIdle = Math.max(0, ...allAgents.map((task) => task.endTime ?? 0))
  const agents = allAgents.filter(
    (task) =>
      !memberIDs.has(task.id) ||
      ["running", "paused", "permission"].includes(task.status) ||
      task.id === retainedAgentID ||
      panelWorking ||
      now - lastIdle <= PANEL_GRACE_MS,
  )
  const allWorkflows = workflowTasks(state)
  const workflows = allWorkflows.filter((task) => ["running", "paused", "permission"].includes(task.status))
  const dreams = dreamTasks(state, now, retainedAgentID)
  return {
    agents,
    workflows,
    workflowHistory: allWorkflows.filter((task) => ["completed", "failed", "killed"].includes(task.status)),
    dreams,
    dialogTasks: [...agents.filter((task) => task.isBackgrounded), ...workflows, ...dreams],
  }
}

function registeredSessionAgents(
  state: AppState,
  rootID: string,
  sessionByID: Map<string, Session>,
  workflowSessionIDs: Set<string>,
  projectedAgentIDs: ReadonlySet<string>,
  now: number,
  stoppedAgentIDs: ReadonlySet<string>,
  dismissedAgentIDs: ReadonlySet<string>,
  retainedAgentID?: string,
): LocalAgentTask[] {
  return state.sessions.flatMap((session): LocalAgentTask[] => {
    if (session.id === rootID || !isRelated(session.id, rootID, sessionByID)) return []
    if (projectedAgentIDs.has(session.id)) return []
    if (dismissedAgentIDs.has(session.id) || workflowSessionIDs.has(session.id)) return []
    if (workflowID(session, "dynamicWorkflow") || workflowID(session, "staticWorkflow")) return []
    const forkTranscript = recordValue(session.metadata?.forkTranscript)
    const querySource = stringValue(forkTranscript?.querySource)
    if (!querySource?.startsWith("agent:builtin:")) return []
    const messages = state.messages[session.id] ?? []
    if (messages.length === 0 && !isSessionRunning(state.status[session.id]) &&
      !(session.id === retainedAgentID && state.inactiveSessions?.[session.id])) return []
    const tools = messages.flatMap((message) => message.parts.filter((part) => part.type === "tool"))
    const prompt = sessionPrompt(messages)
    const error = messageError(messages)
    const result = agentResult(messages)
    const live = isSessionRunning(state.status[session.id])
    const inactive = !live && !error && !agentFinished(messages) && state.inactiveSessions?.[session.id] === true
    if (inactive && session.id !== retainedAgentID) return []
    const running = live || (!inactive && !error && !agentFinished(messages))
    const status: TaskStatus = stoppedAgentIDs.has(session.id)
      ? "killed"
      : error
        ? "failed"
        : inactive
          ? "paused"
          : running
            ? "running"
            : "completed"
    const endTime = status === "running" || status === "paused"
      ? undefined
      : latestActivityTime(messages, finiteTime(session.time.updated) ?? session.time.created)
    if (endTime && now - endTime > PANEL_GRACE_MS) return []
    return [{
      type: "local_agent",
      id: session.id,
      isBackgrounded: false,
      name: session.agent ?? querySource.slice("agent:builtin:".length),
      model: agentModel(messages, session),
      description: session.title || "Agent",
      status,
      startTime: session.time.created,
      endTime,
      tokenCount: tokenCount(messages),
      toolUseCount: tools.length,
      lastActivity: tools.length > 0,
      recentActivities: tools.slice(-5).map((tool) => {
        const presentation = toolPresentation(tool)
        return {
          label: presentation.summary ? `${presentation.name}(${presentation.summary})` : presentation.name,
          status:
            tool.state.status === "completed"
              ? "completed" as const
              : tool.state.status === "error"
                ? "failed" as const
                : "running" as const,
          startedAt: "time" in tool.state ? tool.state.time.start : undefined,
          finishedAt:
            tool.state.status === "completed" || tool.state.status === "error"
              ? tool.state.time.end
              : undefined,
        }
      }),
      ...(prompt ? { prompt } : {}),
      ...(result ? { result } : {}),
      files: toolFiles(tools),
      queuedCount: state.pendingInputs?.[session.id]?.length ?? 0,
      ...(error ? { error } : {}),
    }]
  })
}

function dreamTasks(state: AppState, now: number, retainedTaskID?: string): LocalDreamTask[] {
  return (state.dreamSessions ?? [])
    .flatMap((session): LocalDreamTask[] => {
      const metadata = recordValue(session.metadata?.memoryDream)
      if (!metadata) return []
      const status = dreamStatus(
        stringValue(metadata.status),
        state.status[session.id],
        state.inactiveSessions?.[session.id] === true,
      )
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
    const asyncLaunched = metadata.status === "async_launched"
    const isBackgrounded = metadata.background === true || asyncLaunched || part.state.input.run_in_background === true
    if (typeof metadata.coordinator_execution === "string") return []
    const id = taskAgentID(metadata)
    if (!id || dismissedAgentIDs.has(id) || workflowSessionIDs.has(id)) return []
    const session = sessionByID.get(id)
    if (session && (workflowID(session, "dynamicWorkflow") || workflowID(session, "staticWorkflow"))) return []
    const messages = state.messages[id] ?? []
    const tools = messages.flatMap((item) =>
      item.parts.filter((childPart) => childPart.type === "tool"),
    )
    const taskIDs = new Set(
      [id, metadata.taskID, metadata.task_id, metadata.jobId].filter(
        (value): value is string => typeof value === "string",
      ),
    )
    const parentMessages = state.messages[message.info.sessionID] ?? []
    const output = taskOutput(parentMessages, taskIDs)
    const prompt =
      stringValue(metadata.prompt) ?? stringValue(part.state.input.prompt) ?? output?.prompt ?? sessionPrompt(messages)
    const childResult = agentResult(messages)
    const childFinished = agentFinished(messages)
    const notification = taskNotification(parentMessages, taskIDs)
    const live = isSessionRunning(state.status[id])
    const error = live
      ? undefined
      : (messageError(messages) ??
        output?.error ??
        (notification?.status === "failed" ? notification.summary : undefined))
    // Task admission and earlier TaskOutput polls are historical snapshots.
    // Completion evidence overrides them; a live child can still be resumed.
    const hasTerminalChildEvidence = Boolean(
      childFinished ||
        error ||
        output?.status === "completed" ||
        output?.status === "failed" ||
        output?.status === "killed" ||
        notification?.status === "completed" ||
        notification?.status === "failed" ||
        notification?.status === "killed" ||
        notification?.status === "cancelled",
    )
    // This is a current owner observation, not a durable cancellation. Keep
    // queued inputs and history intact, and retain the view when it is open.
    const historicalRunning = part.state.status === "running" || output?.status === "running" ||
      notification?.status === "running" || asyncLaunched
    const inactive = !live && !hasTerminalChildEvidence && historicalRunning && state.inactiveSessions?.[id] === true
    if (inactive && id !== retainedAgentID) return []
    const running =
      live ||
      (!inactive && !hasTerminalChildEvidence && historicalRunning)
    if (!isBackgrounded && !running && !inactive) return []
    const status: TaskStatus = stoppedAgentIDs.has(id)
      ? "killed"
      : live
        ? "running"
        : error || output?.status === "failed" || notification?.status === "failed"
          ? "failed"
          : output?.status === "killed" || notification?.status === "killed" || notification?.status === "cancelled"
            ? "killed"
            : inactive
              ? "paused"
              : running
                ? "running"
                : "completed"
    const result =
      status === "running" || status === "paused"
        ? undefined
        : (output?.result ?? (notification?.status === "completed" ? notification.summary : undefined) ?? childResult)
    const startTime =
      finiteTime(recordProperty(metadata, "startTime")) ??
      finiteTime(recordProperty(metadata, "startedAt")) ??
      finiteTime(session?.time.created) ??
      finiteTime(part.state.time.start) ??
      finiteTime(recordProperty(message.info.time, "created")) ??
      now
    const endTime =
      status === "running" || status === "paused"
        ? undefined
        : ((output && ["completed", "failed", "killed"].includes(output.status ?? "") ? output.time : undefined) ??
          notification?.time ??
          latestActivityTime(messages, finiteTime(session?.time.updated) ?? startTime))
    if (id !== retainedAgentID && endTime && now - endTime > PANEL_GRACE_MS) return []
    return [
      {
        type: "local_agent",
        id,
        isBackgrounded,
        name: stringValue(part.state.input.subagent_type) ?? session?.agent ?? roleFromTitle(session?.title ?? ""),
        model: agentModel(messages, session),
        description:
          stringValue(metadata.description) ??
          stringValue(part.state.input.description) ??
          output?.description ??
          ("title" in part.state ? stringValue(part.state.title) : undefined) ??
          session?.title ??
          "Agent",
        status,
        startTime,
        endTime,
        tokenCount: tokenCount(messages),
        toolUseCount: tools.length > 0 ? tools.length : notification?.toolUses ?? 0,
        lastActivity: tools.length > 0,
        recentActivities: tools.slice(-5).map((tool) => {
          const presentation = toolPresentation(tool)
          return {
            label: presentation.summary ? `${presentation.name}(${presentation.summary})` : presentation.name,
            status:
              tool.state.status === "completed"
                ? "completed" as const
                : tool.state.status === "error"
                  ? "failed" as const
                  : "running" as const,
            startedAt: "time" in tool.state ? tool.state.time.start : undefined,
            finishedAt:
              tool.state.status === "completed" || tool.state.status === "error"
                ? tool.state.time.end
                : undefined,
          }
        }),
        ...(prompt ? { prompt } : {}),
        ...(result ? { result } : {}),
        files: toolFiles(tools),
        queuedCount: state.pendingInputs?.[id]?.length ?? 0,
        ...(error ? { error } : {}),
      },
    ]
  })
}

function taskOutput(messages: MessageBundle[], taskIDs: ReadonlySet<string>) {
  const part = messages
    .flatMap((message) => message.parts)
    .findLast((candidate) => {
      if (candidate.type !== "tool" || normalizeTool(candidate.tool) !== "taskoutput") return false
      const metadata = "metadata" in candidate.state ? recordValue(candidate.state.metadata) : undefined
      const task = recordValue(metadata?.task)
      const id = stringValue(task?.task_id)
      return id !== undefined && taskIDs.has(id)
    })
  if (!part || part.type !== "tool" || !("metadata" in part.state)) return
  const metadata = recordValue(part.state.metadata)
  const task = recordValue(metadata?.task)
  if (!task) return
  const retrieval = stringValue(metadata?.retrieval_status)
  const status =
    stringValue(task.status) ??
    (retrieval === "timeout" || retrieval === "not_ready" ? "running" : undefined)
  return {
    status,
    description: nonEmptyString(task.description),
    prompt: nonEmptyString(task.prompt),
    result: nonEmptyString(task.result) ?? nonEmptyString(task.output),
    error: nonEmptyString(task.error),
    time:
      "time" in part.state && (part.state.status === "completed" || part.state.status === "error")
        ? finiteTime(part.state.time.end)
        : undefined,
  }
}

function taskNotification(messages: MessageBundle[], taskIDs: ReadonlySet<string>) {
  const message = messages.findLast((candidate) =>
    candidate.parts.some(
      (part) =>
        part.type === "text" &&
        part.text.includes("<task-notification>") &&
        taskIDs.has(part.text.match(/<task-id>([^<]+)<\/task-id>/)?.[1] ?? ""),
    ),
  )
  const latest = message?.parts.find(
    (part) =>
      part.type === "text" &&
      part.text.includes("<task-notification>") &&
      taskIDs.has(part.text.match(/<task-id>([^<]+)<\/task-id>/)?.[1] ?? ""),
  )
  if (!latest || latest.type !== "text") return
  const status = latest.text.match(/<status>([^<]+)<\/status>/)?.[1]
  const summary = latest.text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
  const toolUses = latest.text.match(/<tool_uses>(\d+)<\/tool_uses>/)?.[1]
  if (!status || !summary) return
  return {
    status,
    summary,
    toolUses: toolUses ? Number.parseInt(toolUses, 10) : undefined,
    time: message
      ? finiteTime(recordProperty(message.info.time, "completed")) ?? finiteTime(recordProperty(message.info.time, "created"))
      : undefined,
  }
}

function latestActivityTime(messages: MessageBundle[], fallback: number) {
  const times = messages.flatMap((message) => {
    const messageTime =
      finiteTime(recordProperty(message.info.time, "completed")) ??
      finiteTime(recordProperty(message.info.time, "created"))
    const partTimes = message.parts.flatMap((part) => {
      if (part.type !== "tool" || !("time" in part.state)) return []
      const value =
        ("end" in part.state.time ? finiteTime(part.state.time.end) : undefined) ??
        finiteTime(part.state.time.start)
      return value === undefined ? [] : [value]
    })
    return messageTime === undefined ? partTimes : [messageTime, ...partTimes]
  })
  return Math.max(fallback, ...times)
}

function workflowTasks(state: AppState): LocalWorkflowTask[] {
  const staticRuns = state.coordinator?.executions?.length
    ? state.coordinator.executions
    : state.coordinator?.execution
      ? [{ execution: state.coordinator.execution, tasks: state.coordinator.tasks, jobs: state.coordinator.jobs }]
      : []
  const selected = state.coordinator?.execution
  const statics = [...staticRuns, ...(selected && !staticRuns.some((run) => run.execution.id === selected.id)
    ? [{ execution: selected, tasks: state.coordinator!.tasks, jobs: state.coordinator!.jobs }] : [])].flatMap((run): LocalWorkflowTask[] => {
    const jobIDs = new Set(run.jobs.map((job) => job.id))
    const sessions = state.sessions.filter(
      (session) => staticWorkflowExecutionID(session) === run.execution.id && !jobIDs.has(session.id),
    )
    const status = staticWorkflowStatus(
      run.execution.status,
      run.execution.graphRevision,
      run.jobs.some((job) => !job.taskID && ["coordinator", "intake", "architect"].includes(job.role) &&
        staticWorkflowAgentStatus(job.status, isSessionRunning(state.status[job.id])) === "running") || sessions.some((session) => {
        const metadata = session.metadata?.staticWorkflow
        return isRecord(metadata) && typeof metadata.role === "string" &&
          ["coordinator", "intake", "architect"].includes(metadata.role) && staticWorkflowAgentStatus(
            typeof metadata.status === "string" ? metadata.status : undefined,
            isSessionRunning(state.status[session.id]),
          ) === "running"
      }),
      false,
      staticWorkflowPlanningStatus(run.execution.id, sessions),
    )
    const completed =
      run.jobs.filter((job) => ["completed", "done"].includes(job.status)).length +
      sessions.filter((session) => {
        const metadata = session.metadata?.staticWorkflow
        return staticWorkflowAgentStatus(
          isRecord(metadata) && typeof metadata.status === "string" ? metadata.status : undefined,
          isSessionRunning(state.status[session.id]),
        ) === "completed"
      }).length
    const agentCount = run.jobs.length + sessions.length
    return [
      {
        type: "local_workflow",
        id: run.execution.id,
        workflowName: run.execution.label ?? "delivery-pipeline",
        workflowKind: "static",
        description: run.execution.description ?? "Static · user-defined workflow",
        summary: `${completed}/${agentCount} agents`,
        status: status === "stopped" ? "killed" : status,
        startTime: numberValue(run.execution.createdAt),
        ...(["completed", "failed", "stopped"].includes(status) ? {
          endTime: run.execution.finishedAt ?? Math.max(numberValue(run.execution.createdAt), ...run.jobs.map((job) => numberValue(job.finishedAt ?? 0)), ...sessions.map((session) => session.time.updated)),
        } : {}),
        sessionIDs: [...run.jobs.map((job) => job.id), ...sessions.map((session) => session.id)],
        tokenCount: [...run.jobs.map((job) => job.id), ...sessions.map((session) => session.id)]
          .reduce((total, id) => total + (workflowContextTokens(state.messages[id] ?? []) ?? 0), 0),
        agentCount,
      },
    ]
  })
  const dynamics = sessionWorkflowRuns(state.dynamicWorkflow?.runs ?? [], state.sessionID, state.sessions, state.messages).flatMap((run): LocalWorkflowTask[] => {
    const sessionIDs = run.agents.flatMap((agent) => {
      const id = agent.sessionId ?? state.sessions.findLast((session) => {
        const metadata = session.metadata?.dynamicWorkflow
        return isRecord(metadata) && metadata.workflowID === run.runId && metadata.agentID === agent.id
      })?.id
      return id ? [id] : []
    })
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
        description: run.description ?? "",
        summary: `${completed}/${Math.max(run.agentCount, run.agents.length)} agents`,
        status: run.status !== "running" ? run.status : run.paused ? "paused" : permission ? "permission" : "running",
        startTime: run.startedAt,
        endTime: run.status === "running" ? undefined : run.updatedAt,
        sessionIDs,
        tokenCount: sessionIDs.reduce((total, id) => total + (workflowContextTokens(state.messages[id] ?? []) ?? 0), 0),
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

function dreamStatus(
  status: string | undefined,
  sessionStatus: AppState["status"][string],
  inactive: boolean,
) {
  if (status === "completed" || status === "failed" || status === "killed") return status
  if (status === "running") {
    if (inactive || sessionStatus?.type === "idle") return "killed" as const
    return "running" as const
  }
  if (isSessionRunning(sessionStatus)) return "running" as const
}

function workflowID(session: Session, key: "dynamicWorkflow" | "staticWorkflow") {
  const metadata = session.metadata?.[key]
  return isRecord(metadata) && (typeof metadata.workflowID === "string" || typeof metadata.executionID === "string")
}

function staticWorkflowExecutionID(session: Session) {
  const metadata = session.metadata?.staticWorkflow
  return isRecord(metadata) && typeof metadata.executionID === "string" ? metadata.executionID : undefined
}

function agentModel(messages: MessageBundle[], session?: Session) {
  const latest = messages.findLast((message) =>
    message.info.role === "assistant" && message.info.modelID && message.info.modelID !== "unknown",
  )?.info
  return latest?.role === "assistant" ? latest.modelID : session?.model?.id
}

function tokenCount(messages: MessageBundle[]) {
  return agentProgressTokens(messages)
}

function messageError(messages: MessageBundle[]) {
  const message = messages.findLast((message) => message.info.role === "assistant" && message.info.error)
  const error = message?.info.role === "assistant" ? message.info.error : undefined
  if (!error) return
  if ("message" in error.data && typeof error.data.message === "string") return error.data.message
  return error.name
}

function sessionPrompt(messages: MessageBundle[]) {
  return messages
    .filter((message) => message.info.role === "user")
    .flatMap((message) => message.parts)
    .flatMap((part) => part.type === "text" && !part.synthetic && part.text.trim() ? [part.text] : [])
    .at(0)
}

function agentResult(messages: MessageBundle[]) {
  const message = messages.findLast(
    (item) => item.info.role === "assistant" && item.parts.some((part) => part.type === "text" && part.text.trim()),
  )
  const text = message?.parts
    .flatMap((part) => part.type === "text" && !part.synthetic && part.text.trim() ? [part.text.trim()] : [])
    .join("\n")
  return text || undefined
}

function agentFinished(messages: MessageBundle[]) {
  const latest = messages.findLast((message) => message.info.role === "assistant")
  return latest?.info.role === "assistant" && latest.info.finish === "stop"
}

function toolFiles(tools: Array<Extract<MessageBundle["parts"][number], { type: "tool" }>>) {
  return [...new Set(tools.flatMap((tool) => {
    const values: unknown[] = []
    if (tool.state.status === "completed") {
      values.push(
        ...(tool.state.attachments ?? []).map((attachment) =>
          attachment.filename ?? (attachment.url.startsWith("data:") ? undefined : attachment.url),
        ),
      )
    }
    if ("metadata" in tool.state && isRecord(tool.state.metadata)) {
      if (Array.isArray(tool.state.metadata.outputPaths)) values.push(...tool.state.metadata.outputPaths)
      if (typeof tool.state.metadata.filepath === "string") values.push(tool.state.metadata.filepath)
    }
    for (const key of ["file_path", "filePath", "filepath", "path", "filename"]) {
      const value = tool.state.input[key]
      if (typeof value === "string") values.push(value)
    }
    return values.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
  }))]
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

function taskAgentID(metadata: Record<string, unknown>) {
  return (
    stringValue(metadata.sessionId) ??
    stringValue(metadata.agentId) ??
    stringValue(metadata.taskID) ??
    stringValue(metadata.jobId)
  )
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

function recordProperty(value: unknown, key: string) {
  return isRecord(value) ? value[key] : undefined
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function nonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim() ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function finiteTime(value: unknown) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
    const timestamp = Date.parse(value)
    return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : undefined
  }
  return undefined
}
