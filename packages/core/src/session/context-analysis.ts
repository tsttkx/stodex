import path from "node:path"
import { ToolResultValue } from "@stodex-ai/llm/schema"
import { estimateToolResultTokens, IMAGE_TOKEN_ALLOWANCE } from "./request-token-estimate"
import { contextBudget } from "@stodex-ai/schema/context-budget"
import type { Schema } from "effect"
import type { SessionV1 } from "@stodex-ai/schema/v1/session"
import type { SessionContext } from "@stodex-ai/schema/session-context"
import type { Compaction } from "@stodex-ai/schema/session-message"
import type { ConfigV1 } from "../v1/config/config"
import type { MemoryFileInfo } from "../memory/panel-types"
import type {
  ContextAgent,
  ContextCategory,
  ContextData,
  ContextMemoryFile,
  ContextMessageBreakdown,
  GridSquare,
} from "@stodex-ai/schema/context-report"

type MessageBundle = Schema.Codec.Encoded<typeof SessionV1.WithParts> & {
  contextSummary?: string
  contextRecent?: string
  contextTokenEstimate?: Compaction["tokenEstimate"]
}
type SessionContextRequest = SessionContext.Request
type Config = ConfigV1.Info
type Path = { home: string; config: string; worktree: string; directory: string }
type Agent = { name: string; description?: string; native?: boolean; hidden?: boolean; mode: string }
type Model = { id: string; providerID?: string; limit: { context: number; input?: number; output?: number }; autoCompactTokens?: number }
type ToolListItem = { id: string; description: string; parameters: unknown; server?: string }

const AUTOCOMPACT_BUFFER_NAME = "Autocompact buffer"
const CACHE_THRESHOLD = 70
const messageEstimates = new WeakMap<MessageBundle[], number>()

export function estimateContextMessages(messages: MessageBundle[]) {
  const cached = messageEstimates.get(messages)
  if (cached !== undefined) return cached
  const tokens = breakdownTotal(analyzeMessages(currentContextMessages(messages)))
  messageEstimates.set(messages, tokens)
  return tokens
}

