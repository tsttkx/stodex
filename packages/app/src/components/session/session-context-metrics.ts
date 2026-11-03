import type { AssistantMessage, Message, Session } from "@stodex-ai/sdk/v2/client"
import { webCompaction } from "@/utils/web-compaction"

type Provider = {
  id: string
  name?: string
  models: Record<string, Model | undefined>
}

type Model = {
  name?: string
  limit: {
    context: number
  }
}

type Context = {
  message: AssistantMessage
  provider?: Provider
  model?: Model
  providerLabel: string
  modelLabel: string
  limit: number | undefined
  input: number
  usage: number | null
  total: number
  estimated: boolean
}

const tokenTotal = (msg: AssistantMessage) => {
  return msg.tokens.input + msg.tokens.output + msg.tokens.reasoning + msg.tokens.cache.read + msg.tokens.cache.write
}

const lastAssistantWithTokens = (messages: Message[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== "assistant") continue
    // A compaction is a context boundary even when old records lack an estimate.
    // Never fall back across it to a measured pre-compaction request.
    if (webCompaction(msg)) return msg
    const known = "usageKnown" in msg ? msg.usageKnown : undefined
    if (known === false || (known !== true && tokenTotal(msg) <= 0)) continue
    return msg
  }
}

const build = (messages: Message[] = [], providers: Provider[] = []): Context | undefined => {
  const message = lastAssistantWithTokens(messages)
  if (!message) return undefined

  const compact = webCompaction(message)
  // Older Sessions can omit their selected model. The previous real response
  // still identifies its context window, without reusing its old token count.
  const owner = compact && message.modelID === "unknown"
    ? messages.findLast((item): item is AssistantMessage => item.role === "assistant" && item.modelID !== "unknown") ?? message
    : message
  const provider = providers.find((item) => item.id === owner.providerID)
  const model =
    provider && Object.hasOwn(provider.models, owner.modelID) ? provider.models[owner.modelID] : undefined
  const limit = model?.limit.context
  const total = compact ? compact.tokenEstimate?.after : tokenTotal(message)
  if (total === undefined) return undefined

  return {
    message,
    provider,
    model,
    providerLabel: provider?.name ?? owner.providerID,
    modelLabel: model?.name ?? owner.modelID,
    limit,
    input: compact ? total : message.tokens.input,
    total,
    estimated: !!compact,
    usage: limit ? Math.round((total / limit) * 100) : null,
  }
}

export function getSessionContext(messages: Message[] = [], providers: Provider[] = []) {
  return build(messages, providers)
}

export function getSessionTokenTotal(tokens: Session["tokens"] | undefined) {
  if (!tokens) return undefined
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}
