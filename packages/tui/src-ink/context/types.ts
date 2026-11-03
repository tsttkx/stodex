export type {
  ContextColor,
  ContextCategory,
  GridSquare,
  ContextMemoryFile,
  ContextMcpTool,
  ContextAgent,
  ContextMessageBreakdown,
  ContextSnapshot,
} from "@stodex-ai/schema/context-report"

export type ContextData = import("@stodex-ai/schema/context-report").ContextData & {
  contextInfo?: import("@stodex-ai/sdk/v2").Model["contextInfo"]
}