export async function analyzeContext(input: {
  messages: MessageBundle[]
  request?: SessionContextRequest
  requestMetadataOnly?: boolean
  model?: Model
  modelName: string
  modelID?: string
  agents: Agent[]
  memoryFiles: MemoryFileInfo[]
  skills: Array<{ name: string; description?: string; location: string }>
  tools: ToolListItem[]
  paths?: Pick<Path, "home" | "config" | "worktree" | "directory">
  compaction?: Config["compaction"]
  terminalWidth?: number
}): Promise<ContextData> {
  const messages = currentContextMessages(input.messages)
  const rawBreakdown =
    input.request && !input.requestMetadataOnly
      ? analyzeRequestMessages(input.request.messages)
      : analyzeMessages(messages)
  const rawAgents = input.agents
    .filter((agent) => agent.native !== true && !agent.hidden && agent.mode !== "primary")
    .map(
      (agent): ContextAgent => ({
        agentType: agent.name,
        source: "Custom",
        tokens: estimateTokens([agent.name, agent.description].filter(Boolean).join(" ")),
      }),
    )
    .filter((agent) => agent.tokens > 0)
  const rawMemoryFiles = await Promise.all(
    input.memoryFiles
      .filter((file) => file.exists)
      .map(
        async (file): Promise<ContextMemoryFile> => ({
          path: file.path,
          type: file.type,
          tokens: estimateTokens(file.content),
          characters: file.content.length,
        }),
      ),
  )
  const rawSkills = input.skills.map((skill) => ({
    name: skill.name,
    source: skillSource(skill.location, input.paths),
    tokens: estimateTokens([skill.name, skill.description].filter(Boolean).join(" ")),
  }))
  const loadedToolNames = new Set(input.request?.tools.map((tool) => tool.name) ?? [])
  const rawMcpTools = input.request
    ? input.request.availableTools
        .filter((tool) => tool.isMcp === true)
        .map((tool) => ({
          name: tool.name,
          serverName: tool.name.startsWith("mcp__") ? (tool.name.split("__")[1] ?? "unknown") : "unknown",
          tokens: estimateToolTokens(tool),
          isLoaded: loadedToolNames.has(tool.name),
        }))
    : input.tools
        .filter((tool): tool is ToolListItem & { server: string } => typeof tool.server === "string")
        .map((tool) => ({
          name: tool.id,
          serverName: tool.server,
          tokens: estimateTokens(
            JSON.stringify({
              name: tool.id,
              description: tool.description,
              input_schema: tool.parameters,
            }),
          ),
          isLoaded: true,
        }))
  const rawSystemPromptTokens = input.request
    ? input.request.system.reduce((sum, content) => sum + estimateTokens(content), 0)
    : 0
  const rawSystemToolsTokens = input.request
    ? Math.max(
        0,
        input.request.tools
          .filter((tool) => tool.isMcp !== true)
          .reduce((sum, tool) => sum + estimateToolTokens(tool), 0) -
          rawSkills.reduce((sum, skill) => sum + skill.tokens, 0),
      )
    : input.tools
        .filter((tool) => !tool.server)
        .reduce(
          (sum, tool) =>
            sum +
            estimateTokens(
              JSON.stringify({
                name: tool.id,
                description: tool.description,
                input_schema: tool.parameters,
              }),
            ),
          0,
        )
  const rawDeferredBuiltinTools = input.request
    ? input.request.availableTools
        .filter((tool) => tool.isMcp !== true && tool.deferLoading === true && !loadedToolNames.has(tool.name))
        .map((tool) => ({ name: tool.name, tokens: estimateToolTokens(tool), isLoaded: false }))
    : []
  const boundary = input.messages.findLastIndex(
    (message) =>
      message.contextSummary !== undefined ||
      (message.info.role === "assistant" && message.info.summary && message.info.finish && !message.info.error),
  )
  const lastUsage = input.messages
    .slice(boundary + 1)
    .findLast((message) => message.info.role === "assistant" && !message.info.summary && hasContextUsage(message.info))
  const apiUsage =
    lastUsage?.info.role === "assistant"
      ? {
          input_tokens: lastUsage.info.tokens.input,
          output_tokens: lastUsage.info.tokens.output,
          cache_creation_input_tokens: lastUsage.info.tokens.cache.write,
          cache_read_input_tokens: lastUsage.info.tokens.cache.read,
        }
      : null
  const apiTotal = apiUsage
    ? apiUsage.input_tokens + apiUsage.cache_creation_input_tokens + apiUsage.cache_read_input_tokens
    : 0
  const estimatedTotal =
    rawBreakdown.toolCallTokens +
    rawBreakdown.toolResultTokens +
    rawBreakdown.attachmentTokens +
    rawBreakdown.assistantMessageTokens +
    rawBreakdown.userMessageTokens +
    rawSystemPromptTokens +
    rawSystemToolsTokens +
    rawAgents.reduce((sum, agent) => sum + agent.tokens, 0) +
    rawMemoryFiles.reduce((sum, file) => sum + file.tokens, 0) +
    rawMcpTools.filter((tool) => tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0) +
    rawSkills.reduce((sum, skill) => sum + skill.tokens, 0)
  const retained = input.messages[boundary]?.contextTokenEstimate
  const totalTokens = apiUsage ? apiTotal : retained?.after ?? estimatedTotal
  const scale = estimatedTotal > totalTokens ? totalTokens / estimatedTotal : 1
  const initialBreakdown = scaleBreakdown(rawBreakdown, scale)
  const initialSystemPromptTokens = Math.floor(rawSystemPromptTokens * scale)
  const initialSystemToolsTokens = Math.floor(rawSystemToolsTokens * scale)
  const initialAgents = rawAgents.map((agent) => ({ ...agent, tokens: Math.floor(agent.tokens * scale) }))
  const initialMemoryFiles = rawMemoryFiles.map((file) => ({ ...file, tokens: Math.floor(file.tokens * scale) }))
  const initialMcpTools = rawMcpTools.map((tool) => ({ ...tool, tokens: Math.floor(tool.tokens * scale) }))
  const initialSkills = rawSkills.map((skill) => ({ ...skill, tokens: Math.floor(skill.tokens * scale) }))
  const initialMessageTokens = breakdownTotal(initialBreakdown)
  const roundingRemainder =
    scale < 1
      ? totalTokens -
        initialMessageTokens -
        initialSystemPromptTokens -
        initialSystemToolsTokens -
        initialAgents.reduce((sum, agent) => sum + agent.tokens, 0) -
        initialMemoryFiles.reduce((sum, file) => sum + file.tokens, 0) -
        initialMcpTools.filter((tool) => tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0) -
        initialSkills.reduce((sum, skill) => sum + skill.tokens, 0)
      : 0
  const messageBreakdown =
    initialMessageTokens > 0 ? addBreakdownRemainder(initialBreakdown, roundingRemainder) : initialBreakdown
  const agents =
    initialMessageTokens === 0 && initialAgents.length > 0
      ? initialAgents.map((agent, index) => ({
          ...agent,
          tokens: agent.tokens + (index === 0 ? roundingRemainder : 0),
        }))
      : initialAgents
  const memoryFiles =
    initialMessageTokens === 0 && initialAgents.length === 0 && initialMemoryFiles.length > 0
      ? initialMemoryFiles.map((file, index) => ({
          ...file,
          tokens: file.tokens + (index === 0 ? roundingRemainder : 0),
        }))
      : initialMemoryFiles
  const mcpTools =
    initialMessageTokens === 0 &&
    initialAgents.length === 0 &&
    initialMemoryFiles.length === 0 &&
    initialMcpTools.length > 0
      ? initialMcpTools.map((tool, index) => ({
          ...tool,
          tokens: tool.tokens + (index === 0 ? roundingRemainder : 0),
        }))
      : initialMcpTools
  const skillFrontmatter =
    initialMessageTokens === 0 &&
    initialAgents.length === 0 &&
    initialMemoryFiles.length === 0 &&
    initialMcpTools.length === 0 &&
    initialSkills.length > 0
      ? initialSkills.map((skill, index) => ({
          ...skill,
          tokens: skill.tokens + (index === 0 ? roundingRemainder : 0),
        }))
      : initialSkills
  const systemPromptTokens =
    initialMessageTokens === 0 &&
    initialAgents.length === 0 &&
    initialMemoryFiles.length === 0 &&
    initialMcpTools.every((tool) => !tool.isLoaded) &&
    initialSkills.length === 0 &&
    initialSystemPromptTokens > 0
      ? initialSystemPromptTokens + roundingRemainder
      : initialSystemPromptTokens
  const systemToolsTokens =
    initialMessageTokens === 0 &&
    initialAgents.length === 0 &&
    initialMemoryFiles.length === 0 &&
    initialMcpTools.every((tool) => !tool.isLoaded) &&
    initialSkills.length === 0 &&
    initialSystemPromptTokens === 0 &&
    initialSystemToolsTokens > 0
      ? initialSystemToolsTokens + roundingRemainder
      : initialSystemToolsTokens
  const messageTokens =
    messageBreakdown.toolCallTokens +
    messageBreakdown.toolResultTokens +
    messageBreakdown.attachmentTokens +
    messageBreakdown.assistantMessageTokens +
    messageBreakdown.userMessageTokens
  const knownTokens =
    messageTokens +
    systemPromptTokens +
    systemToolsTokens +
    agents.reduce((sum, agent) => sum + agent.tokens, 0) +
    memoryFiles.reduce((sum, file) => sum + file.tokens, 0) +
    mcpTools.filter((tool) => tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0) +
    skillFrontmatter.reduce((sum, skill) => sum + skill.tokens, 0)
  const categories: ContextCategory[] = [
    ...(!input.request && totalTokens > knownTokens
      ? [{ name: "System prompt & tools", tokens: totalTokens - knownTokens, color: "inactive" as const }]
      : []),
    ...(systemPromptTokens > 0
      ? [{ name: "System prompt", tokens: systemPromptTokens, color: "promptBorder" as const }]
      : []),
    ...(systemToolsTokens > 0 ? [{ name: "System tools", tokens: systemToolsTokens, color: "inactive" as const }] : []),
    ...(mcpTools.filter((tool) => tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0) > 0
      ? [
          {
            name: "MCP tools",
            tokens: mcpTools.filter((tool) => tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0),
            color: "cyan_FOR_SUBAGENTS_ONLY" as const,
          },
        ]
      : []),
    ...(mcpTools.filter((tool) => !tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0) > 0
      ? [
          {
            name: "MCP tools (deferred)",
            tokens: mcpTools.filter((tool) => !tool.isLoaded).reduce((sum, tool) => sum + tool.tokens, 0),
            color: "inactive" as const,
            isDeferred: true,
          },
        ]
      : []),
    ...(rawDeferredBuiltinTools.length > 0
      ? [
          {
            name: "System tools (deferred)",
            tokens: rawDeferredBuiltinTools.reduce((sum, tool) => sum + tool.tokens, 0),
            color: "inactive" as const,
            isDeferred: true,
          },
        ]
      : []),
    ...(agents.reduce((sum, agent) => sum + agent.tokens, 0) > 0
      ? [
          {
            name: "Custom agents",
            tokens: agents.reduce((sum, agent) => sum + agent.tokens, 0),
            color: "permission" as const,
          },
        ]
      : []),
    ...(memoryFiles.reduce((sum, file) => sum + file.tokens, 0) > 0
      ? [
          {
            name: "Memory files",
            tokens: memoryFiles.reduce((sum, file) => sum + file.tokens, 0),
            color: "claude" as const,
          },
        ]
      : []),
    ...(skillFrontmatter.reduce((sum, skill) => sum + skill.tokens, 0) > 0
      ? [
          {
            name: "Skills",
            tokens: skillFrontmatter.reduce((sum, skill) => sum + skill.tokens, 0),
            color: "warning" as const,
          },
        ]
      : []),
    ...(messageTokens > 0
      ? [{ name: "Messages", tokens: messageTokens, color: "purple_FOR_SUBAGENTS_ONLY" as const }]
      : []),
  ]
  // A request snapshot describes the last payload, not the current model's budget.
  // Keep its token composition while resolving all limits from one current model.
  const limits = input.model
    ? { ...input.model.limit, autoCompactTokens: input.model.autoCompactTokens }
    : input.request?.model
  const contextWindow = limits?.context ?? 0
  const autoCompactEnabled = input.compaction?.auto !== false
  const autoCompactThreshold =
    contextWindow > 0 && autoCompactEnabled
      ? contextBudget(contextWindow, input.compaction?.reserved, limits?.input, limits?.autoCompactTokens).threshold
      : undefined
  const reservedTokens = autoCompactThreshold === undefined ? 0 : Math.max(0, contextWindow - autoCompactThreshold)
  if (reservedTokens > 0) {
    categories.push({ name: AUTOCOMPACT_BUFFER_NAME, tokens: reservedTokens, color: "inactive" })
  }
  categories.push({
    name: "Free space",
    tokens: Math.max(0, contextWindow - totalTokens - reservedTokens),
    color: "promptBorder",
  })

  const gridRows = buildGrid(categories, contextWindow, input.terminalWidth)
  const cacheHitRate =
    apiUsage && (apiUsage.cache_creation_input_tokens > 0 || apiUsage.cache_read_input_tokens > 0)
      ? (apiUsage.cache_read_input_tokens /
          Math.max(
            1,
            apiUsage.input_tokens + apiUsage.cache_creation_input_tokens + apiUsage.cache_read_input_tokens,
          )) *
        100
      : undefined
  return {
    categories,
    totalTokens,
    maxTokens: contextWindow,
    rawMaxTokens: contextWindow,
    percentage: contextWindow > 0 ? Math.round((totalTokens / contextWindow) * 100) : 0,
    gridRows,
    model: input.modelName,
    modelID: input.modelID,
    memoryFiles,
    mcpTools,
    deferredBuiltinTools: rawDeferredBuiltinTools,
    agents,
    skills:
      skillFrontmatter.length > 0
        ? {
            totalSkills: skillFrontmatter.length,
            includedSkills: skillFrontmatter.length,
            tokens: skillFrontmatter.reduce((sum, skill) => sum + skill.tokens, 0),
            skillFrontmatter,
          }
        : undefined,
    autoCompactThreshold,
    lastCompaction: retained?.decision,
    previousUsageModel: lastUsage?.info.role === "assistant" && input.model &&
      (lastUsage.info.modelID !== input.model.id || (input.model.providerID && input.model.providerID !== lastUsage.info.providerID))
      ? `${lastUsage.info.providerID}/${lastUsage.info.modelID}` : undefined,
    isAutoCompactEnabled: autoCompactEnabled,
    messageBreakdown,
    apiUsage,
    ...(cacheHitRate === undefined ? {} : { cacheHitRate, cacheThreshold: CACHE_THRESHOLD }),
  }
}

