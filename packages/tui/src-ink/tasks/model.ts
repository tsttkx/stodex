import type { Session } from "@stodex-ai/sdk/v2"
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
  const relatedMessages = Object.values(state.messages).flatMap((messages) =>
    messages.filter((message) => rootID && isRelated(message.info.sessionID, rootID, sessionByID)),
  )
  const runs = agentRuns(relatedMessages)
  const workflowSessionIDs = new Set([
    ...(state.coordinator?.jobs.map((job) => job.id) ?? []),
    ...(state.dynamicWorkflow?.runs.flatMap((run) =>
      run.agents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : [])),
    ) ?? []),
  ])
  const projectedAgents = rootID
    ? relatedMessages.flatMap((message) =>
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
          runs,
        ),
      )
    : []
  // A Task projection owns its child, including when its history is unloaded.
  const projectedAgentIDs = new Set(
    relatedMessages.flatMap((message) =>
      message.parts.flatMap((part) => {
        if (part.type !== "tool" || normalizeTool(part.tool) !== "task" || part.state.status === "pending") return []
        const metadata = "metadata" in part.state ? part.state.metadata : undefined
        const id = isRecord(metadata) ? taskAgentID(metadata) : undefined
        return id ? [id] : []
      }),
    ),
  )
  const fromHistory = rootID
    ? [
        ...projectedAgents,
        ...registeredSessionAgents(
          state,
          rootID,
          sessionByID,
          workflowSessionIDs,
          projectedAgentIDs,
          stoppedAgentIDs,
          dismissedAgentIDs,
          retainedAgentID,
          runs,
        ),
      ]
        .filter(uniqueTask())
    : []
  const ordinaryByID = new Map(fromHistory.map(task => [task.id, task]))
  for (const member of state.agentMembers?.[rootID ?? ""] ?? []) {
    const id = member.childID
    if (dismissedAgentIDs.has(id) || workflowSessionIDs.has(id)) continue
    // A new Task can reuse a child session. Its current ledger entry owns
    // the outcome even when only the old transcript is available on resume.
    const history = ordinaryByID.get(id)
    const outcome = member.outcome
    const isBackgrounded = member.background ?? history?.isBackgrounded ?? false
    if (outcome && !isBackgrounded && id !== retainedAgentID) {
      ordinaryByID.delete(id)
      continue
    }
    const status: TaskStatus = outcome ? outcome.status === "cancelled" ? "killed" : outcome.status
      : stoppedAgentIDs.has(id) ? "killed"
      : isSessionRunning(state.status[id]) || member.active === true ? "running"
      : member.active === false || state.inactiveSessions?.[id] ? "paused"
      : member.state === "preparing" || history?.status === "running" ? "running" : "paused"
    ordinaryByID.set(id, {
      ...history, id, type: "local_agent", name: member.agent, description: member.description,
      isBackgrounded,
      status, startTime: member.timeCreated, endTime: outcome ? member.timeUpdated : undefined,
      result: status === "completed" ? history?.result : undefined,
      error: status === "failed" || status === "killed" ? outcome?.reason : undefined,
      toolUseCount: history?.toolUseCount ?? 0, queuedCount: state.pendingInputs?.[id]?.length ?? 0,
    })
  }
  const ordinary = [...ordinaryByID.values()].sort((a, b) => a.startTime - b.startTime)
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
    const projected = ordinary.find((task) => task.id === id)
    // A resumed transcript can omit the original Task after compaction. The
    // Team roster and its durable completion report still identify the child.
    const completion = projected ? undefined : agentCompletion(messages, undefined,
      taskNotification(state.messages[rootID ?? ""] ?? [], new Set([id]), 0, id))
    const live = !stopped && (isSessionRunning(state.status[id]) || member.status === "active" || projected?.status === "running")
    const error = live ? undefined : projected ? projected.error : completion?.error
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
          : stopped
            ? "killed"
            : projected?.status ?? completion?.status ?? "completed",
        startTime: Number(member.joinedAt),
        endTime: live ? undefined : projected?.endTime ?? completion?.time ?? latestActivityTime(messages, session?.time.updated ?? Number(member.joinedAt)),
        tokenCount: tokenCount(messages),
        toolUseCount: toolParts.length,
        prompt: sessionPrompt(messages),
        result: live ? undefined : projected ? projected.result : completion ? completion.result : agentResult(messages),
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
      (!memberIDs.has(task.id)
        ? !task.endTime || now - task.endTime <= PANEL_GRACE_MS
        : panelWorking || now - lastIdle <= PANEL_GRACE_MS) ||
      ["running", "paused", "permission"].includes(task.status) ||
      task.id === retainedAgentID,
  )
  const allWorkflows = workflowTasks(state)
  const workflows = allWorkflows.filter((task) => ["running", "paused", "permission"].includes(task.status))
  const dreams = dreamTasks(state, now, retainedAgentID)
  const visibleAgentIDs = new Set(agents.map(task => task.id))
  return {
    agents,
    agentHistory: ordinary.filter(task => task.isBackgrounded && !memberIDs.has(task.id) && !visibleAgentIDs.has(task.id)),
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
  stoppedAgentIDs: ReadonlySet<string>,
  dismissedAgentIDs: ReadonlySet<string>,
  retainedAgentID: string | undefined,
  runs: ReturnType<typeof agentRuns>,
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
    const run = runs.get(session.id)
    const currentMessages = messages.filter((message) =>
      !run || (message.info.time?.created ?? 0) >= run.startedAt,
    )
    if (messages.length === 0 && !runs.has(session.id) && !isSessionRunning(state.status[session.id]) &&
      !(session.id === retainedAgentID && state.inactiveSessions?.[session.id])) return []
    const tools = messages.flatMap((message) => message.parts.filter((part) => part.type === "tool"))
    const prompt = sessionPrompt(messages)
    const live = isSessionRunning(state.status[session.id])
    // Match projected Tasks: a resumed owner supersedes the previous run's outcome.
    const taskIDs = new Set([session.id, ...(run ? [run.taskID] : [])])
    const parentMessages = taskReportMessages(state, session.parentID ?? "", run?.reportSessionID)
    const teamSessionID = recordValue(session.metadata?.teamTaskBinding) ? session.id : undefined
    const completion = agentCompletion(currentMessages,
      run ? taskOutput(parentMessages, taskIDs, run.startedAt) : undefined,
      run || teamSessionID ? taskNotification(parentMessages, taskIDs, run?.startedAt, teamSessionID) : undefined)
    const error = live ? undefined : completion?.error
    const inactive = !live && !completion && state.inactiveSessions?.[session.id] === true
    if (inactive && session.id !== retainedAgentID) return []
    const running = live || (!inactive && !completion)
    const status: TaskStatus = stoppedAgentIDs.has(session.id)
      ? "killed"
      : live
        ? "running"
        : completion?.status ?? (inactive
          ? "paused"
          : running
            ? "running"
            : "completed")
    const result = running || inactive ? undefined : completion?.result
    const endTime = status === "running" || status === "paused"
      ? undefined
      : completion?.time ?? latestActivityTime(currentMessages, Math.max(run?.startedAt ?? 0, session.time.updated))
    return [{
      type: "local_agent",
      id: session.id,
      isBackgrounded: Boolean(run),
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
  retainedAgentID: string | undefined,
  runs: ReturnType<typeof agentRuns>,
) {
  if (!isRelated(message.info.sessionID, rootID, sessionByID)) return []
  return message.parts.flatMap((part): LocalAgentTask[] => {
    if (part.type !== "tool" || normalizeTool(part.tool) !== "task" || part.state.status === "pending") return []
    const metadata = "metadata" in part.state ? part.state.metadata : undefined
    if (!isRecord(metadata)) return []
    const asyncLaunched = metadata.status === "async_launched"
    if (typeof metadata.coordinator_execution === "string") return []
    const id = taskAgentID(metadata)
    if (!id || dismissedAgentIDs.has(id) || workflowSessionIDs.has(id)) return []
    const initialTaskID = stringValue(metadata.taskID) ?? stringValue(metadata.task_id) ?? stringValue(metadata.jobId) ?? id
    const run = runs.get(id)
    const resumed = run && run.taskID !== initialTaskID ? run : undefined
    const isBackgrounded = Boolean(resumed) || metadata.background === true || asyncLaunched || part.state.input.run_in_background === true
    const session = sessionByID.get(id)
    if (session && (workflowID(session, "dynamicWorkflow") || workflowID(session, "staticWorkflow"))) return []
    const messages = state.messages[id] ?? []
    const tools = messages.flatMap((item) =>
      item.parts.filter((childPart) => childPart.type === "tool"),
    )
    const taskIDs = new Set([id, resumed?.taskID ?? initialTaskID])
    const parentMessages = taskReportMessages(state, message.info.sessionID, resumed?.reportSessionID)
    // A resumed Session has a new Task identity. Late reports from an older
    // Task must never settle it, even when those reports arrive last.
    const currentMessages = resumed
      ? messages.filter((message) => (message.info.time?.created ?? 0) >= resumed.startedAt)
      : messages
    const output = taskOutput(parentMessages, taskIDs, resumed?.startedAt)
    const prompt =
      stringValue(metadata.prompt) ?? stringValue(part.state.input.prompt) ?? output?.prompt ?? sessionPrompt(messages)
    const teamSessionID = metadata.teammate === true || recordValue(session?.metadata?.teamTaskBinding) ? id : undefined
    const notification = taskNotification(parentMessages, taskIDs, resumed?.startedAt, teamSessionID)
    const completion = agentCompletion(currentMessages, output, notification)
    const live = isSessionRunning(state.status[id])
    const error = live ? undefined : completion?.error
    // Task admission and earlier TaskOutput polls are historical snapshots.
    // Completion evidence overrides them; a live child can still be resumed.
    const hasTerminalChildEvidence = Boolean(completion)
    // This is a current owner observation, not a durable cancellation. Keep
    // queued inputs and history intact, and retain the view when it is open.
    const historicalRunning = part.state.status === "running" || output?.status === "running" ||
      notification?.status === "running" || asyncLaunched || Boolean(resumed)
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
        : completion?.status ?? (inactive
              ? "paused"
              : running
                ? "running"
                : "completed")
    const result =
      status === "running" || status === "paused"
        ? undefined
        : completion ? completion.result : agentResult(currentMessages)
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
        : (completion?.time ?? latestActivityTime(currentMessages,
          Math.max(resumed?.startedAt ?? 0, finiteTime(session?.time.updated) ?? startTime)))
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

function taskOutput(messages: MessageBundle[], taskIDs: ReadonlySet<string>, since = 0) {
  return messages
    .flatMap((message) => message.parts)
    .flatMap((candidate) => {
      if (candidate.type !== "tool" || normalizeTool(candidate.tool) !== "taskoutput" ||
        candidate.state.status !== "completed" || candidate.state.time.end < since) return []
      const metadata = recordValue(candidate.state.metadata)
      const task = recordValue(metadata?.task)
      const id = stringValue(task?.task_id)
      if (!task || !id || !taskIDs.has(id)) return []
      const retrieval = stringValue(metadata?.retrieval_status)
      return [{
        status: stringValue(task.status) ?? (retrieval === "timeout" || retrieval === "not_ready" ? "running" : undefined),
        description: nonEmptyString(task.description),
        prompt: nonEmptyString(task.prompt),
        result: nonEmptyString(task.result) ?? nonEmptyString(task.output),
        error: nonEmptyString(task.error),
        time: finiteTime(candidate.state.time.end),
      }]
    })
    // A Task's terminal outcome is immutable. Concurrent polls can finish in
    // reverse order, so transcript position alone cannot select the snapshot.
    .toSorted((left, right) => Number(Boolean(taskCompletion(right))) - Number(Boolean(taskCompletion(left))) ||
      (right.time ?? 0) - (left.time ?? 0))[0]
}

function taskNotification(messages: MessageBundle[], taskIDs: ReadonlySet<string>, since = 0, teamSessionID?: string) {
  const reports = []
  // The footer recalculates this for every Agent; avoid per-message temporary
  // arrays when scanning long transcripts with only a handful of reports.
  for (const message of messages) for (const part of message.parts) {
    if (part.type !== "text" || !part.text.includes("<task-notification>")) continue
    const taskID = part.text.match(/<task-id>([^<]+)<\/task-id>/)?.[1]
    if (!taskID) continue
    // Team SendMessage receipts have names, not Task IDs. Durable reports carry
    // the child binding even when that child's transcript has not been loaded.
    const team = recordValue(part.metadata?.teamTask)
    const teamReport = teamSessionID && message.info.role === "user" && part.metadata?.taskNotification === true &&
      team?.childSessionID === teamSessionID && team.taskID === taskID
    if (!taskIDs.has(taskID) && !teamReport) continue
    const time = (teamReport ? finiteTime(team.completedAt) : undefined) ??
      finiteTime(recordProperty(message.info.time, "completed")) ?? finiteTime(message.info.time?.created)
    if ((time ?? 0) < since) continue
    const status = part.text.match(/<status>([^<]+)<\/status>/)?.[1]
    const summary = part.text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]
    if (!status || !summary) continue
    const result = part.text.match(/<result>([\s\S]*?)<\/result>/)?.[1]
    const toolUses = part.text.match(/<tool_uses>(\d+)<\/tool_uses>/)?.[1]
    reports.push({
      taskID, status, summary, time, teamReport: Boolean(teamReport),
      result: result?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"),
      toolUses: toolUses ? Number.parseInt(toolUses, 10) : undefined,
    })
  }
  return reports.toSorted((left, right) =>
    // The initial Team task uses the child ID; it cannot supersede a follow-up,
    // including legacy reports that predate the explicit completion timestamp.
    (teamSessionID ? Number(left.taskID === teamSessionID) - Number(right.taskID === teamSessionID) : 0) ||
    (right.time ?? 0) - (left.time ?? 0),
  )[0]
}

function taskCompletion(value: { status?: string; time?: number; result?: string; error?: string } | undefined) {
  if (!value) return
  const status = value.status === "cancelled" ? "killed" : value.status
  if (status !== "completed" && status !== "failed" && status !== "killed") return
  return { ...value, status } as const
}

function agentCompletion(messages: MessageBundle[], output?: ReturnType<typeof taskOutput>, notification?: ReturnType<typeof taskNotification>) {
  const child = messages.findLast((message) => message.info.role === "assistant" && !message.info.summary)
  const error = messageError(messages)
  const childCompletion = taskCompletion(child?.info.role === "assistant" && (error || agentFinished(messages)) ? {
    status: error ? "failed" : "completed", error, result: agentResult(messages),
    time: child.info.time?.completed ?? child.info.time?.created,
  } : undefined)
  const notificationCompletion = taskCompletion(notification && { ...notification,
    error: notification.status === "failed" ? notification.summary : undefined,
  })
  // Choose a whole observation, not independent fields from different runs or
  // moments. A current Task report can also carry a post-response hook failure.
  // A Team report is the sealed job outcome. Reading TaskOutput later must not
  // replace that outcome or advance its clock, including polls of an old Task.
  const completion = [notificationCompletion,
    notificationCompletion && notification?.teamReport ? undefined : taskCompletion(output), childCompletion]
    .filter((value) => value !== undefined)
    .toSorted((left, right) => (right.time ?? 0) - (left.time ?? 0))[0]
  if (!completion) return
  return { ...completion, result: completion.result ??
    (completion.status === childCompletion?.status ? childCompletion.result : undefined) ??
    (completion === notificationCompletion ? notification?.summary : undefined) }
}

function agentRuns(messages: MessageBundle[]) {
  const runs = new Map<string, Map<string, { startedAt: number; reportSessionID: string }>>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      const name = normalizeTool(part.tool)
      if (name !== "task" && name !== "sendmessage") continue
      const metadata = recordValue(part.state.metadata)
      if (!metadata || name === "sendmessage" && (metadata.success !== true || typeof part.state.input.message !== "string")) continue
      const id = taskAgentID(metadata)
      const taskID = stringValue(metadata.taskID) ?? stringValue(metadata.task_id) ?? stringValue(metadata.jobId) ?? (name === "task" ? id : undefined)
      const startedAt = finiteTime(part.state.time.start)
      if (!id || !taskID || startedAt === undefined) continue
      const tasks = runs.get(id) ?? new Map<string, { startedAt: number; reportSessionID: string }>()
      // A steer or exact retry of the same Task does not start another run.
      if (!tasks.has(taskID) || tasks.get(taskID)!.startedAt > startedAt)
        tasks.set(taskID, { startedAt, reportSessionID: message.info.sessionID })
      runs.set(id, tasks)
    }
  }
  return new Map([...runs].map(([id, tasks]) => {
    const [taskID, run] = [...tasks].toReversed().toSorted((left, right) => right[1].startedAt - left[1].startedAt)[0]!
    return [id, { taskID, ...run }]
  }))
}

function taskReportMessages(state: AppState, parentID: string, senderID?: string) {
  const parent = state.messages[parentID] ?? []
  if (!senderID || senderID === parentID) return parent
  // Ordinary Task follow-ups from a sibling report back to that sender.
  return [...parent, ...(state.messages[senderID] ?? [])]
    .toSorted((left, right) => (left.info.time?.created ?? 0) - (right.info.time?.created ?? 0))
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
  // An earlier failed turn must not override a subsequent successful response.
  const message = messages.findLast((message) => message.info.role === "assistant" && !message.info.summary)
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
    (item) => item.info.role === "assistant" && !item.info.summary,
  )
  const text = message?.parts
    .flatMap((part) => part.type === "text" && !part.synthetic && part.text.trim() ? [part.text.trim()] : [])
    .join("\n")
  return text || undefined
}

function agentFinished(messages: MessageBundle[]) {
  const latest = messages.findLast((message) => message.info.role === "assistant" && !message.info.summary)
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
