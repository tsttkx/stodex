import type { AssistantMessage, NormalizedUserMessage } from './message.js'
import type { SearchProgress } from '../../src-ccb/_packages/builtin-tools/src/tools/WebSearchTool/adapters/types.js'

/** Progress from custom tools retains its own payload at the rendering boundary. */
export type ToolProgressData = { type: string; [key: string]: unknown }

type ShellOutput = {
  output: string
  fullOutput: string
  elapsedTimeSeconds?: number
  totalLines?: number
  totalBytes?: number
  taskId?: string
  timeoutMs?: number
}

export type BashProgress = ShellOutput & { type: 'bash_progress' }
export type PowerShellProgress = ShellOutput & { type: 'powershell_progress' }
export type ShellProgress = BashProgress | PowerShellProgress

export type AgentToolProgress = {
  type: 'agent_progress'
  message: AssistantMessage | NormalizedUserMessage
  prompt: string
  agentId: string
}

export type SkillToolProgress = Omit<AgentToolProgress, 'type'> & { type: 'skill_progress' }

export type MCPProgress = {
  type: 'mcp_progress'
  status: 'started' | 'progress' | 'completed' | 'failed'
  serverName: string
  toolName: string
  elapsedTimeMs?: number
  progress?: number
  total?: number
  progressMessage?: string
}

export type WebSearchProgress = Pick<SearchProgress, keyof SearchProgress>

export type REPLToolProgress = ToolProgressData
export type TaskOutputProgress = ToolProgressData
export type SdkWorkflowProgress = ToolProgressData