function currentContextMessages(messages: MessageBundle[]) {
  const projectedBoundary = messages.findLastIndex((message) => message.contextSummary !== undefined)
  if (projectedBoundary >= 0) return messages.slice(projectedBoundary)
  const summaryIndex = messages.findLastIndex(
    (message) =>
      message.info.role === "assistant" && message.info.summary && message.info.finish && !message.info.error,
  )
  const summary = messages[summaryIndex]
  if (!summary || summary.info.role !== "assistant") return messages
  const summaryParentID = summary.info.parentID
  const compactionIndex = messages.findIndex(
    (message) => message.info.id === summaryParentID && message.parts.some((part) => part.type === "compaction"),
  )
  if (compactionIndex < 0) return messages
  const compaction = messages[compactionIndex]
  const part = compaction?.parts.find((candidate) => candidate.type === "compaction")
  if (!compaction || !part || part.type !== "compaction") return messages
  const tailIndex = part.tail_start_id ? messages.findIndex((message) => message.info.id === part.tail_start_id) : -1
  if (tailIndex < 0 || tailIndex >= compactionIndex) return messages.slice(compactionIndex)
  return [compaction, summary, ...messages.slice(tailIndex, compactionIndex), ...messages.slice(summaryIndex + 1)]
}

function analyzeRequestMessages(messages: SessionContextRequest["messages"]): ContextMessageBreakdown {
  const toolCallsByType = new Map<string, number>()
  const toolResultsByType = new Map<string, number>()
  const attachmentsByType = new Map<string, number>()
  const totals = {
    toolCallTokens: 0,
    toolResultTokens: 0,
    attachmentTokens: 0,
    assistantMessageTokens: 0,
    userMessageTokens: 0,
  }
  messages.forEach((message) => {
    message.content.forEach((part) => {
      if (part.type === "text" || part.type === "reasoning") {
        const tokens = estimateTokens(part.text)
        if (message.role === "assistant") totals.assistantMessageTokens += tokens
        else totals.userMessageTokens += tokens
        return
      }
      if (part.type === "tool-call") {
        const tokens = estimateTokens(`${part.name}${JSON.stringify(part.input) ?? ""}`)
        totals.toolCallTokens += tokens
        toolCallsByType.set(part.name, (toolCallsByType.get(part.name) ?? 0) + tokens)
        return
      }
      if (part.type === "tool-result") {
        const tokens = part.resultType === "content"
          ? estimateToolResultTokens(ToolResultValue.make(part.result, "content"))
          : estimateTokens(typeof part.result === "string" ? part.result : (JSON.stringify(part.result) ?? String(part.result)))
        totals.toolResultTokens += tokens
        toolResultsByType.set(part.name, (toolResultsByType.get(part.name) ?? 0) + tokens)
        return
      }
      const tokens = part.mediaType.startsWith("image/") ? IMAGE_TOKEN_ALLOWANCE : Math.round(part.dataLength / 4)
      totals.attachmentTokens += tokens
      attachmentsByType.set(part.mediaType, (attachmentsByType.get(part.mediaType) ?? 0) + tokens)
    })
  })
  const names = new Set([...toolCallsByType.keys(), ...toolResultsByType.keys()])
  return {
    ...totals,
    toolCallsByType: Array.from(names)
      .map((name) => ({
        name,
        callTokens: toolCallsByType.get(name) ?? 0,
        resultTokens: toolResultsByType.get(name) ?? 0,
      }))
      .toSorted((left, right) => right.callTokens + right.resultTokens - left.callTokens - left.resultTokens),
    attachmentsByType: Array.from(attachmentsByType, ([name, tokens]) => ({ name, tokens })).toSorted(
      (left, right) => right.tokens - left.tokens,
    ),
  }
}

