import {
  Box,
  Byline,
  Dialog,
  KeyboardShortcutHint,
  Text,
  type KeyboardEvent,
  useKeybindings,
  useTerminalSize,
} from "@anthropic/ink"
import figures from "figures"
import React, { useEffect, useMemo, useRef, useState } from "react"
import { AsyncAgentDetailDialog } from "./AsyncAgentDetailDialog"
import { BackgroundTaskLine, TaskStatusText } from "./BackgroundTask"
import { DreamDetailDialog } from "./DreamDetailDialog"
import { ShellDetailDialog } from "./ShellDetailDialog"
import type { BackgroundTask, LocalAgentTask, LocalDreamTask, LocalWorkflowTask, LocalShellTask, ShellOutput } from "./types"

type ViewState = { mode: "list" } | { mode: "detail"; itemID: string }

export function BackgroundTasksDialog({
  tasks,
  onDone,
  onLoadAgent,
  onForegroundAgent,
  onStopAgent,
  onStopWorkflow,
  onStopDream,
  onOpenWorkflow,
  initialDetailTaskID,
  shells = [],
  onStopShell,
  readShellOutput,
}: {
  tasks: BackgroundTask[]
  onDone: () => void
  onLoadAgent: (sessionID: string) => void | (() => void)
  onForegroundAgent?: (sessionID: string) => void
  onStopAgent: (task: LocalAgentTask) => void
  onStopWorkflow: (task: LocalWorkflowTask) => void
  onStopDream: (task: LocalDreamTask) => void
  onOpenWorkflow: (task: LocalWorkflowTask) => void
  initialDetailTaskID?: string
  shells?: LocalShellTask[]
  onStopShell?: (task: LocalShellTask) => void
  readShellOutput?: (task: LocalShellTask, signal?: AbortSignal) => Promise<ShellOutput>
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
  const activeAgents = sorted.filter(
    (task): task is LocalAgentTask =>
      task.type === "local_agent" && ["running", "paused", "permission"].includes(task.status),
  )
  const completedAgents = sorted.filter(
    (task): task is LocalAgentTask => task.type === "local_agent" && task.status === "completed",
  )
  const finishedAgents = sorted.filter(
    (task): task is LocalAgentTask => task.type === "local_agent" && ["failed", "killed"].includes(task.status),
  )
  const agents = [...activeAgents, ...completedAgents, ...finishedAgents]
  const bashTasks = sorted.filter((task): task is LocalShellTask => task.type === "local_bash")
  const workflows = sorted.filter((task): task is LocalWorkflowTask => task.type === "local_workflow")
  const dreams = sorted.filter((task): task is LocalDreamTask => task.type === "dream")
  const selectableTasks = [...bashTasks, ...agents, ...workflows, ...dreams]
  const [viewState, setViewState] = useState<ViewState>(() => {
    if (initialDetailTaskID) {
      skippedListOnMount.current = true
      return { mode: "detail", itemID: initialDetailTaskID }
    }
    if (tasks.length === 1 && tasks[0]?.type !== "local_workflow" && tasks[0]?.status === "running") {
      skippedListOnMount.current = true
      return { mode: "detail", itemID: tasks[0]!.id }
    }
    return { mode: "list" }
  })
  const [selectedID, setSelectedID] = useState<string | undefined>(() => selectableTasks[0]?.id)
  const selectedIndex = Math.max(0, selectableTasks.findIndex((task) => task.id === selectedID))
  const currentSelection = selectableTasks[selectedIndex]
  const selectedTask = viewState.mode === "detail" ? [...tasks, ...shells].find((task) => task.id === viewState.itemID) : undefined

  const goBackToList = () => {
    if (skippedListOnMount.current && selectableTasks.length <= 1) {
      onDone()
      return
    }
    skippedListOnMount.current = false
    setViewState({ mode: "list" })
  }

  useEffect(() => {
    if (viewState.mode !== "detail") return
    if (tasks.some((task) => task.id === viewState.itemID) || shells.some((task) => task.id === viewState.itemID)) return
    if (skippedListOnMount.current) {
      onDone()
      return
    }
    setViewState({ mode: "list" })
  }, [onDone, tasks, shells, viewState])

  const moveSelection = (direction: number) => setSelectedID((id) => {
    const index = Math.max(0, selectableTasks.findIndex((task) => task.id === id))
    return selectableTasks[Math.max(0, Math.min(selectableTasks.length - 1, index + direction))]?.id
  })

  useEffect(() => {
    if (selectedTask?.type !== "local_agent") return
    const cleanup = onLoadAgent(selectedTask.id)
    if (typeof cleanup === "function") return cleanup
  }, [onLoadAgent, selectedTask?.type, selectedTask?.id])

  useKeybindings(
    {
      "confirm:previous": () => moveSelection(-1),
      "confirm:next": () => moveSelection(1),
      "confirm:yes": () => {
        if (!currentSelection) return
        if (currentSelection.type === "local_workflow") {
          onOpenWorkflow(currentSelection)
          return
        }
        setViewState({ mode: "detail", itemID: currentSelection.id })
      },
    },
    { context: "Confirmation", isActive: viewState.mode === "list" },
  )

  const handleKeyDown = (event: KeyboardEvent) => {
    if (viewState.mode !== "list") return
    if (event.key === "left") {
      event.preventDefault()
      onDone()
      return
    }
    if (event.key === "x" && currentSelection && canStop(currentSelection)) {
      event.preventDefault()
      stopTask(currentSelection, onStopAgent, onStopWorkflow, onStopDream, onStopShell)
    }
  }

  if (selectedTask?.type === "local_bash" && readShellOutput) {
    return <ShellDetailDialog key={selectedTask.id} shell={selectedTask} readOutput={readShellOutput} onDone={onDone} onBack={goBackToList} onKillShell={onStopShell && selectedTask.status === "running" ? () => onStopShell(selectedTask) : undefined} />
  }
  if (selectedTask?.type === "local_agent") {
    return (
      <AsyncAgentDetailDialog
        agent={selectedTask}
        onDone={onDone}
        onBack={goBackToList}
        onKillAgent={canStop(selectedTask) ? () => onStopAgent(selectedTask) : undefined}
        onForeground={onForegroundAgent ? () => onForegroundAgent(selectedTask.id) : undefined}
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
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
      <Dialog
        title="Background"
        subtitle={
          <Text dimColor>
            {[
              bashTasks.length > 0 ? `${bashTasks.length} active ${bashTasks.length === 1 ? "shell" : "shells"}` : "",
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
            <KeyboardShortcutHint key="close" shortcut="Esc" action="close" />
          </Byline>
        )}
      >
        {selectableTasks.length === 0 ? (
          <Text dimColor>No tasks currently running</Text>
        ) : (
          <Box flexDirection="column">
            {bashTasks.length > 0 ? (
              <Box flexDirection="column">
                {agents.length > 0 ? <Text dimColor><Text bold>{"  "}Shells</Text> ({bashTasks.length})</Text> : null}
                {bashTasks.map((task) => <TaskItem key={task.id} task={task} selected={task.id === currentSelection?.id} />)}
              </Box>
            ) : null}
            {activeAgents.length > 0 ? (
              <Box marginTop={bashTasks.length > 0 ? 1 : 0}><TaskGroup title="Local agents" tasks={activeAgents} selectedID={currentSelection?.id} /></Box>
            ) : null}
            {completedAgents.length > 0 ? (
              <Box marginTop={bashTasks.length > 0 || activeAgents.length > 0 ? 1 : 0}><TaskGroup title="Completed" tasks={completedAgents} selectedID={currentSelection?.id} /></Box>
            ) : null}
            {finishedAgents.length > 0 ? (
              <Box marginTop={bashTasks.length > 0 || activeAgents.length > 0 || completedAgents.length > 0 ? 1 : 0}><TaskGroup title="Finished" tasks={finishedAgents} selectedID={currentSelection?.id} /></Box>
            ) : null}
            {workflows.length > 0 ? (
              <Box marginTop={bashTasks.length > 0 || agents.length > 0 ? 1 : 0}>
                <WorkflowTaskGroups tasks={workflows} selectedID={currentSelection?.id} />
              </Box>
            ) : null}
            {dreams.length > 0 ? (
              <Box marginTop={bashTasks.length > 0 || agents.length > 0 || workflows.length > 0 ? 1 : 0} flexDirection="column">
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

function WorkflowTaskGroups({ tasks, selectedID }: { tasks: LocalWorkflowTask[]; selectedID?: string }) {
  const groups = [
    { title: "Static · user-defined workflow", tasks: tasks.filter((task) => task.workflowKind === "static") },
    { title: "Dynamic · model-generated workflow", tasks: tasks.filter((task) => task.workflowKind === "dynamic") },
  ].filter((group) => group.tasks.length > 0)
  return (
    <Box flexDirection="column">
      <Text dimColor><Text bold>{"  "}Workflows</Text> ({tasks.length})</Text>
      {groups.map((group) => (
        <Box key={group.title} flexDirection="column">
          <Text dimColor>{"  "}{group.title}</Text>
          {group.tasks.map((task) => <TaskItem key={task.id} task={task} selected={task.id === selectedID} />)}
        </Box>
      ))}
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

function WorkflowDetail({ task, onBack, onStop }: { task: LocalWorkflowTask; onBack: () => void; onStop?: () => void }) {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === "left") {
      event.preventDefault()
      onBack()
      return
    }
    if (event.key === "x" && onStop) {
      event.preventDefault()
      onStop()
    }
  }
  return (
    <Box flexDirection="column" tabIndex={0} autoFocus onKeyDown={handleKeyDown}>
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
  onStopShell?: (task: LocalShellTask) => void,
) {
  if (task.type === "local_bash") {
    onStopShell?.(task)
    return
  }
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
