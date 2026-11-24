import { hasToolCalls } from "./tool-calls"
export { hasToolCalls } from "./tool-calls"
import { PermissionV1 } from "@stodex-ai/core/v1/permission"
import { publicProviderSettings } from "@stodex-ai/server/credential-response"
import type { Auth } from "@/auth"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import { Agent, DEFAULT_AGENT } from "@/agent/agent"
import type { MessageV2 } from "../message-v2"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "../system"
import { InstallationVersion } from "@stodex-ai/core/installation/version"
import { Effect } from "effect"
import { jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import type { Plugin } from "@/plugin"
import { mergeDeep } from "remeda/operations/mergeDeep"

const USER_AGENT = `stodex/${InstallationVersion}`

type PrepareInput = {
  readonly user: SessionV1.User
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly model: Provider.Model
  readonly agent: Agent.Info
  readonly permission?: PermissionV1.Ruleset
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly small?: boolean
  readonly tools: Record<string, Tool>
  readonly maxOutputTokens?: number
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly plugin: Plugin.Interface
  readonly flags: RuntimeFlags.Info
  readonly isWorkflow: boolean
}

export type Prepared = {
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly params: {
    readonly temperature?: number
    readonly topP?: number
    readonly topK?: number
    readonly maxOutputTokens?: number
    readonly options: Record<string, any>
  }
  readonly messageTransformOptions: Record<string, any>
  readonly headers: Record<string, string>
}

const mergeOptions = (target: Record<string, any>, source: Record<string, any> | undefined): Record<string, any> =>
  mergeDeep(target, source ?? {}) as Record<string, any>

export const prepare = Effect.fn("LLMRequestPrep.prepare")(function* (input: PrepareInput) {
  const isOpenaiOauth = input.provider.id === "openai" && input.auth?.type === "oauth"
  // agent 身份注入：切换 agent 只换权限和工具表，模型自身并不知道"我是谁"——
  // 被问"当前什么模式"时只能猜。每条消息明示处理它的 agent，身份问题以此为准。
  const agentIdentity = `[session-agent] 本条消息由 agent「${input.agent.name}」处理${
    input.agent.description ? `：${input.agent.description}` : ""
  }。用户可以在消息之间随时切换 agent（本行始终反映当前这条消息的实际执行者）；关于「你现在是什么模式/agent」的问题，以本行为准回答，不要根据对话历史猜测。`
  const agentPrompt =
    input.agent.name === DEFAULT_AGENT && input.agent.native
      ? [...SystemPrompt.provider(input.model), ...(input.agent.prompt ? [input.agent.prompt] : [])]
      : input.agent.prompt
        ? [input.agent.prompt]
        : SystemPrompt.provider(input.model)
  const system = [
    [
      ...agentPrompt,
      agentIdentity,
      ...input.system,
      ...(input.user.system ? [input.user.system] : []),
    ]
      .filter((x) => x)
      .join("\n"),
  ]

  const header = system[0]
  yield* input.plugin.trigger(
    "experimental.chat.system.transform",
    { sessionID: input.sessionID, model: input.model },
    { system },
  )
  if (system.length > 2 && system[0] === header) {
    const rest = system.slice(1)
    system.length = 0
    system.push(header, rest.join("\n"))
  }

  const variant =
    (!input.small || input.model.api.npm === "@ai-sdk/openai") && input.model.variants && input.user.model.variant
      ? input.model.variants[input.user.model.variant]
      : {}
  const transformed = ProviderTransform.options({
    model: input.model,
    sessionID: input.sessionID,
    providerOptions: {
      ...input.provider.options,
      ...(input.model.options.setCacheKey === undefined ? {} : { setCacheKey: input.model.options.setCacheKey }),
    },
  })
  const base = input.small ? ProviderTransform.smallOptions(input.model) : transformed
  // The SDK consumes transport settings separately. Compatible relays serialize extra model options into the JSON body.
  const modelOptions = publicProviderSettings(input.model.options)
  delete modelOptions.baseURL
  const options = mergeOptions(mergeOptions(mergeOptions(base, modelOptions), input.agent.options), variant)
  if (input.small && transformed.promptCacheKey !== undefined) options.promptCacheKey = transformed.promptCacheKey
  delete options.setCacheKey
  if (
    input.model.api.npm === "@ai-sdk/azure" &&
    (input.provider.options.useCompletionUrls || input.model.options.useCompletionUrls || options.useCompletionUrls)
  ) {
    delete options.reasoningSummary
    delete options.include
  }
  if (isOpenaiOauth) options.instructions = system.join("\n")

  // Workflow models forward system messages through the SDK's additional_context path.
  const messages = isOpenaiOauth
    ? input.messages
    : [
        ...system.map(
          (x): ModelMessage => ({
            role: "system",
            content: x,
          }),
        ),
        ...input.messages,
      ]

  const providerMaxOutputTokens = ProviderTransform.maxOutputTokens(input.model, input.flags.outputTokenMax)
  const requestMaxOutputTokens =
    input.maxOutputTokens === undefined
      ? providerMaxOutputTokens
      : Math.min(providerMaxOutputTokens, Math.max(1, Math.floor(input.maxOutputTokens)))
  const transformedParams = yield* input.plugin.trigger(
    "chat.params",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      temperature: input.model.capabilities.temperature
        ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
        : undefined,
      topP: input.agent.topP ?? ProviderTransform.topP(input.model),
      topK: ProviderTransform.topK(input.model),
      maxOutputTokens: requestMaxOutputTokens,
      options,
    },
  )
  const params = input.maxOutputTokens === undefined
    ? transformedParams
    : {
        ...transformedParams,
        maxOutputTokens: Math.min(
          typeof transformedParams.maxOutputTokens === "number" &&
          Number.isFinite(transformedParams.maxOutputTokens) &&
          transformedParams.maxOutputTokens > 0
            ? Math.floor(transformedParams.maxOutputTokens)
            : requestMaxOutputTokens,
          requestMaxOutputTokens,
        ),
      }

  const { headers } = yield* input.plugin.trigger(
    "chat.headers",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      headers: {},
    },
  )

  const tools = resolveTools(input)
  // Codex parity: OpenAI Responses-family providers hardcode `strict: false`
  // on every function tool so MCP-sourced and dynamic schemas that don't
  // satisfy OpenAI's structured-outputs constraints still register.
  if (
    input.model.api.npm === "@ai-sdk/openai" ||
    input.model.api.npm === "@ai-sdk/azure" ||
    input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
  ) {
    for (const key of Object.keys(tools)) tools[key] = { ...tools[key], strict: false }
  }
  if (
    input.model.providerID.includes("github-copilot") &&
    Object.keys(tools).length === 0 &&
    hasToolCalls(input.messages)
  ) {
    // Copilot needs a tools field when replaying prior tool calls, even if no tools are currently enabled.
    tools["_noop"] = aiTool({
      description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: { type: "string", description: "Unused" },
        },
      }),
      execute: async () => ({ output: "", title: "", metadata: {} }),
    })
  }

  const stodexProjectID = input.model.providerID.startsWith("stodex")
    ? (yield* InstanceState.context).project.id
    : undefined

  return {
    system,
    messages,
    tools: Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b))),
    params,
    messageTransformOptions: options,
    headers: {
      ...(input.model.providerID.startsWith("stodex")
        ? {
            ...(stodexProjectID ? { "x-stodex-project": stodexProjectID } : {}),
            "x-stodex-session": input.sessionID,
            "x-stodex-request": input.user.id,
            "x-stodex-client": input.flags.client,
            "User-Agent": USER_AGENT,
          }
        : {
            "x-session-affinity": input.sessionID,
            "X-Session-Id": input.sessionID,
            ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
            "User-Agent": USER_AGENT,
          }),
      ...input.model.headers,
      ...headers,
    },
  }
})

function resolveTools(input: Pick<PrepareInput, "tools" | "agent" | "permission" | "user">) {
  const disabled = Permission.disabled(
    Object.keys(input.tools),
    Permission.merge(input.agent.permission, input.permission ?? []),
  )
  return Object.fromEntries(
    Object.entries(input.tools).filter(([key]) => input.user.tools?.[key] !== false && !disabled.has(key)),
  )
}

export * as LLMRequestPrep from "./request"
