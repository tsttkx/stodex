import type { Todo } from "@opencode-ai/sdk/v2"
import type { TaskList } from "@opencode-ai/schema/task-list"
import React, { useEffect, useMemo, useRef } from "react"
import { TaskListV2 } from "../src-claude/components/TaskListV2"
import { useAppState, useSetAppState } from "../src-claude/state/AppState"
import type { AppState } from "../src-claude/state/AppStateStore"

export function useExpandedTaskView(): AppState["expandedView"] {
  return useAppState((state: AppState) => state.expandedView)
}

/** Claude useTasksV2's completion lifecycle, with filesystem reset routed through Stodex. */
export function useTaskListLifecycle(
  sessionID: string | undefined,
  snapshot: TaskList.Snapshot | undefined,
  todos: readonly Todo[] | undefined,
  clearCompleted: (sessionID: string, listID: string) => Promise<void>,
) {
  const setAppState = useSetAppState()
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const listID = snapshot?.listID

  // The always-mounted main view owns this timer, not each spinner instance.
  useEffect(() => () => {
    clearTimeout(hideTimer.current)
    hideTimer.current = undefined
  }, [sessionID, listID])

  useEffect(() => {
    if (!sessionID || !snapshot || snapshot.tasks.length === 0 || snapshot.tasks.some((task) => task.status !== "completed")) {
      clearTimeout(hideTimer.current)
      hideTimer.current = undefined
      return
    }
    if (hideTimer.current !== undefined) return
    hideTimer.current = setTimeout(() => {
      hideTimer.current = undefined
      // The server rechecks completion and list identity before resetting.
      void clearCompleted(sessionID, snapshot.listID)
    }, 5000)
    hideTimer.current.unref?.()
  }, [sessionID, snapshot, clearCompleted])

  const hidden = !snapshot?.tasks.length && !todos?.length
  useEffect(() => {
    if (!hidden) return
    setAppState((previous) => previous.expandedView === "tasks" ? { ...previous, expandedView: "none" } : previous)
  }, [hidden, setAppState])
}

const emptyTasks: ReadonlyArray<TaskList.Task> = []
const emptyTodos: Todo[] = []

/** Feed native Claude tasks and legacy todos into the original list UI. */
export function TodoList({ tasks = emptyTodos, nativeTasks = emptyTasks, isStandalone = false }: {
  tasks?: Todo[]
  nativeTasks?: ReadonlyArray<TaskList.Task>
  isStandalone?: boolean
}) {
  const items = useMemo(
    () => [
      ...nativeTasks.map((task) => ({ ...task, blocks: [...task.blocks], blockedBy: [...task.blockedBy] })),
      ...tasks.map((task, index) => ({
        id: nativeTasks.length > 0 ? `todo-${index + 1}` : String(index + 1),
        subject: task.content,
        description: task.content,
        status:
          task.status === "completed" || task.status === "cancelled"
            ? ("completed" as const)
            : task.status === "in_progress"
              ? ("in_progress" as const)
              : ("pending" as const),
        blocks: [],
        blockedBy: [],
      })),
    ],
    [tasks, nativeTasks],
  )
  return <TaskListV2 tasks={items} isStandalone={isStandalone} />
}
