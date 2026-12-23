export * as DeferredTools from "./deferred-tools"

import { Message, ToolDefinition, type Model, type ToolContent, type ToolResultPart } from "@stodex-ai/llm"

export const TOOL_SEARCH_TOOL_NAME = "ToolSearch"
export const TOOL_SEARCH_BETA_HEADER = "advanced-tool-use-2025-11-20"
export const TOOL_REFERENCES_REMOVED = "[Tool references removed - tool search not enabled]"
const DEFAULT_AUTO_PERCENTAGE = 10
const CHARS_PER_TOKEN = 2.5

export type Mode = "tst" | "tst-auto" | "standard"

const truthy = (value: string | undefined) =>
  value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase())

const definedFalsy = (value: string | undefined) =>
  value !== undefined && ["", "0", "false", "no", "off"].includes(value.toLowerCase())

const autoPercentage = (value: string) => {
  if (!value.startsWith("auto:")) return
  const parsed = Number.parseInt(value.slice(5), 10)
  if (Number.isNaN(parsed)) return
  return Math.max(0, Math.min(100, parsed))
}

export const mode = (): Mode => {
  if (truthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS)) return "standard"
  const value = process.env.ENABLE_TOOL_SEARCH
  const percentage = value === undefined ? undefined : autoPercentage(value)
  if (percentage === 0) return "tst"
  if (percentage === 100) return "standard"
  if (value === "auto" || value?.startsWith("auto:")) return "tst-auto"
  if (truthy(value)) return "tst"
  if (definedFalsy(value)) return "standard"
  return "tst"
}

export const modelSupportsToolReference = (model: Model) => !String(model.id).toLowerCase().includes("haiku")

const firstPartyEndpoint = (model: Model) => {
  const baseURL = model.route.endpoint.baseURL
  if (!baseURL) return true
  try {
    const host = new URL(baseURL).host
    return host === "api.anthropic.com" || (process.env.USER_TYPE === "ant" && host === "api-staging.anthropic.com")
  } catch {
    return false
  }
}

const thresholdPercentage = () => {
  const value = process.env.ENABLE_TOOL_SEARCH
  if (!value || value === "auto") return DEFAULT_AUTO_PERCENTAGE
  return autoPercentage(value) ?? DEFAULT_AUTO_PERCENTAGE
}

const deferredTokens = (tools: ReadonlyArray<ToolDefinition>) =>
  Math.max(
    0,
    tools
      .filter((tool) => tool.deferLoading === true)
      .reduce(
        (total, tool) => total + tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length,
        0,
      ) / CHARS_PER_TOKEN,
  )

export const enabled = (model: Model, tools: ReadonlyArray<ToolDefinition>) => {
  if (model.route.protocol !== "anthropic-messages") return false
  if (!modelSupportsToolReference(model)) return false
  if (!tools.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME)) return false
  const selected = mode()
  if (selected === "standard") return false
  if (!process.env.ENABLE_TOOL_SEARCH && !firstPartyEndpoint(model)) return false
  if (selected === "tst") return true
  const context = model.defaults?.limits?.context ?? model.route.defaults.limits?.context ?? 0
  return deferredTokens(tools) >= Math.floor(context * (thresholdPercentage() / 100))
}

const references = (part: ToolResultPart): ReadonlyArray<ToolContent> =>
  part.result.type === "content" ? part.result.value : []

export const extractDiscoveredToolNames = (messages: ReadonlyArray<Message>) => {
  const discovered = new Set<string>()
  for (const message of messages) {
    const carried = message.metadata?.deferredTools
    if (typeof carried === "object" && carried !== null && !Array.isArray(carried)) {
      const names = (carried as Record<string, unknown>).discovered
      if (Array.isArray(names))
        names.filter((name): name is string => typeof name === "string").forEach((name) => discovered.add(name))
    }
    if (message.role !== "tool") continue
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      references(part)
        .filter((item) => item.type === "tool-reference")
        .forEach((item) => discovered.add(item.name))
    }
  }
  return discovered
}

type Delta = {
  readonly addedNames: ReadonlyArray<string>
  readonly removedNames: ReadonlyArray<string>
}

const announcedToolNames = (messages: ReadonlyArray<Message>) => {
  const announced = new Set<string>()
  for (const message of messages) {
    const value = message.metadata?.deferredToolsDelta
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue
    const delta = value as Record<string, unknown>
    if (Array.isArray(delta.addedNames))
      delta.addedNames.filter((name): name is string => typeof name === "string").forEach((name) => announced.add(name))
    if (Array.isArray(delta.removedNames))
      delta.removedNames
        .filter((name): name is string => typeof name === "string")
        .forEach((name) => announced.delete(name))
  }
  return announced
}

export const delta = (tools: ReadonlyArray<ToolDefinition>, messages: ReadonlyArray<Message>): Delta | undefined => {
  const announced = announcedToolNames(messages)
  const deferred = tools.filter((tool) => tool.deferLoading === true)
  const deferredNames = new Set(deferred.map((tool) => tool.name))
  const poolNames = new Set(tools.map((tool) => tool.name))
  const addedNames = deferred
    .filter((tool) => !announced.has(tool.name))
    .map((tool) => tool.name)
    .toSorted()
  const removedNames = [...announced].filter((name) => !deferredNames.has(name) && !poolNames.has(name)).toSorted()
  if (addedNames.length === 0 && removedNames.length === 0) return
  return { addedNames, removedNames }
}

