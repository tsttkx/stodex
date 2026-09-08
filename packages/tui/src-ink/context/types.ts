export type ContextColor =
  | "promptBorder"
  | "inactive"
  | "cyan_FOR_SUBAGENTS_ONLY"
  | "permission"
  | "claude"
  | "warning"
  | "purple_FOR_SUBAGENTS_ONLY"

export type ContextCategory = {
  name: string
  tokens: number
  color: ContextColor
  isDeferred?: boolean
}

export type GridSquare = {
  color: ContextColor
  isFilled: boolean
  categoryName: string
  tokens: number
  percentage: number
  squareFullness: number
}

export type ContextMemoryFile = {
  path: string
  type: string
  tokens: number
  characters: number
}

export type ContextMcpTool = {
  name: string
  serverName: string
  tokens: number
  isLoaded?: boolean
}

export type ContextAgent = {
  agentType: string
  source: string
  tokens: number
}

export type ContextMessageBreakdown = {
  toolCallTokens: number
  toolResultTokens: number
  attachmentTokens: number
  assistantMessageTokens: number
  userMessageTokens: number
  toolCallsByType: Array<{
    name: string
    callTokens: number
    resultTokens: number
  }>
  attachmentsByType: Array<{ name: string; tokens: number }>
}

export type ContextData = {
  readonly categories: ContextCategory[]
  readonly totalTokens: number
  readonly maxTokens: number
  readonly rawMaxTokens: number
  readonly percentage: number
  readonly gridRows: GridSquare[][]
  readonly model: string
  readonly modelID?: string
  readonly memoryFiles: ContextMemoryFile[]
  readonly mcpTools: ContextMcpTool[]
  readonly deferredBuiltinTools?: Array<{ name: string; tokens: number; isLoaded: boolean }>
  readonly systemTools?: Array<{ name: string; tokens: number }>
  readonly systemPromptSections?: Array<{ name: string; tokens: number }>
  readonly agents: ContextAgent[]
  readonly skills?: {
    totalSkills: number
    includedSkills: number
    tokens: number
    skillFrontmatter: Array<{ name: string; source: string; tokens: number }>
  }
  readonly autoCompactThreshold?: number
  readonly isAutoCompactEnabled: boolean
  readonly messageBreakdown?: ContextMessageBreakdown
  readonly apiUsage: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
  } | null
  readonly cacheHitRate?: number
  readonly cacheThreshold?: number
}

export type ContextSnapshot = {
  id: number
  sessionID?: string
  afterMessageID?: string
  detailed: boolean
  data: ContextData
}
