import { useSyncExternalStore } from "react"

export type QueuePriority = "now" | "next" | "later"

export type QueuedCommand = {
  id: number
  value: string
  mode: "prompt" | "bash" | "task-notification"
  priority: QueuePriority
  isMeta?: boolean
}

const commands: QueuedCommand[] = []
let nextID = 1
let snapshot: readonly QueuedCommand[] = Object.freeze([])
const listeners = new Set<() => void>()

const priorityOrder: Record<QueuePriority, number> = { now: 0, next: 1, later: 2 }

function notify() {
  snapshot = Object.freeze([...commands])
  for (const listener of listeners) listener()
}

export function subscribeToCommandQueue(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getCommandQueueSnapshot() {
  return snapshot
}

export function useCommandQueue() {
  return useSyncExternalStore(subscribeToCommandQueue, getCommandQueueSnapshot, getCommandQueueSnapshot)
}

export function enqueue(command: Omit<QueuedCommand, "id">) {
  commands.push({ ...command, id: nextID++ })
  notify()
}

export function dequeue(filter?: (command: QueuedCommand) => boolean) {
  let selected = -1
  let selectedPriority = Infinity
  commands.forEach((command, index) => {
    if (filter && !filter(command)) return
    const priority = priorityOrder[command.priority]
    if (priority < selectedPriority) {
      selected = index
      selectedPriority = priority
    }
  })
  if (selected < 0) return undefined
  const [command] = commands.splice(selected, 1)
  notify()
  return command
}

export function removeByFilter(filter: (command: QueuedCommand) => boolean) {
  const removed = commands.filter(filter)
  if (removed.length === 0) return removed
  const remaining = commands.filter((command) => !filter(command))
  commands.splice(0, commands.length, ...remaining)
  notify()
  return removed
}

export function clearCommandQueue() {
  if (commands.length === 0) return
  commands.splice(0, commands.length)
  notify()
}

export function isQueuedCommandEditable(command: QueuedCommand) {
  return command.mode !== "task-notification" && !command.isMeta
}

export function isQueuedCommandVisible(command: QueuedCommand) {
  return !command.isMeta || command.mode === "task-notification"
}

export function popAllEditable(currentInput: string, currentCursorOffset: number) {
  const editable = commands.filter(isQueuedCommandEditable)
  if (editable.length === 0) return undefined
  const text = [...editable.map((command) => command.value), currentInput].filter(Boolean).join("\n")
  const cursorOffset = editable.map((command) => command.value).join("\n").length + (currentInput ? 1 : 0) + currentCursorOffset
  removeByFilter(isQueuedCommandEditable)
  return { text, cursorOffset }
}

export function resetCommandQueue() {
  commands.splice(0, commands.length)
  snapshot = Object.freeze([])
}
