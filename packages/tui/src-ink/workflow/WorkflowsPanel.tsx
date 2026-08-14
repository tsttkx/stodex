import { Box, Dialog, ScrollBox, stringWidth, Text, useAnimationFrame, useInput, useTerminalSize } from "@anthropic/ink"
import type { ScrollBoxHandle } from "@anthropic/ink"
import type { CoordinatorRunSnapshot, CoordinatorState, Message, Part } from "@opencode-ai/sdk/v2"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { parseProgrammaticOutput, Transcript } from "../transcript"
import type { AppState, DynamicWorkflowAgent, DynamicWorkflowRun, MessageBundle } from "../state"
import { useAppActions, useAppState } from "../state"
import { AgentList } from "./AgentList"
import { filterActiveRuns, formatDuration } from "./selectors"
import { WORKFLOW_STATUS_COLOR, WORKFLOW_STATUS_GLYPH } from "./status"
import type { WorkflowStatus } from "./status"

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
  dynamic?: DynamicWorkflowRun
}

type WorkflowAgent = {
  id: string
  label: string
  role: string
  status: WorkflowStatus
  state: string
  phase?: string
  task: string
  result?: string
  activities: WorkflowActivity[]
  tokenCount?: number
  toolCount?: number
  sessionId?: string
  startedAt?: number
  finishedAt?: number
}

type WorkflowActivity = {
  label: string
  status: WorkflowStatus
  count?: number
  startedAt?: number
  finishedAt?: number
}

type AgentDetail = {
  workflowName: string
  workflowKind: WorkflowItem["kind"]
  agent: WorkflowAgent
}

const DETAIL_META_COLOR = "#A0A0A0"
const DETAIL_MUTED_COLOR = "#666666"
const DETAIL_COMPLETED_COLOR = "#6FCF97"
const DETAIL_RUNNING_COLOR = "#F07846"
const DETAIL_FAILED_COLOR = "#EB5757"
const WORKFLOW_DETAIL_MAX_WIDTH = 120
const WORKFLOW_DETAIL_MAX_HEIGHT = 20

export type WorkflowPanelPage = "list" | "detail" | "agent"

export function clampSelected(selected: number, length: number) {
  if (length === 0) return 0
  const value = Math.trunc(selected)
  if (Number.isNaN(value) || value < 0) return 0
  return Math.min(value, length - 1)
}

export function workflowPanelWidth(columns: number) {
  return Math.max(40, Math.min(WORKFLOW_DETAIL_MAX_WIDTH, columns - 4))
}

export function workflowDetailHeight(rows: number) {
  return Math.max(6, Math.min(WORKFLOW_DETAIL_MAX_HEIGHT, rows - 12))
}

export function isRunTerminatedTransition(
  previous: Pick<DynamicWorkflowRun, "runId" | "status"> | null,
  current: Pick<DynamicWorkflowRun, "runId" | "status"> | null,
) {
  if (!previous || !current || previous.runId !== current.runId || previous.status !== "running") return false
  return current.status === "completed" || current.status === "failed" || current.status === "killed"
}

