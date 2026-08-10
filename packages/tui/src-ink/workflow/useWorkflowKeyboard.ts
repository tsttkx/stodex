import { useInput } from "@anthropic/ink"

export type FocusColumn = "phases" | "agents"
export type WorkflowKeyboardMode = "normal" | "confirm"

type KeyEvent = {
  tab?: boolean
  shift?: boolean
  escape?: boolean
  return?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  upArrow?: boolean
  downArrow?: boolean
}

export type WorkflowKeyAction =
  | "nextTab"
  | "prevTab"
  | "focusLeft"
  | "focusRight"
  | "moveUp"
  | "moveDown"
  | "killAgent"
  | "killWorkflow"
  | "resume"
  | "newRun"
  | "quit"
  | "confirmYes"
  | "confirmNo"

export function routeWorkflowKey(
  input: string,
  key: KeyEvent,
  mode: WorkflowKeyboardMode = "normal",
): WorkflowKeyAction | null {
  if (mode === "confirm") {
    if (input === "y" || input === "Y" || key.return) return "confirmYes"
    if (input === "n" || input === "N" || key.escape || input === "q") return "confirmNo"
    return null
  }
  if (key.tab || input === "\t") return key.shift ? "prevTab" : "nextTab"
  if (key.escape || input === "q") return "quit"
  if (input === "K") return "killWorkflow"
  if (input === "x") return "killAgent"
  if (input === "r") return "resume"
  if (input === "n") return "newRun"
  if (key.leftArrow) return "focusLeft"
  if (key.rightArrow) return "focusRight"
  if (key.upArrow) return "moveUp"
  if (key.downArrow) return "moveDown"
  return null
}

export type WorkflowKeyboardHandlers = {
  nextTab: () => void
  prevTab: () => void
  focusLeft: () => void
  focusRight: () => void
  moveUp: () => void
  moveDown: () => void
  killAgent: () => void
  killWorkflow: () => void
  resumeFocused: () => void
  newRun: () => void
  quit: () => void
  confirmYes: () => void
  confirmNo: () => void
}

export function useWorkflowKeyboard(
  handlers: WorkflowKeyboardHandlers,
  mode: WorkflowKeyboardMode = "normal",
) {
  useInput((input, key, event) => {
    const action = routeWorkflowKey(input, key, mode)
    if (!action) return
    event.stopImmediatePropagation()
    if (action === "nextTab") handlers.nextTab()
    if (action === "prevTab") handlers.prevTab()
    if (action === "focusLeft") handlers.focusLeft()
    if (action === "focusRight") handlers.focusRight()
    if (action === "moveUp") handlers.moveUp()
    if (action === "moveDown") handlers.moveDown()
    if (action === "killAgent") handlers.killAgent()
    if (action === "killWorkflow") handlers.killWorkflow()
    if (action === "resume") handlers.resumeFocused()
    if (action === "newRun") handlers.newRun()
    if (action === "quit") handlers.quit()
    if (action === "confirmYes") handlers.confirmYes()
    if (action === "confirmNo") handlers.confirmNo()
  })
}
