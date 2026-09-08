export type TaskStatus = "running" | "completed" | "failed" | "killed" | "paused" | "permission"

export type AgentToolActivity = {
  label: string
  status: Extract<TaskStatus, "running" | "completed" | "failed">
  startedAt?: number
  finishedAt?: number
}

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
  toolUseCount: number
  lastActivity?: boolean
  recentActivities?: AgentToolActivity[]
  prompt?: string
  result?: string
  files?: string[]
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

export type DreamTurn = {
  text: string
  toolUseCount: number
}

export type LocalDreamTask = {
  type: "dream"
  id: string
  description: "dreaming"
  status: Extract<TaskStatus, "running" | "completed" | "failed" | "killed">
  phase: "starting" | "updating"
  sessionsReviewing: number
  filesTouched: string[]
  turns: DreamTurn[]
  startTime: number
  endTime?: number
  error?: string
}

export type BackgroundTask = LocalAgentTask | LocalWorkflowTask | LocalDreamTask

export type TaskViewModel = {
  agents: LocalAgentTask[]
  workflows: LocalWorkflowTask[]
  dreams: LocalDreamTask[]
  dialogTasks: BackgroundTask[]
}