export function WorkflowsPanel({
  page,
  setPage,
  selectedWorkflow,
  setSelectedWorkflow,
  selectedAgent,
  setSelectedAgent,
  onDone,
  onNew,
}: {
  page: WorkflowPanelPage
  setPage: (page: WorkflowPanelPage) => void
  selectedWorkflow: number
  setSelectedWorkflow: React.Dispatch<React.SetStateAction<number>>
  selectedAgent: number
  setSelectedAgent: React.Dispatch<React.SetStateAction<number>>
  onDone: () => void
  onNew: () => void
}) {
  const actions = useAppActions()
  const coordinator = useAppState((state) => state.coordinator)
  const dynamic = useAppState((state) => state.dynamicWorkflow)
  const permissions = useAppState((state) => state.permissions)
  const sessions = useAppState((state) => state.sessions)
  const messages = useAppState((state) => state.messages)
  const sessionStatus = useAppState((state) => state.status)
  const [agentExpanded, setAgentExpanded] = useState(false)
  const [confirmStop, setConfirmStop] = useState(false)
  const [loadedDetailSession, setLoadedDetailSession] = useState<string>()
  const agentScrollRef = useRef<ScrollBoxHandle>(null)
  const detailScrollRef = useRef<ScrollBoxHandle>(null)
  const leftScrollRef = useRef<ScrollBoxHandle>(null)
  const resultScrollRef = useRef<ScrollBoxHandle>(null)
  const activityScrollRef = useRef<ScrollBoxHandle>(null)

  useEffect(() => {
    void Promise.all([actions.refreshCoordinator(), actions.refreshDynamicWorkflow()])
  }, [actions])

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
  const workflows = useMemo(
    () =>
      workflowItems(
        coordinator,
        filterActiveRuns(dynamic?.runs ?? []),
        permissionRunIDs,
        sessions,
        messages,
        sessionStatus,
      ),
    [coordinator, dynamic?.runs, messages, permissionRunIDs, sessionStatus, sessions],
  )
  const workflowIndex = clampSelected(selectedWorkflow, workflows.length)
  const focused = workflows[workflowIndex]
  const agents = focused?.agents ?? []
  const agentIndex = clampSelected(selectedAgent, agents.length)
  const agent = agents[agentIndex]
  const agentDetail =
    page === "agent" && focused && agent ? { workflowName: focused.name, workflowKind: focused.kind, agent } : undefined
  const permission = permissions.find((request) => request.sessionID === agent?.sessionId)
  const [clockRef] = useAnimationFrame(workflows.some((item) => item.status === "running") ? 1000 : null)
  const { columns } = useTerminalSize()
  const panelWidth = workflowPanelWidth(columns)

  useEffect(() => {
    if (page !== "detail" || !agent?.sessionId) return
    const sessionID = agent.sessionId
    let active = true
    setLoadedDetailSession(undefined)
    void actions.loadSession(sessionID).then(
      () => {
        if (!active) return
        setLoadedDetailSession(sessionID)
      },
      () => undefined,
    )
    return () => {
      active = false
    }
  }, [actions, agent?.sessionId, page])

  React.useLayoutEffect(() => {
    if (page !== "detail" || loadedDetailSession !== agent?.sessionId) return
    detailScrollRef.current?.scrollTo(0)
    resultScrollRef.current?.scrollTo(0)
    activityScrollRef.current?.scrollTo(0)
  }, [agent?.sessionId, loadedDetailSession, page])

  useEffect(() => {
    if (page !== "detail") return
    detailScrollRef.current?.scrollTo(0)
    resultScrollRef.current?.scrollTo(0)
    activityScrollRef.current?.scrollTo(0)
    const handle = leftScrollRef.current
    if (!handle) return
    const top = handle.getScrollTop() + handle.getPendingDelta()
    const height = handle.getViewportHeight()
    if (agentIndex < top) handle.scrollTo(agentIndex)
    if (height > 0 && agentIndex >= top + height) handle.scrollTo(agentIndex - height + 1)
  }, [agent?.id, agentIndex, focused?.id, page])

  useInput((input, key, event) => {
    const stop = () => {
      if (!focused || !["running", "paused", "permission"].includes(focused.status)) return
      setConfirmStop(true)
    }
    if (confirmStop) {
      if (input === "y" || input === "Y" || key.return) {
        event.stopImmediatePropagation()
        void stopWorkflow(focused, actions)
        setConfirmStop(false)
      }
      if (input === "n" || input === "N" || key.escape) {
        event.stopImmediatePropagation()
        setConfirmStop(false)
      }
      return
    }
    if (page === "agent") {
      if (key.ctrl && input === "o") {
        event.stopImmediatePropagation()
        setAgentExpanded((value) => !value)
        return
      }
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
      return
    }
    if (page === "list") {
      if (key.upArrow) {
        event.stopImmediatePropagation()
        setSelectedWorkflow((value) => clampSelected(value - 1, workflows.length))
      }
      if (key.downArrow) {
        event.stopImmediatePropagation()
        setSelectedWorkflow((value) => clampSelected(value + 1, workflows.length))
      }
      if (key.return && focused) {
        event.stopImmediatePropagation()
        setSelectedAgent(0)
        setPage("detail")
      }
      if (input === "x") {
        event.stopImmediatePropagation()
        stop()
      }
      if (key.escape || input === "q") {
        event.stopImmediatePropagation()
        onDone()
      }
      return
    }
    if (key.wheelUp || key.wheelDown) {
      event.stopImmediatePropagation()
      const mouse = event.keypress.mouse
      if (!mouse) return
      const regions = [resultScrollRef.current, activityScrollRef.current]
      scrollWorkflowDetail(
        regions[workflowWheelTarget(regions, mouse.col - 1, mouse.row - 1)] ?? null,
        key.wheelUp ? -3 : 3,
      )
      return
    }
    if (input === "j" || input === "k") {
      event.stopImmediatePropagation()
      scrollWorkflowDetail(detailScrollRef.current, input === "j" ? -1 : 1)
      return
    }
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setSelectedAgent((value) => clampSelected(value - 1, agents.length))
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setSelectedAgent((value) => clampSelected(value + 1, agents.length))
    }
    if (key.return && agent?.sessionId) {
      event.stopImmediatePropagation()
      setAgentExpanded(false)
      setPage("agent")
      void actions.loadSession(agent.sessionId)
    }
    if (key.leftArrow || key.escape) {
      event.stopImmediatePropagation()
      setPage("list")
    }
    if (input === "x") {
      event.stopImmediatePropagation()
      stop()
    }
    if (input === "n") {
      event.stopImmediatePropagation()
      onNew()
    }
  })

  if (confirmStop) {
    return (
      <Dialog
        title={`Stop workflow "${focused?.name ?? ""}"?`}
        subtitle={
          focused?.kind === "static"
            ? "The current Static Workflow execution will be cancelled."
            : "In-flight Dynamic Workflow agents will be aborted; the journal remains resumable."
        }
        onCancel={() => setConfirmStop(false)}
        color="warning"
      >
        <Text color="subtle">Press y to confirm, or n/Esc to cancel.</Text>
      </Dialog>
    )
  }

  return (
    <>
      <Box
        ref={clockRef}
        flexDirection="column"
        borderStyle={page === "detail" ? "single" : "round"}
        borderColor="claude"
        paddingX={page === "detail" ? 0 : 1}
        width={page === "list" ? undefined : panelWidth}
        flexShrink={page === "list" ? 1 : 0}
        overflow="hidden"
      >
        {page === "detail" && focused ? (
          <>
            <Box paddingX={1} height={1} flexShrink={0}>
              <Text color={DETAIL_META_COLOR}>&gt; Workflow detail</Text>
            </Box>
            <WorkflowPanelDivider width={panelWidth} />
            <WorkflowDetail
              workflow={focused}
              agents={agents}
              selected={agentIndex}
              width={panelWidth}
              scrollRef={detailScrollRef}
              leftScrollRef={leftScrollRef}
              resultScrollRef={resultScrollRef}
              activityScrollRef={activityScrollRef}
              permission={
                permission
                  ? `${permission.permission}(${permission.patterns.join(", ")}) requires approval.`
                  : undefined
              }
            />
            <WorkflowPanelDivider width={panelWidth} />
            <Box paddingX={1} flexShrink={0}>
              <WorkflowDetailFooter />
            </Box>
          </>
        ) : (
          <>
            {page === "agent" && agentDetail ? (
              <WorkflowAgentDetail detail={agentDetail} scrollRef={agentScrollRef} expanded={agentExpanded} />
            ) : page === "list" ? (
              <WorkflowList workflows={workflows} selected={workflowIndex} />
            ) : (
              <Text color="subtle">No workflows found</Text>
            )}
            <Box marginTop={1}>
              <Text color="subtle">
                {page === "list"
                  ? "↑↓ select · Enter open · x stop · Esc close"
                  : `↑/↓ or wheel scroll · Ctrl+O ${agentExpanded ? "collapse" : "expand"} · ← back`}
              </Text>
            </Box>
          </>
        )}
      </Box>
    </>
  )
}

