export * as AutoMode from "./auto-mode"

import { Effect, Schema } from "effect"
import { LLM, LLMEvent, type LLMClientShape, type Model } from "@opencode-ai/llm"
import type { SessionMessage } from "../session/message"
import BASE_PROMPT from "./auto-mode-classifier.txt"
import PERMISSIONS_PROMPT from "./auto-mode-permissions.txt"

// Claude permissions/classifierDecision.ts and denialTracking.ts. Names adapted
// to Stodex's tool catalog; the classifier uses the active native model transport.
const SAFE = new Set([
  "read",
  "grep",
  "glob",
  "lsp",
  "ToolSearch",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "todowrite",
  "TaskCreate",
  "TaskGet",
  "TaskUpdate",
  "TaskList",
  "TaskStop",
  "TaskOutput",
  "question",
  "plan_enter",
  "plan_exit",
  "TeamCreate",
  "TeamDelete",
  "SendMessage",
])
const Response = Schema.Struct({ thinking: Schema.String, shouldBlock: Schema.Boolean, reason: Schema.String })
const AgentMessageOrigin = Schema.Struct({ kind: Schema.Literal("agent-message") })
const RESULT_SCHEMA = {
  type: "object",
  properties: {
    thinking: { type: "string" },
    shouldBlock: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["thinking", "shouldBlock", "reason"],
  additionalProperties: false,
} as const

export function make(llm: Pick<LLMClientShape, "generate">) {
  const denials = new Map<string, { consecutive: number; total: number }>()
  const recordSuccess = (id: string) => {
    const state = denials.get(id)
    if (state) denials.set(id, { ...state, consecutive: 0 })
  }
  const classify = Effect.fn("AutoMode.classify")(function* (input: {
    sessionID: string
    model: Model
    messages: readonly SessionMessage.Message[]
    tool: string
    args: unknown
  }) {
    if (SAFE.has(input.tool)) {
      recordSuccess(input.sessionID)
      return { behavior: "allow" as const }
    }
    const result = yield* llm
      .generate(
        LLM.request({
          model: input.model,
          querySource: "auto_mode",
          thinking: { type: "disabled" },
          // OpenAI routes select reasoning from effort, independently of thinking.
          effort:
            (input.model.route.protocol === "openai-responses" || input.model.route.protocol === "openai-chat") &&
            (input.model.compatibility?.reasoning === true || input.model.compatibility?.thinking !== undefined ||
              input.model.defaults?.providerOptions?.openai?.reasoningEffort !== undefined ||
              input.model.route.defaults.providerOptions?.openai?.reasoningEffort !== undefined)
              ? "none" : undefined,
          system: BASE_PROMPT.replace("<permissions_template>", () => PERMISSIONS_PROMPT),
          prompt: transcript(input.messages, input.tool, input.args),
          tools: [
            {
              name: "classify_result",
              description: "Report the security classification result for the agent action",
              inputSchema: RESULT_SCHEMA,
            },
          ],
          toolChoice: { type: "tool", name: "classify_result" },
          generation: { maxTokens: 4096, temperature: 0 },
        }),
      )
      .pipe(
        Effect.flatMap((response) => {
          const failure = response.events.find(LLMEvent.is.providerError)
          if (failure) return Effect.fail(new Error(failure.message))
          const call = response.events.find((event) => event.type === "tool-call" && event.name === "classify_result")
          return Schema.decodeUnknownEffect(Response)(call?.type === "tool-call" ? call.input : undefined)
        }),
        Effect.catch((error) =>
          Effect.logWarning("Auto mode classifier unavailable", { error }).pipe(Effect.as(undefined)),
        ),
      )
    if (!result)
      return { behavior: "deny" as const, message: "Auto mode classifier is unavailable. The action was not executed." }
    if (!result.shouldBlock) {
      recordSuccess(input.sessionID)
      return { behavior: "allow" as const }
    }
    const current = denials.get(input.sessionID) ?? { consecutive: 0, total: 0 }
    const next = { consecutive: current.consecutive + 1, total: current.total + 1 }
    denials.set(input.sessionID, next)
    if (next.consecutive >= 3 || next.total >= 20) {
      if (next.total >= 20) denials.delete(input.sessionID)
      return undefined
    }
    return {
      behavior: "deny" as const,
      message: `Permission for this action has been denied. Reason: ${result.reason}. Continue work that does not depend on this action. Do not bypass the restriction through alternative tools or commands.`,
    }
  })
  return { classify, recordSuccess }
}

export function transcript(messages: readonly SessionMessage.Message[], tool: string, args: unknown) {
  // Agent progress is projected as user history, but cannot authorize tools.
  // Assistant prose, tool results and reasoning remain excluded as well.
  return JSON.stringify({
    history: messages.flatMap((message) =>
      message.type === "user"
        ? message.metadata?.ordinaryTaskProgress === true && Schema.is(AgentMessageOrigin)(message.metadata?.origin)
          ? []
          : [{ user: message.text }]
        : message.type === "assistant"
          ? message.content.flatMap((part) => (part.type === "tool" ? [{ [part.name]: part.state.input }] : []))
          : [],
    ),
    action_to_classify: { tool, input: args },
  })
}