export const deltaMessage = (value: Delta) => {
  const parts = [
    value.addedNames.length > 0
      ? `The following deferred tools are now available via ToolSearch:\n${value.addedNames.join("\n")}`
      : "",
    value.removedNames.length > 0
      ? `The following deferred tools are no longer available (their MCP server disconnected). Do not search for them — ToolSearch will return no match:\n${value.removedNames.join("\n")}`
      : "",
  ].filter(Boolean)
  return `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>`
}

const ephemeralAnnouncement = (tools: ReadonlyArray<ToolDefinition>) => {
  const names = tools
    .filter((tool) => tool.deferLoading === true)
    .map((tool) => tool.name)
    .toSorted()
  if (names.length === 0) return
  return Message.make({
    role: "user",
    content: `<available-deferred-tools>\n${names.join("\n")}\n</available-deferred-tools>`,
    metadata: { deferredToolsAnnouncement: true },
  })
}

const clearDeferLoading = (tool: ToolDefinition) =>
  tool.deferLoading === true ? new ToolDefinition({ ...tool, deferLoading: undefined }) : tool

const stripToolReferences = (messages: ReadonlyArray<Message>, available?: ReadonlySet<string>) =>
  messages.map((message) => {
    if (message.role !== "tool") return message
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || part.result.type !== "content") return part
      const values = references(part)
      if (!values.some((item) => item.type === "tool-reference")) return part
      const filtered = values.flatMap<ToolContent>((item) => {
        if (item.type !== "tool-reference") return [item]
        if (!available) return []
        return [{ type: "text", text: available.has(item.name) ? `Loaded tool: ${item.name}` : `Tool no longer available: ${item.name}` }]
      })
      return {
        ...part,
        result: {
          type: "content" as const,
          value: filtered.length > 0 ? filtered : [{ type: "text" as const, text: TOOL_REFERENCES_REMOVED }],
        },
      }
    })
    if (content.every((part, index) => part === message.content[index])) return message
    // Compaction reads this projected request, where Responses tool references
    // have already become plain text. Preserve discovery without parsing text.
    if (!available) return Message.make({ ...message, content })
    const discovered = [...extractDiscoveredToolNames([message])].filter(name => available.has(name))
    return Message.make({ ...message, content, metadata: { ...message.metadata, deferredTools: { discovered } } })
  })

export const prepare = (input: {
  readonly model: Model
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly messages: ReadonlyArray<Message>
  readonly localSearch?: boolean
}) => {
  const messages = input.messages.filter((message) => message.metadata?.deferredToolsAnnouncement !== true)
  const deferred = input.tools.filter((tool) => tool.deferLoading === true)
  // Responses has no Anthropic tool references. Discover large optional catalogs
  // locally, and put only real, currently permitted functions on the wire.
  const local = input.localSearch && input.model.route.protocol === "openai-responses" &&
    input.tools.some(tool => tool.name === TOOL_SEARCH_TOOL_NAME) && largeCatalog(input.model, deferred)
  const useToolSearch = local || enabled(input.model, input.tools)
  if (!useToolSearch || deferred.length === 0)
    return {
      enabled: false,
      tools: input.tools.filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME).map(clearDeferLoading),
      messages: stripToolReferences(messages),
    }

  const discovered = extractDiscoveredToolNames(messages)
  const tools = input.tools.filter(
    (tool) => tool.deferLoading !== true || tool.name === TOOL_SEARCH_TOOL_NAME || discovered.has(tool.name),
  )
  if (local) {
    const available = new Set(tools.map(tool => tool.name))
    const history = stripToolReferences(messages, available)
    const announcement = ephemeralAnnouncement(deferred)
    return {
      enabled: true,
      tools: tools.map(tool => tool.name === TOOL_SEARCH_TOOL_NAME
        ? new ToolDefinition({
            ...tool,
            description: "Load tools listed in <available-deferred-tools> by keyword or select:name1,name2. Matching tools become callable on the next turn.",
          })
        : clearDeferLoading(tool)),
      messages: announcement ? [announcement, ...history] : history,
    }
  }
  if (process.env.USER_TYPE === "ant") return { enabled: true, tools, messages, delta: delta(input.tools, messages) }
  const announcement = ephemeralAnnouncement(input.tools)
  return {
    enabled: true,
    tools,
    messages: announcement ? [announcement, ...messages] : messages,
  }
}

function largeCatalog(model: Model, deferred: ReadonlyArray<ToolDefinition>) {
  const selected = mode()
  if (selected === "standard") return false
  const context = model.defaults?.limits?.context ?? model.route.defaults.limits?.context
  const threshold = selected === "tst-auto" && context ? context * thresholdPercentage() / 100 : 4096
  return deferredTokens(deferred) >= threshold
}

export const betaHeader = (model: Model, additions: ReadonlyArray<string> = [TOOL_SEARCH_BETA_HEADER]) => {
  const existing = [
    model.route.defaults.headers?.["anthropic-beta"],
    model.route.defaults.http?.headers?.["anthropic-beta"],
    model.defaults?.http?.headers?.["anthropic-beta"],
  ]
    .flatMap((value) => value?.split(",") ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
  return [...new Set([...existing, ...additions])].join(",")
}
