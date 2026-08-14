import {
  Box,
  Byline,
  Dialog,
  KeyboardShortcutHint,
  ScrollBox,
  Text,
  useInput,
  useTerminalSize,
} from "@anthropic/ink"
import figures from "figures"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { Transcript } from "../transcript"
import { BackgroundTaskLine, TaskStatusText } from "./BackgroundTask"
import { DreamDetailDialog } from "./DreamDetailDialog"
import type { BackgroundTask, LocalAgentTask, LocalDreamTask, LocalWorkflowTask } from "./types"

type ViewState = { mode: "list" } | { mode: "detail"; itemID: string }

export function BackgroundTasksDialog({
  tasks,
  onDone,
  onLoadAgent,
  onStopAgent,
  onStopWorkflow,
  onStopDream,
  onOpenWorkflow,
  initialDetailTaskID,
}: {
  tasks: BackgroundTask[]
  onDone: () => void
  onLoadAgent: (sessionID: string) => void
  onStopAgent: (task: LocalAgentTask) => void
  onStopWorkflow: (task: LocalWorkflowTask) => void
  onStopDream: (task: LocalDreamTask) => void
  onOpenWorkflow: (task: LocalWorkflowTask) => void
  initialDetailTaskID?: string
}) {
  const skippedListOnMount = useRef(false)
  const sorted = useMemo(
    () => tasks.toSorted((left, right) => {
      if (left.status === "running" && right.status !== "running") return -1
      if (left.status !== "running" && right.status === "running") return 1
      return right.startTime - left.startTime
    }),
    [tasks],
  )
  const agents = sorted.filter((task): task is LocalAgentTask => task.type === "local_agent")
  const workflows = sorted.filter((task): task is LocalWorkflowTask => task.type === "local_workflow")
  const dreams = sorted.filter((task): task is LocalDreamTask => task.type === "dream")
  const selectableTasks = [...agents, ...workflows, ...dreams]
  const [viewState, setViewState] = useState<ViewState>(() => {
    if (initialDetailTaskID) {
      skippedListOnMount.current = true
      return { mode: "detail", itemID: initialDetailTaskID }
    }
    if (tasks.length === 1 && tasks[0]?.type !== "local_workflow") {
      skippedListOnMount.current = true
      return { mode: "detail", itemID: tasks[0]!.id }
    }
    return { mode: "list" }
  })
  const [selectedIndex, setSelectedIndex] = useState(0)
  const currentSelection = selectableTasks[selectedIndex]
  const selectedTask = viewState.mode === "detail" ? tasks.find((task) => task.id === viewState.itemID) : undefined

  const goBackToList = () => {
    if (skippedListOnMount.current && selectableTasks.length <= 1) {
      onDone()
      return
    }
    skippedListOnMount.current = false
    setViewState({ mode: "list" })
  }

  useEffect(() => {
    if (selectedIndex >= selectableTasks.length && selectableTasks.length > 0) {
      setSelectedIndex(selectableTasks.length - 1)
    }
    if (viewState.mode !== "detail") return
    if (tasks.some((task) => task.id === viewState.itemID)) return
    if (skippedListOnMount.current) {
      onDone()
      return
    }
    setViewState({ mode: "list" })
  }, [onDone, selectableTasks.length, selectedIndex, tasks, viewState])

  useEffect(() => {
    if (selectedTask?.type === "local_agent") onLoadAgent(selectedTask.id)
  }, [onLoadAgent, selectedTask])

  useInput((input, key, event) => {
    if (viewState.mode === "detail") {
      if (key.leftArrow || key.escape) {
        event.stopImmediatePropagation()
        goBackToList()
        return
      }
      if (input === "x" && selectedTask && canStop(selectedTask)) {
        event.stopImmediatePropagation()
        stopTask(selectedTask, onStopAgent, onStopWorkflow, onStopDream)
        return
      }
      if ((key.return || input === " ") && selectedTask?.type === "local_agent") {
        event.stopImmediatePropagation()
        onDone()
      }
      return
    }
    if (key.upArrow) {
      event.stopImmediatePropagation()
      setSelectedIndex((value) => Math.max(0, value - 1))
      return
    }
    if (key.downArrow) {
      event.stopImmediatePropagation()
      setSelectedIndex((value) => Math.min(selectableTasks.length - 1, value + 1))
      return
    }
    if (key.return && currentSelection) {
      event.stopImmediatePropagation()
      if (currentSelection.type === "local_workflow") {
        onOpenWorkflow(currentSelection)
        return
      }
      setViewState({ mode: "detail", itemID: currentSelection.id })
      return
    }
    if (input === "x" && currentSelection && canStop(currentSelection)) {
      event.stopImmediatePropagation()
      stopTask(currentSelection, onStopAgent, onStopWorkflow, onStopDream)
      return
    }
    if (key.leftArrow || key.escape) {
      event.stopImmediatePropagation()
      onDone()
    }
  })

  if (selectedTask?.type === "local_agent") {
    return (
      <AgentDetail
        task={selectedTask}
        onDone={onDone}
        onBack={goBackToList}
        onStop={canStop(selectedTask) ? () => onStopAgent(selectedTask) : undefined}
      />
    )
  }
  if (selectedTask?.type === "local_workflow") {
    return (
      <WorkflowDetail
        task={selectedTask}
        onBack={goBackToList}
        onStop={canStop(selectedTask) ? () => onStopWorkflow(selectedTask) : undefined}
      />
    )
  }
  if (selectedTask?.type === "dream") {
    return (
      <DreamDetailDialog
        task={selectedTask}
        onDone={onDone}
        onBack={goBackToList}
        onKill={selectedTask.status === "running" ? () => onStopDream(selectedTask) : undefined}
      />
    )
  }

  const runningAgents = agents.filter((task) => task.status === "running").length
  const runningWorkflows = workflows.filter((task) => task.status === "running").length
  const pausedWorkflows = workflows.filter((task) => task.status === "paused").length
  const waitingWorkflows = workflows.filter((task) => task.status === "permission").length
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus>
      <Dialog
        title="Background tasks"
        subtitle={
          <Text dimColor>
            {[
              runningAgents > 0 ? `${runningAgents} active ${runningAgents === 1 ? "agent" : "agents"}` : "",
              runningWorkflows > 0 ? `${runningWorkflows} active ${runningWorkflows === 1 ? "workflow" : "workflows"}` : "",
              pausedWorkflows > 0 ? `${pausedWorkflows} paused ${pausedWorkflows === 1 ? "workflow" : "workflows"}` : "",
              waitingWorkflows > 0 ? `${waitingWorkflows} waiting ${waitingWorkflows === 1 ? "workflow" : "workflows"}` : "",
            ].filter(Boolean).join(" · ")}
          </Text>
        }
        onCancel={onDone}
        color="background"
        inputGuide={() => (
          <Byline>
            <KeyboardShortcutHint key="select" shortcut="↑/↓" action="select" />
            <KeyboardShortcutHint key="view" shortcut="Enter" action="view" />
            {currentSelection && canStop(currentSelection) ? <KeyboardShortcutHint key="stop" shortcut="x" action="stop" /> : null}
            <KeyboardShortcutHint key="close" shortcut="←/Esc" action="close" />
          </Byline>
        )}
      >
        {selectableTasks.length === 0 ? (
          <Text dimColor>No tasks currently running</Text>
        ) : (
          <Box flexDirection="column">
            {agents.length > 0 ? (
              <TaskGroup title="Local agents" tasks={agents} selectedID={currentSelection?.id} />
            ) : null}
            {workflows.length > 0 ? (
              <Box marginTop={agents.length > 0 ? 1 : 0}>
                <TaskGroup title="Workflows" tasks={workflows} selectedID={currentSelection?.id} />
              </Box>
            ) : null}
            {dreams.length > 0 ? (
              <Box marginTop={agents.length > 0 || workflows.length > 0 ? 1 : 0} flexDirection="column">
                {dreams.map((task) => <TaskItem key={task.id} task={task} selected={task.id === currentSelection?.id} />)}
              </Box>
            ) : null}
          </Box>
        )}
      </Dialog>
    </Box>
  )
}

