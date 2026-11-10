export type TaskStatus = "running" | "completed" | "failed" | "killed" | "paused" | "permission"

export type LocalShellTask = {
  type: "local_bash"
  id: string
  sessionID: string
  command: string
  description: string
  kind: "bash" | "monitor"
  status: Extract<TaskStatus, "running" | "completed" | "failed" | "killed">
  startTime: number
  endTime?: number
  exitCode?: number
}

export type ShellOutput = { content: string; bytesTotal: number }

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
  model?: string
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
  endTime?: number
  tokenCount?: number
  sessionIDs?: string[]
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

export type BackgroundTask = LocalAgentTask | LocalWorkflowTask | LocalDreamTask | LocalShellTask

export type TaskViewModel = {
  agents: LocalAgentTask[]
  agentHistory: LocalAgentTask[]
  workflows: LocalWorkflowTask[]
  workflowHistory: LocalWorkflowTask[]
  dreams: LocalDreamTask[]
  dialogTasks: BackgroundTask[]
}