function WorkflowAgentDetail({
  detail,
  scrollRef,
  expanded,
}: {
  detail: AgentDetail
  scrollRef: React.RefObject<ScrollBoxHandle | null>
  expanded: boolean
}) {
  const { rows } = useTerminalSize()
  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between">
        <Text bold>{detail.agent.label}</Text>
        <Text color={statusColor(detail.agent.status)}>
          {statusGlyph(detail.agent.status)} {detail.agent.state}
        </Text>
      </Box>
      <Text color="subtle">
        {detail.workflowKind === "static"
          ? `Static workflow · ${detail.agent.role} · role-scoped state-machine policy`
          : `Dynamic workflow · ${detail.agent.role} · acceptEdits · inherited allowlist`}
      </Text>
      <Text color="subtle">{detail.workflowName}</Text>
      <ScrollBox ref={scrollRef} width="100%" height={Math.max(8, rows - 10)} flexDirection="column">
        <Transcript
          expanded={expanded}
          collapseLongMessages
          sessionID={detail.agent.sessionId}
          scrollRef={scrollRef}
          hidePastReasoning={expanded}
        />
      </ScrollBox>
    </Box>
  )
}

function WorkflowList({ workflows, selected }: { workflows: WorkflowItem[]; selected: number }) {
  const staticItems = workflows.filter((item) => item.kind === "static")
  const dynamicItems = workflows.filter((item) => item.kind === "dynamic")
  return (
    <Box flexDirection="column">
      <Text bold>Workflows</Text>
      <Box marginTop={1} justifyContent="space-between">
        <Text bold>Static · user-defined workflow</Text>
        <Text color="subtle">{summary(staticItems)}</Text>
      </Box>
      {staticItems.length > 0 ? (
        staticItems.map((item) => (
          <WorkflowRow key={item.id} item={item} selected={workflows[selected]?.id === item.id} />
        ))
      ) : (
        <Text color="subtle"> No Static Workflow runs</Text>
      )}
      <Box marginTop={1} justifyContent="space-between">
        <Text bold>Dynamic · model-generated workflow</Text>
        <Text color="subtle">{summary(dynamicItems)}</Text>
      </Box>
      {dynamicItems.length > 0 ? (
        dynamicItems.map((item) => (
          <WorkflowRow key={item.id} item={item} selected={workflows[selected]?.id === item.id} />
        ))
      ) : (
        <Text color="subtle"> No Dynamic Workflow runs</Text>
      )}
    </Box>
  )
}

function WorkflowRow({ item, selected }: { item: WorkflowItem; selected: boolean }) {
  const elapsed = (item.status === "running" ? Date.now() : item.updatedAt) - item.startedAt
  return (
    <Box justifyContent="space-between">
      <Text color={selected ? "claude" : statusColor(item.status)}>
        {selected ? "❯ " : "  "}
        {statusGlyph(item.status)} {item.name}
      </Text>
      <Text color="subtle">
        {item.agentDone}/{item.agentTotal} agents · {formatTokens(item.tokens)} tok · {formatDuration(elapsed)}
      </Text>
    </Box>
  )
}