function TaskGroup({ title, tasks, selectedID }: { title: string; tasks: BackgroundTask[]; selectedID?: string }) {
  return (
    <Box flexDirection="column">
      <Text dimColor><Text bold>{"  "}{title}</Text> ({tasks.length})</Text>
      {tasks.map((task) => <TaskItem key={task.id} task={task} selected={task.id === selectedID} />)}
    </Box>
  )
}

function TaskItem({ task, selected }: { task: BackgroundTask; selected: boolean }) {
  const { columns } = useTerminalSize()
  return (
    <Box>
      <Text>{selected ? figures.pointer + " " : "  "}</Text>
      <Text color={selected ? "suggestion" : undefined}>
        <BackgroundTaskLine task={task} maxActivityWidth={Math.max(30, columns - 26)} />
      </Text>
    </Box>
  )
}

function AgentDetail({
  task,
  onDone,
  onBack,
  onStop,
}: {
  task: LocalAgentTask
  onDone: () => void
  onBack: () => void
  onStop?: () => void
}) {
  const { rows } = useTerminalSize()
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus>
      <Dialog
        title={<Text>{task.name ?? "agent"} › {task.description}</Text>}
        subtitle={
          <Text>
            <TaskStatusText status={task.status} label={task.status === "completed" ? "Completed" : undefined} />
            <Text dimColor> · {formatDuration((task.endTime ?? Date.now()) - task.startTime)}
              {task.tokenCount ? ` · ${formatNumber(task.tokenCount)} tokens` : ""}
            </Text>
          </Text>
        }
        onCancel={onDone}
        color="background"
        inputGuide={() => (
          <Byline>
            <KeyboardShortcutHint key="back" shortcut="←" action="go back" />
            <KeyboardShortcutHint key="close" shortcut="Esc/Enter/Space" action="close" />
            {onStop ? <KeyboardShortcutHint key="stop" shortcut="x" action="stop" /> : null}
          </Byline>
        )}
      >
        <ScrollBox height={Math.max(8, rows - 10)} flexDirection="column" stickyScroll>
          <Transcript expanded={false} sessionID={task.id} />
          {task.error ? <Text color="error">{task.error}</Text> : null}
        </ScrollBox>
      </Dialog>
    </Box>
  )
}

