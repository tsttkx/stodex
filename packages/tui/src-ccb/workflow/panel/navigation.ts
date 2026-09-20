import { createContext } from "react"
import type { RefObject } from "react"
import type { FocusColumn } from "./useWorkflowKeyboard.js"
import type { WorkflowSaveDraft } from "./SaveWorkflowDialog.js"

export type WorkflowNavigation = {
  activeRunId: string | null
  focusColumn: FocusColumn
  selectedPhaseIndex: number
  selectedAgentIndex: number
  requestedRunId?: string
  requestedAgentSessionId?: string
  view?: "list" | "phases" | "agents" | "detail"
  expanded?: boolean
  history?: boolean
  scroll?: number
  filter?: "all" | "running" | "completed" | "failed" | "stopped"
  save?: WorkflowSaveDraft
  pendingLaunch?: Promise<string>
}

// The host retains navigation while a higher-priority question or permission replaces the panel.
export const WorkflowNavigationContext = createContext<RefObject<WorkflowNavigation | undefined> | undefined>(undefined)
