export type TaskStatus = "running" | "completed" | "failed" | "killed" | "paused" | "permission"

export type LocalAgentTask = {
  type: "local_agent"
  id: string
  isBackgrounded: boolean
  name?: string
  description: string
  status: TaskStatus
  startTime: number
  endTime?: number
  tokenCount?: number
  queuedCount: number
  error?: string
}

export type LocalWorkflowTask = {
  type: "local_workflow"
  id: string
  workflowName: string
  workflowKind: "static" | "dynamic"
  description: string
  summary?: string
  status: TaskStatus
  startTime: number
  agentCount: number
  error?: string
}

export type BackgroundTask = LocalAgentTask | LocalWorkflowTask

export type TaskViewModel = {
  agents: LocalAgentTask[]
  workflows: LocalWorkflowTask[]
  dialogTasks: BackgroundTask[]
}