function WorkflowDetail({
  workflow,
  agents,
  selected,
  width,
  scrollRef,
  leftScrollRef,
  resultScrollRef,
  activityScrollRef,
  permission,
}: {
  workflow: WorkflowItem
  agents: WorkflowAgent[]
  selected: number
  width: number
  scrollRef: React.RefObject<ScrollBoxHandle | null>
  leftScrollRef: React.RefObject<ScrollBoxHandle | null>
  resultScrollRef: React.RefObject<ScrollBoxHandle | null>
  activityScrollRef: React.RefObject<ScrollBoxHandle | null>
  permission?: string
}) {
  const { rows } = useTerminalSize()
  const agent = agents[selected]
  const phaseCount = new Set(agents.flatMap((item) => (item.phase ? [item.phase] : []))).size
  const detailHeight = workflowDetailHeight(rows)
  const listHeight = Math.max(2, Math.min(6, Math.floor(detailHeight / 3)))
  const sectionWidth = Math.max(8, Math.floor(width * 0.58) - 7)
  const agentElapsed = agent
    ? (agent.status === "running" && workflow.status === "running"
        ? Date.now()
        : (agent.finishedAt ?? workflow.updatedAt)) - (agent.startedAt ?? workflow.startedAt)
    : 0
  const agentRows = (
    <AgentList
      agents={agents}
      selectedIndex={selected}
      focused
      showMeta={false}
      showStatus
      labelMax={Math.max(8, Math.floor(width * 0.42) - 10)}
    />
  )
  return (
    <Box width="100%" flexDirection="column" flexShrink={0} overflow="hidden">
      <Box paddingX={1} height={1} flexShrink={0} justifyContent="space-between">
        <Text bold>{workflow.name}</Text>
        <Box flexShrink={0} paddingRight={1}>
          <Text color={statusColor(workflow.status)}>{statusGlyph(workflow.status)} </Text>
          <Text color={DETAIL_META_COLOR}>{formatTokens(workflow.tokens)} tok</Text>
        </Box>
      </Box>
      <Box paddingX={1} height={1} flexShrink={0} overflow="hidden">
        <Text color={DETAIL_META_COLOR} wrap="truncate-end">
          {workflow.kind === "static"
            ? "Static workflow · state-machine policy · role-scoped"
            : "Dynamic workflow · acceptEdits · inherited allowlist"}
          {` · ${workflow.agentDone}/${workflow.agentTotal} agents · `}
          <Text color={statusColor(workflow.status)}>{workflow.status}</Text>
        </Text>
      </Box>
      <WorkflowPanelDivider width={width} />
      <Box flexDirection="row" paddingX={1} height={detailHeight} flexShrink={0} overflow="hidden">
        <Box width="42%" height={detailHeight} flexDirection="column" flexShrink={0} paddingRight={1} overflow="hidden">
          <Text color={DETAIL_RUNNING_COLOR} bold>
            Agents / Phases <Text color={DETAIL_MUTED_COLOR}>· {phaseCount} phases</Text>
          </Text>
          {agents.length > detailHeight - 1 ? (
            <ScrollBox
              ref={leftScrollRef}
              width="100%"
              height={Math.max(1, detailHeight - 1)}
              flexShrink={0}
              flexDirection="column"
            >
              {agentRows}
            </ScrollBox>
          ) : (
            agentRows
          )}
        </Box>
        <Box height={detailHeight} flexShrink={0} overflow="hidden">
          <Text color={DETAIL_MUTED_COLOR}>{Array.from({ length: detailHeight }, () => "│").join("\n")}</Text>
        </Box>
        <Box flexGrow={1} flexShrink={1} height={detailHeight} flexDirection="column" paddingLeft={1} overflow="hidden">
          <ScrollBox
            ref={scrollRef}
            width="100%"
            height={Math.max(3, detailHeight - 1)}
            flexShrink={0}
            flexDirection="column"
          >
            {agent ? (
              <Box flexDirection="column" paddingRight={1} flexShrink={0}>
                <Box height={1} flexShrink={0} justifyContent="space-between">
                  <Text color={DETAIL_RUNNING_COLOR} bold wrap="truncate-end">
                    {agent.label}
                  </Text>
                  <Text color={detailStatusColor(agent.status)}>
                    {agent.status}
                    <Text color={DETAIL_MUTED_COLOR}> · {formatDuration(agentElapsed)}</Text>
                  </Text>
                </Box>
                <Box flexDirection="row" flexWrap="wrap" flexShrink={0}>
                  <Text color={DETAIL_META_COLOR}>{agent.role}</Text>
                  <Text color={DETAIL_MUTED_COLOR}> · </Text>
                  <Text color={detailStatusColor(agent.status)}>{agent.status}</Text>
                  {agent.tokenCount !== undefined ? (
                    <>
                      <Text color={DETAIL_MUTED_COLOR}> · </Text>
                      <Text color={DETAIL_META_COLOR}>{formatTokens(agent.tokenCount)} tok</Text>
                    </>
                  ) : null}
                  {agent.toolCount !== undefined ? (
                    <>
                      <Text color={DETAIL_MUTED_COLOR}> · </Text>
                      <Text color={DETAIL_META_COLOR}>{agent.toolCount} tool calls</Text>
                    </>
                  ) : null}
                </Box>
                <WorkflowDetailSection title="Task" dividerWidth={sectionWidth}>
                  <Text>{agent.task}</Text>
                </WorkflowDetailSection>
                <WorkflowDetailSection
                  title="Result"
                  dividerWidth={sectionWidth}
                  scrollRef={resultScrollRef}
                  maxHeight={listHeight}
                >
                  <WorkflowResultList value={agent.result ?? statusResult(agent.state)} status={agent.status} />
                </WorkflowDetailSection>
                <WorkflowDetailSection
                  title="Activity"
                  dividerWidth={sectionWidth}
                  scrollRef={activityScrollRef}
                  maxHeight={listHeight}
                >
                  <WorkflowActivityList activities={agent.activities} agentFinishedAt={agent.finishedAt} />
                </WorkflowDetailSection>
                {permission ? (
                  <WorkflowDetailSection title="Permission" dividerWidth={sectionWidth}>
                    <Text color="warning">{permission}</Text>
                  </WorkflowDetailSection>
                ) : null}
              </Box>
            ) : (
              <Text color={DETAIL_MUTED_COLOR}>Select an Agent to inspect its summary.</Text>
            )}
          </ScrollBox>
          <WorkflowDetailScrollIndicator scrollRef={scrollRef} contentKey={agent?.id ?? ""} />
        </Box>
      </Box>
    </Box>
  )
}

