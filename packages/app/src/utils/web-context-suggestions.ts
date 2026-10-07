import type { ContextData } from "@stodex-ai/schema/context-report"
import { formatContextTokens } from "./web-context-format"
const formatTokens = formatContextTokens
const getDisplayPath = (value: string) => value

export type ContextSuggestion = {
  severity: "info" | "warning"
  title: string
  detail: string
  savingsTokens?: number
}

const LARGE_TOOL_RESULT_PERCENT = 15
const LARGE_TOOL_RESULT_TOKENS = 10_000
const READ_BLOAT_PERCENT = 5
const NEAR_CAPACITY_PERCENT = 80
const MEMORY_HIGH_PERCENT = 5
const MEMORY_HIGH_TOKENS = 5_000

export function generateContextSuggestions(data: ContextData) {
  const suggestions: ContextSuggestion[] = []
  checkNearCapacity(data, suggestions)
  checkLargeToolResults(data, suggestions)
  checkReadResultBloat(data, suggestions)
  checkMemoryBloat(data, suggestions)
  checkAutoCompactDisabled(data, suggestions)
  return suggestions.toSorted((left, right) => {
    if (left.severity !== right.severity) return left.severity === "warning" ? -1 : 1
    return (right.savingsTokens ?? 0) - (left.savingsTokens ?? 0)
  })
}

function checkNearCapacity(data: ContextData, suggestions: ContextSuggestion[]) {
  if (data.percentage < NEAR_CAPACITY_PERCENT) return
  suggestions.push({
    severity: "warning",
    title: `Context is ${data.percentage}% full`,
    detail: data.isAutoCompactEnabled
      ? "Autocompact will trigger soon, which discards older messages."
      : "Autocompact is disabled. Enable compaction.auto in stodex.json before the context limit is reached.",
  })
}

function checkLargeToolResults(data: ContextData, suggestions: ContextSuggestion[]) {
  if (!data.messageBreakdown || data.rawMaxTokens <= 0) return
  data.messageBreakdown.toolCallsByType.forEach((tool) => {
    const totalToolTokens = tool.callTokens + tool.resultTokens
    const percent = (totalToolTokens / data.rawMaxTokens) * 100
    if (percent < LARGE_TOOL_RESULT_PERCENT || totalToolTokens < LARGE_TOOL_RESULT_TOKENS) return
    const suggestion = getLargeToolSuggestion(tool.name, totalToolTokens, percent)
    if (suggestion) suggestions.push(suggestion)
  })
}

function getLargeToolSuggestion(toolName: string, tokens: number, percent: number): ContextSuggestion | null {
  const tokenDisplay = formatTokens(tokens)
  if (toolName === "bash" || toolName === "shell") {
    return {
      severity: "warning",
      title: `Bash results using ${tokenDisplay} tokens (${percent.toFixed(0)}%)`,
      detail:
        "Pipe output through head, tail, or grep to reduce result size. Avoid cat on large files — use Read with offset/limit instead.",
      savingsTokens: Math.floor(tokens * 0.5),
    }
  }
  if (toolName === "read") {
    return {
      severity: "info",
      title: `Read results using ${tokenDisplay} tokens (${percent.toFixed(0)}%)`,
      detail:
        "Use offset and limit parameters to read only the sections you need. Avoid re-reading entire files when you only need a few lines.",
      savingsTokens: Math.floor(tokens * 0.3),
    }
  }
  if (toolName === "grep") {
    return {
      severity: "info",
      title: `Grep results using ${tokenDisplay} tokens (${percent.toFixed(0)}%)`,
      detail:
        "Add more specific patterns or use the glob or type parameter to narrow file types. Consider Glob for file discovery instead of Grep.",
      savingsTokens: Math.floor(tokens * 0.3),
    }
  }
  if (toolName === "webfetch") {
    return {
      severity: "info",
      title: `WebFetch results using ${tokenDisplay} tokens (${percent.toFixed(0)}%)`,
      detail: "Web page content can be very large. Consider extracting only the specific information needed.",
      savingsTokens: Math.floor(tokens * 0.4),
    }
  }
  if (percent < 20) return null
  return {
    severity: "info",
    title: `${toolName} using ${tokenDisplay} tokens (${percent.toFixed(0)}%)`,
    detail: "This tool is consuming a significant portion of context.",
    savingsTokens: Math.floor(tokens * 0.2),
  }
}

function checkReadResultBloat(data: ContextData, suggestions: ContextSuggestion[]) {
  if (!data.messageBreakdown || data.rawMaxTokens <= 0) return
  const readTool = data.messageBreakdown.toolCallsByType.find((tool) => tool.name === "read")
  if (!readTool) return
  const totalReadTokens = readTool.callTokens + readTool.resultTokens
  const totalReadPercent = (totalReadTokens / data.rawMaxTokens) * 100
  const readPercent = (readTool.resultTokens / data.rawMaxTokens) * 100
  if (totalReadPercent >= LARGE_TOOL_RESULT_PERCENT && totalReadTokens >= LARGE_TOOL_RESULT_TOKENS) return
  if (readPercent < READ_BLOAT_PERCENT || readTool.resultTokens < LARGE_TOOL_RESULT_TOKENS) return
  suggestions.push({
    severity: "info",
    title: `File reads using ${formatTokens(readTool.resultTokens)} tokens (${readPercent.toFixed(0)}%)`,
    detail: "If you are re-reading files, consider referencing earlier reads. Use offset/limit for large files.",
    savingsTokens: Math.floor(readTool.resultTokens * 0.3),
  })
}

function checkMemoryBloat(data: ContextData, suggestions: ContextSuggestion[]) {
  if (data.rawMaxTokens <= 0) return
  const totalMemoryTokens = data.memoryFiles.reduce((sum, file) => sum + file.tokens, 0)
  const memoryPercent = (totalMemoryTokens / data.rawMaxTokens) * 100
  if (memoryPercent < MEMORY_HIGH_PERCENT || totalMemoryTokens < MEMORY_HIGH_TOKENS) return
  const largestFiles = data.memoryFiles
    .toSorted((left, right) => right.tokens - left.tokens)
    .slice(0, 3)
    .map((file) => `${getDisplayPath(file.path)} (${formatTokens(file.tokens)})`)
    .join(", ")
  suggestions.push({
    severity: "info",
    title: `Memory files using ${formatTokens(totalMemoryTokens)} tokens (${memoryPercent.toFixed(0)}%)`,
    detail: `Largest: ${largestFiles}. Use /memory to review and prune stale entries.`,
    savingsTokens: Math.floor(totalMemoryTokens * 0.3),
  })
}

function checkAutoCompactDisabled(data: ContextData, suggestions: ContextSuggestion[]) {
  if (data.isAutoCompactEnabled || data.percentage < 50 || data.percentage >= NEAR_CAPACITY_PERCENT) return
  suggestions.push({
    severity: "info",
    title: "Autocompact is disabled",
    detail:
      "Without autocompact, you will hit context limits and lose the conversation. Enable compaction.auto in stodex.json.",
  })
}