function analyzeMessages(messages: MessageBundle[]) {
  const toolCallsByType = new Map<string, number>()
  const toolResultsByType = new Map<string, number>()
  const attachmentsByType = new Map<string, number>()
  const totals = {
    toolCallTokens: 0,
    toolResultTokens: 0,
    attachmentTokens: 0,
    assistantMessageTokens: 0,
    userMessageTokens: 0,
  }
  messages.forEach((message) => {
    if (message.contextSummary !== undefined) totals.userMessageTokens += estimateTokens(message.contextSummary)
    if (message.contextRecent) totals.userMessageTokens += estimateTokens(message.contextRecent)
    message.parts.forEach((part) => {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.type === "text" && part.synthetic && part.metadata?.modelVisible === false) return
        const tokens = estimateTokens(part.text)
        if (message.info.role === "assistant") totals.assistantMessageTokens += tokens
        else totals.userMessageTokens += tokens
        return
      }
      if (part.type === "tool") {
        const callTokens = estimateTokens(part.tool + JSON.stringify(part.state.input))
        const result =
          part.state.status === "completed"
            ? part.state.time.compacted
              ? "[Old tool result content cleared]"
              : part.state.output
            : part.state.status === "error"
              ? part.state.error
              : ""
        const resultTokens = estimateTokens(result)
        totals.toolCallTokens += callTokens
        totals.toolResultTokens += resultTokens
        toolCallsByType.set(part.tool, (toolCallsByType.get(part.tool) ?? 0) + callTokens)
        toolResultsByType.set(part.tool, (toolResultsByType.get(part.tool) ?? 0) + resultTokens)
        if (part.state.status !== "completed" || part.state.time.compacted) return
        part.state.attachments?.forEach((attachment) => {
          const tokens = attachment.mime.startsWith("image/") ? IMAGE_TOKEN_ALLOWANCE : estimateTokens(JSON.stringify(attachment))
          totals.attachmentTokens += tokens
          attachmentsByType.set(attachment.mime, (attachmentsByType.get(attachment.mime) ?? 0) + tokens)
        })
        return
      }
      if (part.type === "file") {
        const tokens = estimateTokens(JSON.stringify({ mime: part.mime, filename: part.filename, source: part.source }))
        totals.attachmentTokens += tokens
        attachmentsByType.set(part.mime, (attachmentsByType.get(part.mime) ?? 0) + tokens)
        return
      }
      if (part.type === "subtask") {
        const tokens = estimateTokens([part.agent, part.description, part.prompt].join(" "))
        if (message.info.role === "assistant") totals.assistantMessageTokens += tokens
        else totals.userMessageTokens += tokens
      }
    })
  })
  const names = new Set([...toolCallsByType.keys(), ...toolResultsByType.keys()])
  return {
    ...totals,
    toolCallsByType: Array.from(names)
      .map((name) => ({
        name,
        callTokens: toolCallsByType.get(name) ?? 0,
        resultTokens: toolResultsByType.get(name) ?? 0,
      }))
      .toSorted((left, right) => right.callTokens + right.resultTokens - left.callTokens - left.resultTokens),
    attachmentsByType: Array.from(attachmentsByType, ([name, tokens]) => ({ name, tokens })).toSorted(
      (left, right) => right.tokens - left.tokens,
    ),
  }
}