function workflowItems(
  coordinator: CoordinatorState | undefined,
  dynamic: DynamicWorkflowRun[],
  permissionRunIDs: Set<string>,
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
    const status = staticStatus(run.execution.status)
    if (!["running", "paused", "permission"].includes(status)) return []
    const agents = staticWorkflowAgents(run, sessions, messages, sessionStatus).map((agent) =>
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
        dynamic: run,
      }
    }),
  ]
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
      task: task?.title ?? metrics.task ?? `${job.role} Agent for ${job.taskID}`,
      result: readableAgentResult(
        metrics.error ?? metrics.result ?? task?.reviewReport ?? task?.blockedReason ?? statusResult(job.status),
      ),
      activities: metrics.activities.length
        ? metrics.activities
        : [
            {
              label: `${job.role} · ${job.status}`,
              status,
              startedAt: job.startedAt === undefined ? undefined : numberValue(job.startedAt),
              finishedAt: job.finishedAt === undefined ? undefined : numberValue(job.finishedAt),
            },
          ],
      tokenCount: metrics.tokenCount,
      toolCount: metrics.toolCount,
      sessionId: job.id,
      startedAt: job.startedAt === undefined ? undefined : numberValue(job.startedAt),
      finishedAt: job.finishedAt === undefined ? undefined : numberValue(job.finishedAt),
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
    task: metrics.task ?? (sessionLabel(session.title) || `${metadata?.role ?? "Static Workflow"} activity`),
    result: readableAgentResult(metrics.error ?? metrics.result ?? statusResult(status)),
    activities: metrics.activities,
    tokenCount: metrics.tokenCount,
    toolCount: metrics.toolCount,
    sessionId: session.id,
    startedAt: session.time.created,
    finishedAt: status === "running" ? undefined : session.time.updated,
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
    task: metrics?.task ?? agent.label ?? `Dynamic Workflow Agent ${agent.id + 1}`,
    result: readableAgentResult(metrics?.error ?? metrics?.result ?? statusResult(status)),
    activities: metrics?.activities.length
      ? metrics.activities
      : agent.toolCount
        ? [{ label: `${agent.toolCount} tool calls`, status }]
        : [],
    tokenCount: metrics?.tokenCount || agent.tokenCount,
    toolCount: metrics?.toolCount ?? agent.toolCount,
    sessionId: sessionID,
    startedAt: session?.time.created,
    finishedAt: session && status !== "running" ? session.time.updated : undefined,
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
    task: metrics.task ?? (sessionLabel(session.title) || `Dynamic Workflow Agent ${index + 1}`),
    result: readableAgentResult(metrics.error ?? metrics.result ?? statusResult(status)),
    activities: metrics.activities,
    tokenCount: metrics.tokenCount,
    toolCount: metrics.toolCount,
    sessionId: session.id,
    startedAt: session.time.created,
    finishedAt: status === "running" ? undefined : session.time.updated,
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
  const list = messages[sessionID] ?? []
  const assistants = list.filter(
    (message): message is MessageBundle & { info: Extract<Message, { role: "assistant" }> } =>
      message.info.role === "assistant",
  )
  const lastAssistant = assistants.at(-1)
  const tools = list
    .flatMap((message) => message.parts)
    .filter((part): part is Extract<Part, { type: "tool" }> => part.type === "tool" && part.tool !== "todowrite")
  const task = list
    .filter((message) => message.info.role === "user")
    .flatMap((message) => message.parts)
    .flatMap((part) => {
      if (part.type !== "text" || !part.text.trim() || parseProgrammaticOutput(part.text)) return []
      const summary = taskSummary(part.text)
      return summary ? [summary] : []
    })
    .at(0)
  const results = assistants
    .flatMap((message) => message.parts)
    .flatMap((part) => {
      if (part.type !== "text" || part.synthetic || !part.text.trim()) return []
      return readableAgentResult(part.text).split("\n")
    })
    .filter((result, index, all) => result && all.indexOf(result) === index)
  return {
    hasAssistant: Boolean(lastAssistant),
    error:
      lastAssistant?.info.role === "assistant" && lastAssistant.info.error
        ? "message" in lastAssistant.info.error.data && typeof lastAssistant.info.error.data.message === "string"
          ? lastAssistant.info.error.data.message
          : lastAssistant.info.error.name
        : undefined,
    tokenCount: lastAssistant
      ? lastAssistant.info.tokens.input +
        lastAssistant.info.tokens.output +
        lastAssistant.info.tokens.reasoning +
        lastAssistant.info.tokens.cache.read
      : 0,
    toolCount: tools.length,
    task,
    result: results.length > 0 ? results.join("\n") : undefined,
    activities: workflowActivities(tools),
  }
}

