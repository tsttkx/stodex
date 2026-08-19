/**
 * CCB forked-agent boundary adapted to Stodex's message, tool, and LLM types.
 *
 * Forks keep the parent's cache-critical request inputs, run with isolated
 * mutable state, accumulate usage across the query loop, and never create a
 * Session transcript when used for internal memory work.
 */

import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Usage, type LLMEvent } from "@opencode-ai/llm"
import type { ModelMessage, Tool } from "ai"
import { Effect, Schema } from "effect"
import type { Agent } from "@/agent/agent"
import type { Provider } from "@/provider/provider"
import { AbortControllerUtil } from "@/util/abort-controller"
import { isRecord } from "@/util/record"
import type { LLM } from "./llm"
import { MessageID, PartID } from "./schema"
import { Session } from "./session"
import type { SessionProcessor } from "./processor"

export type ToolPermissionDecision =
  | { behavior: "allow"; updatedInput: Record<string, unknown> }
  | { behavior: "deny"; message: string }

export type CanUseToolFn = (
  tool: { name: string },
  input: Record<string, unknown>,
) => Promise<ToolPermissionDecision>

export type ToolUseContext = {
  session: Session.Info
  user: SessionV1.User
  agent: Agent.Info
  model: Provider.Model
  tools: Record<string, Tool>
  abortController: AbortController
  toModelMessages: (messages: SessionV1.WithParts[]) => Promise<ModelMessage[]>
  resolveTools: (input: {
    messages: SessionV1.WithParts[]
    processor: Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
    canUseTool: CanUseToolFn
  }) => Promise<Record<string, Tool>>
  stream: (input: LLM.StreamInput) => Promise<readonly LLMEvent[]>
}

/**
 * Parameters that must remain identical between the parent and fork request.
 * CCB's cache key is composed of system, tools, model, message prefix, and
 * thinking configuration. In Stodex, model + thinking/effort live on `user`
 * and `model`, while the remaining runtime state lives on `toolUseContext`.
 */
export type CacheSafeParams = {
  system: string[]
  toolUseContext: ToolUseContext
  forkContextMessages: SessionV1.WithParts[]
}

export type SubagentContextOverrides = {
  abortController?: AbortController
}

export type ForkedAgentParams = {
  promptMessages: SessionV1.WithParts[]
  cacheSafeParams: CacheSafeParams
  canUseTool: CanUseToolFn
  querySource: string
  forkLabel: string
  overrides?: SubagentContextOverrides
  maxTurns?: number
  onMessage?: (message: SessionV1.WithParts) => void | Promise<void>
  skipTranscript?: boolean
  skipCacheWrite?: boolean
}

export type ForkedAgentResult = {
  messages: SessionV1.WithParts[]
  totalUsage: {
    cost: number
    tokens: SessionV1.Assistant["tokens"]
  }
}

export function createCacheSafeParams(input: CacheSafeParams): CacheSafeParams {
  return {
    system: input.system,
    toolUseContext: input.toolUseContext,
    forkContextMessages: input.forkContextMessages,
  }
}

/** CCB createSubagentContext: share immutable request inputs, isolate mutable state. */
export function createSubagentContext(
  parentContext: ToolUseContext,
  overrides?: SubagentContextOverrides,
): ToolUseContext {
  const abortController =
    overrides?.abortController ?? AbortControllerUtil.createChildAbortController(parentContext.abortController)
  return {
    ...parentContext,
    session: structuredClone(parentContext.session),
    user: structuredClone(parentContext.user),
    abortController,
  }
}

export function createUserMessage(input: { content: string; cacheSafeParams: CacheSafeParams }) {
  const info: SessionV1.User = {
    ...structuredClone(input.cacheSafeParams.toolUseContext.user),
    id: MessageID.ascending(),
    time: { created: Date.now() },
    format: undefined,
  }
  return {
    info,
    parts: [
      {
        id: PartID.ascending(),
        messageID: info.id,
        sessionID: info.sessionID,
        type: "text",
        text: input.content,
      } satisfies SessionV1.TextPart,
    ],
  } satisfies SessionV1.WithParts
}

/**
 * CCB runForkedAgent, with Stodex's provider stream and tool adapters at the
 * boundary. No Session is created and no message/part event is published.
 */