function scaleBreakdown(value: ContextMessageBreakdown, scale: number): ContextMessageBreakdown {
  const apply = (tokens: number) => Math.floor(tokens * scale)
  return {
    toolCallTokens: apply(value.toolCallTokens),
    toolResultTokens: apply(value.toolResultTokens),
    attachmentTokens: apply(value.attachmentTokens),
    assistantMessageTokens: apply(value.assistantMessageTokens),
    userMessageTokens: apply(value.userMessageTokens),
    toolCallsByType: value.toolCallsByType.map((tool) => ({
      ...tool,
      callTokens: apply(tool.callTokens),
      resultTokens: apply(tool.resultTokens),
    })),
    attachmentsByType: value.attachmentsByType.map((attachment) => ({
      ...attachment,
      tokens: apply(attachment.tokens),
    })),
  }
}

function breakdownTotal(value: ContextMessageBreakdown) {
  return (
    value.toolCallTokens +
    value.toolResultTokens +
    value.attachmentTokens +
    value.assistantMessageTokens +
    value.userMessageTokens
  )
}

function addBreakdownRemainder(value: ContextMessageBreakdown, remainder: number): ContextMessageBreakdown {
  if (remainder <= 0) return value
  const largest = [
    ["toolCallTokens", value.toolCallTokens],
    ["toolResultTokens", value.toolResultTokens],
    ["attachmentTokens", value.attachmentTokens],
    ["assistantMessageTokens", value.assistantMessageTokens],
    ["userMessageTokens", value.userMessageTokens],
  ].toSorted((left, right) => Number(right[1]) - Number(left[1]))[0]?.[0]
  if (largest === "toolCallTokens") return { ...value, toolCallTokens: value.toolCallTokens + remainder }
  if (largest === "toolResultTokens") return { ...value, toolResultTokens: value.toolResultTokens + remainder }
  if (largest === "attachmentTokens") return { ...value, attachmentTokens: value.attachmentTokens + remainder }
  if (largest === "assistantMessageTokens") {
    return { ...value, assistantMessageTokens: value.assistantMessageTokens + remainder }
  }
  return { ...value, userMessageTokens: value.userMessageTokens + remainder }
}