function workflowActivities(tools: Extract<Part, { type: "tool" }>[]) {
  return tools.reduce<WorkflowActivity[]>((activities, tool) => {
    const title = "title" in tool.state && typeof tool.state.title === "string" ? tool.state.title : undefined
    const label = workflowActivityLabel(tool.tool, title)
    const status =
      tool.state.status === "completed" ? "completed" : tool.state.status === "error" ? "failed" : "running"
    const startedAt = "time" in tool.state ? tool.state.time.start : undefined
    const finishedAt =
      tool.state.status === "completed" || tool.state.status === "error" ? tool.state.time.end : undefined
    const existing = activities.find((activity) => activity.label === label)
    if (!existing) return [...activities, { label, status, count: 1, startedAt, finishedAt }]
    return activities.map((activity) => {
      if (activity.label !== label) return activity
      return {
        ...activity,
        status:
          activity.status === "running" || status === "running"
            ? "running"
            : activity.status === "failed" || status === "failed"
              ? "failed"
              : "completed",
        count: (activity.count ?? 1) + 1,
        startedAt:
          activity.startedAt === undefined
            ? startedAt
            : startedAt === undefined
              ? activity.startedAt
              : Math.min(activity.startedAt, startedAt),
        finishedAt:
          activity.finishedAt === undefined
            ? finishedAt
            : finishedAt === undefined
              ? activity.finishedAt
              : Math.max(activity.finishedAt, finishedAt),
      }
    })
  }, [])
}

function workflowActivityLabel(tool: string, title: string | undefined) {
  if ((tool === "task" || tool === "workflow") && title) return compactSummary(title)
  if (["read", "list"].includes(tool)) return "Read files"
  if (["edit", "write", "apply_patch"].includes(tool)) return "Edit files"
  if (["glob", "grep"].includes(tool)) return "Search project"
  if (["bash", "shell"].includes(tool)) return "Run commands"
  if (["websearch", "web_search"].includes(tool)) return "Search web"
  if (["webfetch", "web_fetch"].includes(tool)) return "Fetch web content"
  if (tool === "coordinator_planning" || tool === "coordinator_graph") return "Plan Static Workflow"
  if (tool === "coordinator_review_verdict") return "Review task result"
  if (tool === "coordinator_context_fetch") return "Load execution context"
  if (tool === "coordinator_status") return "Check Workflow status"
  if (tool === "coordinator_listen") return "Wait for Agent progress"
  return tool
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ")
}

function compactSummary(value: string) {
  const text = value.replace(/\s+/g, " ").trim()
  return text.length <= 160 ? text : `${text.slice(0, 159)}…`
}