function WorkflowDetail({ task, onBack, onStop }: { task: LocalWorkflowTask; onBack: () => void; onStop?: () => void }) {
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus>
      <Dialog
        title={task.workflowName}
        subtitle={<Text dimColor>{task.status}{task.summary ? ` · ${task.summary}` : ""}</Text>}
        onCancel={onBack}
        inputGuide={() => (
          <Byline>
            <KeyboardShortcutHint key="back" shortcut="←" action="go back" />
            <KeyboardShortcutHint key="close" shortcut="Esc" action="close" />
            {onStop ? <KeyboardShortcutHint key="stop" shortcut="x" action="stop" /> : null}
          </Byline>
        )}
      >
        <Box flexDirection="column">
          {task.error ? <Text color="error">{task.error}</Text> : null}
          <Text color="subtle">Use /workflow to view phase and agent progress</Text>
        </Box>
      </Dialog>
    </Box>
  )
}

function canStop(task: BackgroundTask) {
  return task.status === "running" || task.status === "paused" || task.status === "permission"
}

function stopTask(
  task: BackgroundTask,
  onStopAgent: (task: LocalAgentTask) => void,
  onStopWorkflow: (task: LocalWorkflowTask) => void,
  onStopDream: (task: LocalDreamTask) => void,
) {
  if (task.type === "local_agent") {
    onStopAgent(task)
    return
  }
  if (task.type === "local_workflow") {
    onStopWorkflow(task)
    return
  }
  onStopDream(task)
}

function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function formatNumber(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}