function buildGrid(categories: ContextCategory[], contextWindow: number, terminalWidth?: number) {
  const isNarrowScreen = terminalWidth !== undefined && terminalWidth < 80
  const gridWidth = contextWindow >= 1_000_000 ? (isNarrowScreen ? 5 : 20) : isNarrowScreen ? 5 : 10
  const gridHeight = contextWindow >= 1_000_000 ? 10 : isNarrowScreen ? 5 : 10
  const totalSquares = gridWidth * gridHeight
  const denominator = Math.max(1, contextWindow)
  const categorySquares = categories.map((category) => ({
    ...category,
    squares:
      category.name === "Free space"
        ? Math.round((category.tokens / denominator) * totalSquares)
        : category.tokens > 0
          ? Math.max(1, Math.round((category.tokens / denominator) * totalSquares))
          : 0,
    percentageOfTotal: Math.round((category.tokens / denominator) * 100),
  }))
  const createCategorySquares = (category: (typeof categorySquares)[number]) => {
    const exactSquares = (category.tokens / denominator) * totalSquares
    const wholeSquares = Math.floor(exactSquares)
    const fractionalPart = exactSquares - wholeSquares
    return Array.from(
      { length: category.squares },
      (_, index): GridSquare => ({
        color: category.color,
        isFilled: true,
        categoryName: category.name,
        tokens: category.tokens,
        percentage: category.percentageOfTotal,
        squareFullness: index === wholeSquares && fractionalPart > 0 ? fractionalPart : 1,
      }),
    )
  }
  const reservedCategory = categorySquares.find((category) => category.name === AUTOCOMPACT_BUFFER_NAME)
  const gridSquares = categorySquares
    .filter((category) => category.name !== AUTOCOMPACT_BUFFER_NAME && category.name !== "Free space")
    .flatMap(createCategorySquares)
    .slice(0, totalSquares)
  const freeSpace = categories.find((category) => category.name === "Free space")
  const freeSpaceTarget = Math.max(0, totalSquares - (reservedCategory?.squares ?? 0))
  while (gridSquares.length < freeSpaceTarget) {
    gridSquares.push({
      color: "promptBorder",
      isFilled: true,
      categoryName: "Free space",
      tokens: freeSpace?.tokens ?? 0,
      percentage: Math.round(((freeSpace?.tokens ?? 0) / denominator) * 100),
      squareFullness: 1,
    })
  }
  if (reservedCategory) {
    gridSquares.push(...createCategorySquares(reservedCategory).slice(0, totalSquares - gridSquares.length))
  }
  while (gridSquares.length < totalSquares) {
    gridSquares.push({
      color: "promptBorder",
      isFilled: true,
      categoryName: "Free space",
      tokens: 0,
      percentage: 0,
      squareFullness: 1,
    })
  }
  return Array.from({ length: gridHeight }, (_, index) => gridSquares.slice(index * gridWidth, (index + 1) * gridWidth))
}

export function hasContextUsage(message: Extract<MessageBundle["info"], { role: "assistant" }>) {
  const known = "usageKnown" in message ? message.usageKnown : undefined
  if (known === true) return true
  if (known === false) return false
  return message.tokens.input + message.tokens.cache.read + message.tokens.cache.write > 0
}

function estimateTokens(content: string) {
  return Math.round(content.length / 4)
}

function estimateToolTokens(tool: SessionContextRequest["tools"][number]) {
  return estimateTokens(
    JSON.stringify({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }) ?? "",
  )
}

function skillSource(location: string, paths?: Pick<Path, "home" | "config" | "worktree" | "directory">) {
  if (location === "<built-in>" || location.replaceAll("\\", "/").startsWith("/builtin/")) return "Built-in"
  if (!paths) return "Project"
  const target = path.resolve(location)
  if (inside(paths.directory, target) || inside(paths.worktree, target)) return "Project"
  if (inside(paths.config, target) || inside(paths.home, target)) return "User"
  return "Plugin"
}

function inside(root: string, target: string) {
  const relative = path.relative(path.resolve(root), target)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