function taskSummary(value: string) {
  const text = value.replace(/<!--[\s\S]*?-->/g, "").trim()
  if (!text || /^(?:<task\b|<coordinator-event\b|[\[{])/.test(text)) return
  const heading = text.match(/^#{1,6}\s+(?:生产任务|任务|Task)\s*[:：]\s*(.+)$/im)?.[1]
  if (heading) return compactSummary(heading)
  const paragraph = text
    .split(/\r?\n\s*\r?\n/)
    .map((part) => part.replace(/^#{1,6}\s+/, "").trim())
    .find(
      (part) => part && !/^(?:执行实例产物根目录|本任务的\s+plan|路径基准合同|已失败的尝试|本轮硬性要求)/.test(part),
    )
  return paragraph ? compactSummary(paragraph) : undefined
}

function readableAgentResult(value: string) {
  const output = parseProgrammaticOutput(value)
  const text = (output?.body ?? value)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(
      /^#{1,6}\s+(?:(?:Internal|Full|Detailed)\s+(?:report|result|output)|(?:内部|完整|详细)(?:报告|结果|输出))\s*$[\s\S]*/gim,
      " ",
    )
    .trim()
  if (/^[\[{]/.test(text) || /^<(?:task|coordinator-event)\b/.test(text)) {
    return "Structured result is available in Agent detail."
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/^(?:✓|○|×|■|·)\s*/, "")
        .replace(/\*\*/g, "")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/^(?:摘要|总结|结果|结论|Summary|Result|Outcome)\s*[:：]\s*/i, "")
        .trim(),
    )
    .filter(
      (line) =>
        line &&
        !/^(?:摘要|总结|结果|结论|验证|产物(?:文件)?清单|Summary|Result|Outcome|Files?|Activity|Task|Error|Next)[:：]?$/i.test(
          line,
        ) &&
        !/^(?:任务|工作|审查)?(?:已)?完成[。.!]?$|^(?:PASS|通过)[。.!]?$/i.test(line) &&
        !/^[\[\]{}<>$]/.test(line) &&
        !/^(?:const|let|var|function|class|import|export|if|for|while|return|throw|try|catch)\b/.test(line) &&
        !/^[A-Za-z]:\\/.test(line),
    )
  if (lines.length === 0) return "Result is available in Agent detail."
  return [...new Set(lines.map(compactSummary))].join("\n")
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

function summary(items: WorkflowItem[]) {
  const running = items.filter((item) => item.status === "running").length
  const waiting = items.filter((item) => item.status === "permission").length
  const paused = items.filter((item) => item.status === "paused").length
  return [
    ...(running > 0 ? [String(running) + " running"] : []),
    ...(waiting > 0 ? [String(waiting) + " waiting"] : []),
    ...(paused > 0 ? [String(paused) + " paused"] : []),
  ].join(" · ")
}

function staticStatus(status: string): WorkflowStatus {
  if (status === "paused") return "paused"
  if (["active", "pausing"].includes(status)) return "running"
  if (["completed", "succeeded"].includes(status)) return "completed"
  if (["failed", "blocked"].includes(status)) return "failed"
  return "stopped"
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
  if (status === "awaiting_approval") return "permission"
  return "running"
}

function statusGlyph(status: WorkflowStatus) {
  return WORKFLOW_STATUS_GLYPH[status]
}

function statusColor(status: WorkflowStatus) {
  return WORKFLOW_STATUS_COLOR[status]
}

function statusResult(status: string) {
  if (["completed", "done"].includes(status)) return "Completed successfully."
  if (["failed", "blocked", "error", "orphaned"].includes(status)) return "The Agent did not complete successfully."
  if (["cancelled", "killed", "superseded"].includes(status)) return "Stopped by the user."
  if (status === "awaiting_approval") return "Waiting for approval."
  if (status === "running") return "Agent is running."
  return "Waiting to run."
}

function formatTokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

function numberValue(value: number | string) {
  if (typeof value === "number") return value
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : Date.now()
}

function scrollWorkflowDetail(handle: ScrollBoxHandle | null, delta: number) {
  if (!handle) return
  const max = Math.max(0, handle.getScrollHeight() - handle.getViewportHeight())
  handle.scrollTo(Math.max(0, Math.min(max, handle.getScrollTop() + handle.getPendingDelta() + delta)))
}

export function workflowWheelTarget(
  regions: Array<Pick<ScrollBoxHandle, "containsPoint"> | null>,
  col: number,
  row: number,
) {
  return regions.findIndex((region) => region?.containsPoint(col, row))
}

function WorkflowDetailSection({
  title,
  children,
  dividerWidth,
  scrollRef,
  maxHeight,
}: {
  title: string
  children: React.ReactNode
  dividerWidth: number
  scrollRef?: React.RefObject<ScrollBoxHandle | null>
  maxHeight?: number
}) {
  const lineWidth = Math.max(1, dividerWidth - stringWidth(title) - 1)
  return (
    <Box marginTop={1} flexDirection="column" flexShrink={0}>
      <Box height={1} flexShrink={0} overflow="hidden">
        <Text color={DETAIL_RUNNING_COLOR} bold>
          {title}{" "}
        </Text>
        <Text color={DETAIL_MUTED_COLOR}>{"─".repeat(lineWidth)}</Text>
      </Box>
      {scrollRef && maxHeight ? (
        <>
          <ScrollBox ref={scrollRef} width="100%" maxHeight={maxHeight} flexShrink={0} flexDirection="column">
            {children}
          </ScrollBox>
          <WorkflowDetailScrollIndicator scrollRef={scrollRef} contentKey={title} />
        </>
      ) : (
        children
      )}
    </Box>
  )
}

function WorkflowPanelDivider({ width }: { width: number }) {
  return (
    <Box height={1} flexShrink={0} overflow="hidden">
      <Text color={DETAIL_MUTED_COLOR}>{"─".repeat(Math.max(1, width - 2))}</Text>
    </Box>
  )
}

function WorkflowResultList({ value, status }: { value: string; status: WorkflowStatus }) {
  const lines = value
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*]\s+/, "")
        .replace(/^\d+\.\s+/, "")
        .replace(/\*\*/g, "")
        .replace(/`([^`]+)`/g, "$1"),
    )
    .filter((line) => line && !line.startsWith("```"))
  return (
    <Box flexDirection="column">
      {(lines.length ? lines : ["—"]).map((line, index) => {
        const marker = line.match(/^(✓|○|×|■|·)\s*/)
        return (
          <Box key={`${index}:${line}`} flexDirection="row" flexShrink={0}>
            <Text color={resultStatusColor(status)}>{marker?.[1] ?? resultGlyph(status)} </Text>
            <Text>{marker ? line.slice(marker[0].length) : line}</Text>
          </Box>
        )
      })}
    </Box>
  )
}

function WorkflowActivityList({
  activities,
  agentFinishedAt,
}: {
  activities: WorkflowActivity[]
  agentFinishedAt?: number
}) {
  if (activities.length === 0) return <Text color={DETAIL_MUTED_COLOR}>—</Text>
  return (
    <Box flexDirection="column">
      {activities.map((activity, index) => {
        const endedAt = activity.status === "running" ? Date.now() : (activity.finishedAt ?? agentFinishedAt)
        return (
          <Box key={`${index}:${activity.label}`} width="100%" flexShrink={0} justifyContent="space-between">
            <Box flexGrow={1} flexShrink={1} overflow="hidden">
              <Text color={activityStatusColor(activity.status)}>{activityGlyph(activity.status)} </Text>
              {activity.startedAt === undefined ? null : (
                <Text color={DETAIL_MUTED_COLOR}>{formatClockTime(activity.startedAt)} </Text>
              )}
              <Text wrap="truncate-end">
                {activity.label}
                {(activity.count ?? 1) > 1 ? ` × ${activity.count}` : ""}
              </Text>
            </Box>
            <Text color={DETAIL_MUTED_COLOR}>
              {" "}
              {activity.startedAt === undefined || endedAt === undefined
                ? "--:--"
                : formatActivityDuration(endedAt - activity.startedAt)}
            </Text>
          </Box>
        )
      })}
    </Box>
  )
}

function WorkflowDetailScrollIndicator({
  scrollRef,
  contentKey,
}: {
  scrollRef: React.RefObject<ScrollBoxHandle | null>
  contentKey: string
}) {
  const subscribe = React.useCallback(
    (listener: () => void) => scrollRef.current?.subscribe(listener) ?? (() => {}),
    [scrollRef, contentKey],
  )
  const snapshot = React.useCallback(() => {
    const handle = scrollRef.current
    if (!handle) return ""
    const max = Math.max(0, handle.getScrollHeight() - handle.getViewportHeight())
    const top = Math.max(0, Math.min(max, handle.getScrollTop() + handle.getPendingDelta()))
    if (top > 0 && top < max) return "↑↓ more"
    if (top > 0) return "↑ more"
    if (top < max) return "↓ more"
    return ""
  }, [scrollRef, contentKey])
  const indicator = React.useSyncExternalStore(subscribe, snapshot, () => "")
  return (
    <Box height={1} flexShrink={0}>
      <Text color={DETAIL_MUTED_COLOR}>{indicator}</Text>
    </Box>
  )
}

function WorkflowDetailFooter() {
  return (
    <Text>
      <Text color={DETAIL_META_COLOR}>↑/↓</Text>
      <Text color={DETAIL_MUTED_COLOR}> agent · </Text>
      <Text color={DETAIL_META_COLOR}>Enter</Text>
      <Text color={DETAIL_MUTED_COLOR}> detail · </Text>
      <Text color={DETAIL_META_COLOR}>j/k</Text>
      <Text color={DETAIL_MUTED_COLOR}> scroll · </Text>
      <Text color={DETAIL_META_COLOR}>x</Text>
      <Text color={DETAIL_MUTED_COLOR}> stop · </Text>
      <Text color={DETAIL_META_COLOR}>←</Text>
      <Text color={DETAIL_MUTED_COLOR}> back</Text>
    </Text>
  )
}

function resultGlyph(status: WorkflowStatus) {
  if (status === "completed") return "✓"
  if (status === "failed") return "×"
  if (status === "stopped") return "■"
  return "○"
}

function activityGlyph(status: WorkflowStatus) {
  if (status === "completed") return "·"
  if (status === "failed") return "×"
  if (status === "stopped") return "■"
  return "○"
}

function formatClockTime(value: number) {
  const date = new Date(value)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":")
}

function formatActivityDuration(milliseconds: number) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function detailStatusColor(status: WorkflowStatus) {
  if (status === "completed") return DETAIL_COMPLETED_COLOR
  if (status === "running") return DETAIL_RUNNING_COLOR
  if (status === "failed") return DETAIL_FAILED_COLOR
  return DETAIL_META_COLOR
}

function resultStatusColor(status: WorkflowStatus) {
  if (status === "failed") return DETAIL_FAILED_COLOR
  return DETAIL_META_COLOR
}

function activityStatusColor(status: WorkflowStatus) {
  if (status === "completed") return DETAIL_RUNNING_COLOR
  if (status === "failed") return DETAIL_FAILED_COLOR
  return DETAIL_META_COLOR
}
