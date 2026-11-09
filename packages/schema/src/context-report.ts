import { Schema } from "effect"
import { CompactionDecision } from "./session-message"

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
  readonly lastCompaction?: CompactionDecision
  readonly previousUsageModel?: string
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

const Color = Schema.Literals([
  "promptBorder",
  "inactive",
  "cyan_FOR_SUBAGENTS_ONLY",
  "permission",
  "claude",
  "warning",
  "purple_FOR_SUBAGENTS_ONLY",
])
const Breakdown = Schema.Struct({
  toolCallTokens: Schema.Finite,
  toolResultTokens: Schema.Finite,
  attachmentTokens: Schema.Finite,
  assistantMessageTokens: Schema.Finite,
  userMessageTokens: Schema.Finite,
  toolCallsByType: Schema.Array(
    Schema.Struct({ name: Schema.String, callTokens: Schema.Finite, resultTokens: Schema.Finite }),
  ),
  attachmentsByType: Schema.Array(Schema.Struct({ name: Schema.String, tokens: Schema.Finite })),
})
export const ContextReport = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tokens: Schema.Finite,
      color: Color,
      isDeferred: Schema.optional(Schema.Boolean),
    }),
  ),
  totalTokens: Schema.Finite,
  maxTokens: Schema.Finite,
  rawMaxTokens: Schema.Finite,
  percentage: Schema.Finite,
  gridRows: Schema.Array(
    Schema.Array(
      Schema.Struct({
        color: Color,
        isFilled: Schema.Boolean,
        categoryName: Schema.String,
        tokens: Schema.Finite,
        percentage: Schema.Finite,
        squareFullness: Schema.Finite,
      }),
    ),
  ),
  model: Schema.String,
  modelID: Schema.optional(Schema.String),
  memoryFiles: Schema.Array(
    Schema.Struct({ path: Schema.String, type: Schema.String, tokens: Schema.Finite, characters: Schema.Finite }),
  ),
  mcpTools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      serverName: Schema.String,
      tokens: Schema.Finite,
      isLoaded: Schema.optional(Schema.Boolean),
    }),
  ),
  deferredBuiltinTools: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, tokens: Schema.Finite, isLoaded: Schema.Boolean })),
  ),
  systemTools: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, tokens: Schema.Finite }))),
  systemPromptSections: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, tokens: Schema.Finite }))),
  agents: Schema.Array(Schema.Struct({ agentType: Schema.String, source: Schema.String, tokens: Schema.Finite })),
  skills: Schema.optional(
    Schema.Struct({
      totalSkills: Schema.Finite,
      includedSkills: Schema.Finite,
      tokens: Schema.Finite,
      skillFrontmatter: Schema.Array(
        Schema.Struct({ name: Schema.String, source: Schema.String, tokens: Schema.Finite }),
      ),
    }),
  ),
  autoCompactThreshold: Schema.optional(Schema.Finite),
  lastCompaction: Schema.optional(CompactionDecision),
  previousUsageModel: Schema.optional(Schema.String),
  isAutoCompactEnabled: Schema.Boolean,
  messageBreakdown: Schema.optional(Breakdown),
  apiUsage: Schema.NullOr(
    Schema.Struct({
      input_tokens: Schema.Finite,
      output_tokens: Schema.Finite,
      cache_creation_input_tokens: Schema.Finite,
      cache_read_input_tokens: Schema.Finite,
    }),
  ),
  cacheHitRate: Schema.optional(Schema.Finite),
  cacheThreshold: Schema.optional(Schema.Finite),
}).annotate({ identifier: "ContextReport" })