export async function runForkedAgent(input: ForkedAgentParams): Promise<ForkedAgentResult> {
  const context = createSubagentContext(input.cacheSafeParams.toolUseContext, input.overrides)
  const initialMessages = [...input.cacheSafeParams.forkContextMessages, ...input.promptMessages]
  const outputMessages: SessionV1.WithParts[] = []
  const totalUsage: ForkedAgentResult["totalUsage"] = {
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }

  // Stodex has no hidden sidechain transcript store. Keeping this loop purely
  // in memory is the data-boundary equivalent of CCB's hidden/skip transcript.
  void input.skipTranscript
  void input.skipCacheWrite
  void input.querySource
  void input.forkLabel

  try {
    for (let turn = 0; turn < (input.maxTurns ?? Number.POSITIVE_INFINITY); turn++) {
      if (context.abortController.signal.aborted) throw new DOMException("Aborted", "AbortError")
      const messages = [...initialMessages, ...outputMessages]
      const lastUser = messages.findLast((message) => message.info.role === "user")
      if (!lastUser || lastUser.info.role !== "user") throw new Error("Forked agent requires a user message")
      const path = messages.findLast((message) => message.info.role === "assistant")
      const assistant: SessionV1.Assistant = {
        id: MessageID.ascending(),
        parentID: lastUser.info.id,
        role: "assistant",
        mode: context.agent.name,
        agent: context.agent.name,
        variant: lastUser.info.model.variant,
        path:
          path?.info.role === "assistant"
            ? path.info.path
            : { cwd: context.session.directory, root: context.session.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: context.model.id,
        providerID: context.model.providerID,
        time: { created: Date.now() },
        sessionID: context.session.id,
      }
      const parts: SessionV1.Part[] = []
      const text = new Map<string, SessionV1.TextPart>()
      const reasoning = new Map<string, SessionV1.ReasoningPart>()
      const toolParts = new Map<string, SessionV1.ToolPart>()
      const processor = {
        message: assistant,
        updateToolCall: () => Effect.succeed(undefined),
        completeToolCall: () => Effect.void,
      } satisfies Pick<SessionProcessor.Handle, "message" | "updateToolCall" | "completeToolCall">
      const executableTools = await context.resolveTools({ messages, processor, canUseTool: input.canUseTool })
      const tools = Object.fromEntries(
        Object.entries(context.tools).map(([name, cached]) => [
          name,
          {
            ...cached,
            execute:
              executableTools[name]?.execute ??
              (async () => {
                throw new Error(`Tool ${name} is unavailable in the isolated fork`)
              }),
          },
        ]),
      )
      const events = await context.stream({
        user: lastUser.info,
        sessionID: context.session.id,
        parentSessionID: context.session.parentID,
        model: context.model,
        agent: context.agent,
        permission: context.session.permission,
        system: input.cacheSafeParams.system,
        messages: await context.toModelMessages(messages),
        tools,
        abort: context.abortController.signal,
      })
      if (context.abortController.signal.aborted) throw new DOMException("Aborted", "AbortError")
      let finish: SessionV1.Assistant["finish"]

      for (const event of events) {
        if (event.type === "provider-error") throw new Error(event.message)
        if (event.type === "text-start") {
          const part = {
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID: assistant.sessionID,
            type: "text",
            text: "",
            time: { start: Date.now() },
            metadata: event.providerMetadata,
          } satisfies SessionV1.TextPart
          text.set(event.id, part)
          parts.push(part)
          continue
        }
        if (event.type === "text-delta") {
          const part = text.get(event.id)
          if (part) part.text += event.text
          continue
        }
        if (event.type === "text-end") {
          const part = text.get(event.id)
          if (part) {
            part.time = { start: part.time?.start ?? Date.now(), end: Date.now() }
            part.metadata = event.providerMetadata ?? part.metadata
          }
          continue
        }
        if (event.type === "reasoning-start") {
          const part = {
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID: assistant.sessionID,
            type: "reasoning",
            text: "",
            time: { start: Date.now() },
            metadata: event.providerMetadata,
          } satisfies SessionV1.ReasoningPart
          reasoning.set(event.id, part)
          parts.push(part)
          continue
        }
        if (event.type === "reasoning-delta") {
          const part = reasoning.get(event.id)
          if (part) part.text += event.text
          continue
        }
        if (event.type === "reasoning-end") {
          const part = reasoning.get(event.id)
          if (part) {
            part.time = { start: part.time.start ?? Date.now(), end: Date.now() }
            part.metadata = event.providerMetadata ?? part.metadata
          }
          continue
        }
        if (event.type === "tool-call") {
          const part = {
            id: PartID.ascending(),
            messageID: assistant.id,
            sessionID: assistant.sessionID,
            type: "tool",
            tool: event.name,
            callID: event.id,
            state: { status: "running", input: toRecord(event.input), time: { start: Date.now() } },
            metadata: event.providerExecuted
              ? { ...event.providerMetadata, providerExecuted: true }
              : event.providerMetadata,
          } satisfies SessionV1.ToolPart
          toolParts.set(event.id, part)
          parts.push(part)
          continue
        }
        if (event.type === "tool-result") {
          const part = toolParts.get(event.id)
          if (!part) continue
          const output = toolResultOutput(event)
          const complete = {
            ...part,
            state: {
              status: "completed",
              input: part.state.input,
              output: output.output,
              metadata: output.metadata,
              title: output.title,
              time: { start: "time" in part.state ? part.state.time.start : Date.now(), end: Date.now() },
              attachments: output.attachments,
            },
          } satisfies SessionV1.ToolPart
          parts[parts.indexOf(part)] = complete
          toolParts.set(event.id, complete)
          continue
        }
        if (event.type === "tool-error") {
          const part = toolParts.get(event.id)
          if (!part) continue
          const failed = {
            ...part,
            state: {
              status: "error",
              input: part.state.input,
              error: event.message,
              time: { start: "time" in part.state ? part.state.time.start : Date.now(), end: Date.now() },
            },
          } satisfies SessionV1.ToolPart
          parts[parts.indexOf(part)] = failed
          toolParts.set(event.id, failed)
          continue
        }
        if (event.type === "step-finish") {
          const usage = Session.getUsage({
            model: context.model,
            usage: event.usage ?? new Usage({}),
            metadata: event.providerMetadata,
          })
          assistant.cost += usage.cost
          assistant.tokens = usage.tokens
          totalUsage.cost += usage.cost
          totalUsage.tokens.input += usage.tokens.input
          totalUsage.tokens.output += usage.tokens.output
          totalUsage.tokens.reasoning += usage.tokens.reasoning
          totalUsage.tokens.cache.read += usage.tokens.cache.read
          totalUsage.tokens.cache.write += usage.tokens.cache.write
          finish = event.reason
          continue
        }
        if (event.type === "finish") finish = event.reason
      }

      const end = Date.now()
      for (const part of text.values()) part.time = { start: part.time?.start ?? end, end: part.time?.end ?? end }
      for (const part of reasoning.values()) part.time = { start: part.time.start ?? end, end: part.time.end ?? end }
      assistant.finish = finish
      assistant.time.completed = end
      const message = { info: assistant, parts }
      outputMessages.push(message)
      await input.onMessage?.(message)
      if (!parts.some((part) => part.type === "tool")) break
    }
  } finally {
    initialMessages.length = 0
  }

  return { messages: outputMessages, totalUsage }
}

function toolResultOutput(event: Extract<LLMEvent, { type: "tool-result" }>) {
  const value = event.result.value
  if (isRecord(value) && typeof value.output === "string") {
    return {
      title: typeof value.title === "string" ? value.title : event.name,
      metadata: isRecord(value.metadata) ? value.metadata : {},
      output: value.output,
      attachments: Array.isArray(value.attachments)
        ? value.attachments.filter((item): item is SessionV1.FilePart => Schema.is(SessionV1.FilePart)(item))
        : undefined,
    }
  }
  return {
    title: event.name,
    metadata: event.result.type === "json" && isRecord(value) ? value : {},
    output: typeof value === "string" ? value : (JSON.stringify(value) ?? ""),
  }
}

function toRecord(value: unknown) {
  if (isRecord(value)) return value
  return { value }
}

export * as ForkedAgent from "./forked-agent"
